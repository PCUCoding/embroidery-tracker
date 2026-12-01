// Embroidery Tracker API: Cloudflare Worker + D1.
// Each person signs in with their own code (sent in the X-Team-Code header), stored as a secret:
//   USER_<NAME>    full access, e.g. USER_CAM
//   VENDOR_<NAME>  embroidery vendor: can only move an order between At embroidery and Ready for pickup
//                  (it can see bins and box counts but not change them)
// The server stamps who made each change from the code used, so a phone can't fake it.
// Until any USER_/VENDOR_ secret exists, the old shared TEAM_CODE still works (shown as "Team").

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Team-Code, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Access-Control-Max-Age': '86400'
};
const STATUSES = ['ready', 'embroidery', 'done', 'back', 'shipped'];
const VENDOR_STATUSES = ['embroidery', 'done'];
const MAX_BODY = 20000;
const MAX_LOG = 200;

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...extra } });

function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const clean = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const title = s => s.replace(/_/g, ' ').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
// Bin numbers: short letters/numbers, no repeats, at most 50.
function cleanBins(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const b = clean(x).slice(0, 12);
    if (b && !out.includes(b)) out.push(b);
  }
  return out.slice(0, 50);
}

function users(env) {
  const list = [];
  for (const [k, v] of Object.entries(env)) {
    const m = typeof v === 'string' && k.match(/^(USER|VENDOR)_([A-Za-z0-9_]+)$/);
    if (!m || !clean(v)) continue;
    list.push({ code: clean(v), name: title(m[2]), role: m[1] === 'VENDOR' ? 'vendor' : 'staff' });
  }
  if (!list.length && clean(env.TEAM_CODE)) list.push({ code: clean(env.TEAM_CODE), name: 'Team', role: 'staff' });
  return list;
}
function whoIs(req, env) {
  const code = clean(req.headers.get('X-Team-Code'));
  if (!code) return null;
  let found = null;
  for (const u of users(env)) if (same(code, u.code) && !found) found = u;
  return found;
}

// History is append-only on the server: earlier entries can't be rewritten, and every new
// entry is stamped with the name of whoever made the change.
function mergeLog(old, body, name, now) {
  const prev = old && Array.isArray(old.log) ? old.log : [];
  const inc = Array.isArray(body.log) ? body.log : [];
  const out = prev.slice();
  const d = body.d || {};
  if (inc.length > prev.length) {
    for (const e of inc.slice(prev.length)) {
      const x = e && typeof e === 'object' ? e : {};
      out.push({ s: String(x.s || body.status), d: isDate(x.d) ? x.d : (isDate(d[body.status]) ? d[body.status] : ''), t: typeof x.t === 'string' ? x.t.slice(0, 40) : now, by: name });
    }
  } else if (old && body.status !== old.status) {
    out.push({ s: body.status, d: isDate(d[body.status]) ? d[body.status] : '', t: now, by: name });
  } else if (old && isDate(d[body.status]) && d[body.status] !== (old.d || {})[body.status]) {
    out.push({ s: body.status, d: d[body.status], t: now, by: name, fix: true });
  }
  const ob = old && Array.isArray(old.bins) ? old.bins : [], nb = Array.isArray(body.bins) ? body.bins : [];
  if (ob.join(',') !== nb.join(',')) out.push({ s: body.status, d: '', t: now, by: name, bins: nb });
  const ox = (old && old.boxes) || 0, nx = body.boxes || 0;
  if (ox !== nx) out.push({ s: body.status, d: '', t: now, by: name, boxes: nx });
  return out.slice(-MAX_LOG);
}

let ready = false;
async function ensureSchema(db) {
  if (ready) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, data TEXT NOT NULL, rev INTEGER NOT NULL)').run();
  ready = true;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);

    if (url.pathname === '/api/ping') return json({ ok: true });

    const user = whoIs(req, env);
    if (url.pathname === '/api/me') return user ? json({ name: user.name, role: user.role }) : json({ error: 'unauthorized' }, 401);

    const m = url.pathname.match(/^\/api\/orders(?:\/([A-Za-z0-9_-]{1,40}))?$/);
    if (!m) return json({ error: 'not found' }, 404);
    if (!user) return json({ error: 'unauthorized' }, 401);

    await ensureSchema(env.DB);
    const id = m[1];
    const vendor = user.role === 'vendor';

    if (req.method === 'GET' && !id) {
      const meta = await env.DB.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(rev), 0) AS m FROM orders').first();
      const etag = `"${vendor ? 'v' : 's'}-${meta.c}-${meta.m}"`;
      if ((req.headers.get('If-None-Match') || '').replace(/^W\//, '') === etag) return new Response(null, { status: 304, headers: { ETag: etag, ...CORS } });
      const { results } = await env.DB.prepare('SELECT id, data FROM orders').all();
      let orders = results.map(r => ({ ...JSON.parse(r.data), id: r.id }));
      if (vendor) orders = orders.filter(o => VENDOR_STATUSES.includes(o.status));
      return json({ orders }, 200, { ETag: etag });
    }

    if (req.method === 'PUT' && id) {
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let body;
      try { body = JSON.parse(text); } catch (e) { return json({ error: 'bad json' }, 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad body' }, 400);
      if (!STATUSES.includes(body.status)) return json({ error: 'bad status' }, 400);
      delete body.id;
      if ('bins' in body) body.bins = cleanBins(body.bins);
      if ('boxes' in body) { const n = parseInt(body.boxes, 10); body.boxes = n > 0 ? Math.min(n, 999) : 0; }

      const row = await env.DB.prepare('SELECT data FROM orders WHERE id = ?1').bind(id).first();
      const old = row ? JSON.parse(row.data) : null;
      const now = new Date().toISOString();

      if (vendor) {
        // Only At embroidery <-> Ready for pickup, on an order that already exists. Nothing else changes.
        if (!old || !VENDOR_STATUSES.includes(old.status) || !VENDOR_STATUSES.includes(body.status) || old.status === body.status) return json({ error: 'not allowed' }, 403);
        const d = { ...(old.d || {}) };
        if (body.status === 'done') {
          const nd = body.d && body.d.done;
          if (!isDate(nd)) return json({ error: 'bad date' }, 400);
          d.done = nd;
        } else delete d.done;
        body = { ...old, status: body.status, d, log: [] };
      }

      const rec = { ...body, log: mergeLog(old, body, user.name, now), updatedAt: now, updatedBy: user.name };
      rec.createdBy = old ? (old.createdBy || null) : user.name;
      if (!old && !rec.createdAt) rec.createdAt = now;
      const data = JSON.stringify(rec);
      if (data.length > MAX_BODY * 2) return json({ error: 'too large' }, 413);
      await env.DB.prepare(
        'INSERT INTO orders (id, data, rev) VALUES (?1, ?2, (SELECT COALESCE(MAX(rev), 0) + 1 FROM orders)) ' +
        'ON CONFLICT(id) DO UPDATE SET data = excluded.data, rev = excluded.rev'
      ).bind(id, data).run();
      return json({ ok: true, order: { ...rec, id } });
    }

    if (req.method === 'DELETE' && id) {
      if (vendor) return json({ error: 'not allowed' }, 403);
      await env.DB.prepare('DELETE FROM orders WHERE id = ?1').bind(id).run();
      return json({ ok: true });
    }

    return json({ error: 'method not allowed' }, 405);
  }
};
