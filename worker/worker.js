// Embroidery Tracker API: Cloudflare Worker + D1.
// Each person signs in with their own code (sent in the X-Team-Code header), stored as a secret:
//   USER_<NAME>    full access, e.g. USER_CAM
//   VENDOR_<NAME>  embroidery vendor: can only move an order between At embroidery and Ready for pickup
//                  (it can see bins and box counts but not change them)
// The server stamps who made each change from the code used, so a phone can't fake it.
// Until any USER_/VENDOR_ secret exists, the old shared TEAM_CODE still works (shown as "Team").
// Customer name and PO come from Sage 300 (the shipment's bill-to name and PO number): a script on the
// office server posts them to /api/sage-sync with the SYNC_KEY secret. Sage always wins over typed values.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Team-Code, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Access-Control-Max-Age': '86400'
};
const STATUSES = ['ready', 'embroidery', 'done', 'back', 'shipped'];
const VENDOR_STATUSES = ['embroidery', 'done'];
const MAX_BODY = 20000;
const MAX_SYNC_BODY = 400000;
const MAX_SYNC_ROWS = 1000;
const MAX_LOG = 200;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const FAULTS = ['Embroidery', 'PCU'];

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

// What the embroidery login may see of an order: everything except whose mistake a fix was.
function forVendor(o) { const { fault, ...rest } = o; return rest; }

// The order as the app sees it: Sage's bill-to name and PO, when there are any, are the Customer and PO.
// Shipped orders, and earlier uses of a reused SH number (id like SH013194-1), keep the name and PO
// they shipped with, even if Sage later gives that number to a new shipment.
function withName(data, id, sage, spo) {
  if (data.archivedFrom || data.frozen) { sage = null; spo = null; }
  return {
    ...data, id,
    customer: sage || data.customer || '', fromSage: !!sage,
    po: spo || data.po || '', poFromSage: !!spo
  };
}

let ready = false;
async function ensureSchema(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, data TEXT NOT NULL, rev INTEGER NOT NULL)'),
    db.prepare("CREATE TABLE IF NOT EXISTS sage_names (id TEXT PRIMARY KEY, name TEXT NOT NULL, po TEXT NOT NULL DEFAULT '')"),
    db.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)')
  ]);
  ready = true;
}
// One number that goes up on every change, so a poll that finds nothing new reads a single row.
const bump = db => db.prepare("INSERT INTO meta (k, v) VALUES ('ver', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1");

async function sageSync(req, env) {
  const key = String(req.headers.get('X-Sync-Key') || '');
  if (!env.SYNC_KEY || !key || !same(key, String(env.SYNC_KEY))) return json({ error: 'unauthorized' }, 401);
  const text = await req.text();
  if (text.length > MAX_SYNC_BODY) return json({ error: 'too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch (e) { return json({ error: 'bad json' }, 400); }
  const rows = body && Array.isArray(body.rows) ? body.rows : null;
  if (!rows || rows.length > MAX_SYNC_ROWS) return json({ error: 'bad rows' }, 400);
  await ensureSchema(env.DB);
  // Up to 30 rows per statement (D1 allows 100 values per statement and ~50 statements per request).
  const named = new Map(), blank = new Set();
  const tidy = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  for (const r of rows) {
    const id = String((r && r.id) || '').trim().toUpperCase();
    const name = tidy(r && r.name, 120), po = tidy(r && r.po, 40);
    if (!ID_RE.test(id)) continue;
    if (name || po) { named.set(id, [name, po]); blank.delete(id); } else { blank.add(id); named.delete(id); }
  }
  const stmts = [], rowsIn = [...named].map(([id, [name, po]]) => [id, name, po]), gone = [...blank];
  for (let i = 0; i < rowsIn.length; i += 30) {
    const part = rowsIn.slice(i, i + 30);
    stmts.push(env.DB.prepare('INSERT INTO sage_names (id, name, po) VALUES ' + part.map((_, j) => `(?${3 * j + 1}, ?${3 * j + 2}, ?${3 * j + 3})`).join(', ') +
      ' ON CONFLICT(id) DO UPDATE SET name = excluded.name, po = excluded.po WHERE sage_names.name <> excluded.name OR sage_names.po <> excluded.po').bind(...part.flat()));
  }
  for (let i = 0; i < gone.length; i += 100) {
    const part = gone.slice(i, i + 100);
    stmts.push(env.DB.prepare('DELETE FROM sage_names WHERE id IN (' + part.map((_, j) => '?' + (j + 1)).join(', ') + ')').bind(...part));
  }
  let changed = 0;
  if (stmts.length) {
    const results = await env.DB.batch(stmts);
    for (const res of results) changed += (res && res.meta && res.meta.changes) || 0;
    if (changed) await bump(env.DB).run();
  }
  return json({ ok: true, received: rows.length, changed });
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);

    if (url.pathname === '/api/ping') return json({ ok: true });
    if (url.pathname === '/api/sage-sync') return req.method === 'POST' ? sageSync(req, env) : json({ error: 'method not allowed' }, 405);

    const user = whoIs(req, env);
    if (url.pathname === '/api/me') return user ? json({ name: user.name, role: user.role }) : json({ error: 'unauthorized' }, 401);

    if (url.pathname === '/api/lookup') {
      // Sage bill-to names and POs for SH numbers being typed or scanned in: ?ids=SH013194,SH013195
      if (!user) return json({ error: 'unauthorized' }, 401);
      if (user.role === 'vendor') return json({ error: 'not allowed' }, 403);
      await ensureSchema(env.DB);
      const ids = [...new Set(String(url.searchParams.get('ids') || '').toUpperCase().split(',').map(s => s.trim()).filter(s => ID_RE.test(s)))].slice(0, 50);
      const names = {}, pos = {};
      if (ids.length) {
        const { results } = await env.DB.prepare(`SELECT id, name, po FROM sage_names WHERE id IN (${ids.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...ids).all();
        for (const r of results) { if (r.name) names[r.id] = r.name; if (r.po) pos[r.id] = r.po; }
      }
      return json({ names, pos });
    }

    const m = url.pathname.match(/^\/api\/orders(?:\/([A-Za-z0-9_-]{1,40})(\/archive|\/fix)?)?$/);
    if (!m) return json({ error: 'not found' }, 404);
    if (!user) return json({ error: 'unauthorized' }, 401);

    await ensureSchema(env.DB);
    const id = m[1];
    const vendor = user.role === 'vendor';

    if (m[2] === '/fix') {
      // Items sent back to embroidery to be fixed: a new order SH013194-F1 (F2, ...) linked to the
      // original (which needn't be in the tracker), starting at Ready to send (or At embroidery),
      // with what needs fixing and whose mistake.
      if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (vendor) return json({ error: 'not allowed' }, 403);
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let b;
      try { b = JSON.parse(text) || {}; } catch (e) { return json({ error: 'bad json' }, 400); }
      const row = await env.DB.prepare('SELECT o.data AS data, s.name AS sage, s.po AS spo FROM orders o LEFT JOIN sage_names s ON s.id = o.id WHERE o.id = ?1').bind(id).first();
      let parent;
      if (row) parent = withName(JSON.parse(row.data), id, row.sage, row.spo);
      else {
        // An older order that was never in the tracker: the fix still gets its own order. Customer and PO
        // come from Sage when it has them, otherwise from what was typed.
        if (id.includes('-')) return json({ error: 'not found' }, 404);
        const s = await env.DB.prepare('SELECT name, po FROM sage_names WHERE id = ?1').bind(id).first();
        const tidy = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
        parent = { customer: (s && s.name) || tidy(b.customer, 80), po: (s && s.po) || tidy(b.po, 40) };
      }
      const root = parent.fixOf || id;
      if (!FAULTS.includes(b.fault)) return json({ error: 'pick whose mistake it was' }, 400);
      const what = String(b.what || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      const sheet = b.sheet === true;
      if (!what && !sheet) return json({ error: 'say what needs fixing' }, 400);
      const status = b.status === 'embroidery' ? 'embroidery' : 'ready';
      const date = isDate(b.date) ? b.date : new Date().toISOString().slice(0, 10);
      const { results } = await env.DB.prepare("SELECT id FROM orders WHERE id LIKE ?1 || '-F%'").bind(root).all();
      let n = 0;
      for (const r of results) { const k = parseInt(String(r.id).slice(root.length + 2), 10); if (k > n) n = k; }
      const newId = `${root}-F${n + 1}`;
      if (newId.length > 40) return json({ error: 'too many' }, 409);
      const now = new Date().toISOString();
      const rec = {
        status, customer: parent.customer || '', po: parent.po || '', note: '',
        fixOf: root, fixNo: n + 1, fault: b.fault, fixWhat: what, fixSheet: sheet,
        bins: cleanBins(b.bins), boxes: Math.min(Math.max(parseInt(b.boxes, 10) || 0, 0), 999),
        d: { [status]: date },
        log: [{ s: status, d: date, t: now, by: user.name, fixStart: true }],
        createdAt: now, createdBy: user.name, updatedAt: now, updatedBy: user.name
      };
      await env.DB.batch([
        env.DB.prepare('INSERT INTO orders (id, data, rev) VALUES (?1, ?2, (SELECT COALESCE(MAX(rev), 0) + 1 FROM orders))').bind(newId, JSON.stringify(rec)),
        bump(env.DB)
      ]);
      return json({ ok: true, id: newId, order: withName(rec, newId, null, null) });
    }

    if (m[2]) {
      // A shipped order whose SH number is being used again: keep it as SH013194-1 (-2, ...) with its
      // customer, PO, bins and history frozen, so the number is free for the new shipment.
      if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (vendor) return json({ error: 'not allowed' }, 403);
      const row = await env.DB.prepare('SELECT o.data AS data, s.name AS sage, s.po AS spo FROM orders o LEFT JOIN sage_names s ON s.id = o.id WHERE o.id = ?1').bind(id).first();
      if (!row) return json({ error: 'not found' }, 404);
      const old = JSON.parse(row.data);
      if (old.status !== 'shipped' || old.archivedFrom || old.fixOf) return json({ error: 'only a shipped order can be kept aside' }, 409);
      const { results } = await env.DB.prepare("SELECT id FROM orders WHERE id LIKE ?1 || '-%'").bind(id).all();
      let n = 0;
      for (const r of results) { const k = parseInt(String(r.id).slice(id.length + 1), 10); if (k > n) n = k; }
      const newId = `${id}-${n + 1}`;
      if (newId.length > 40) return json({ error: 'too many' }, 409);
      const now = new Date().toISOString();
      const kept = {
        ...old,
        customer: old.frozen ? (old.customer || '') : (row.sage || old.customer || ''),
        po: old.frozen ? (old.po || '') : (row.spo || old.po || ''),
        archivedFrom: id, archivedAt: now, archivedBy: user.name,
        log: (Array.isArray(old.log) ? old.log : []).concat([{ s: old.status, d: '', t: now, by: user.name, kept: newId }]).slice(-MAX_LOG),
        updatedAt: now, updatedBy: user.name
      };
      await env.DB.batch([
        env.DB.prepare('INSERT INTO orders (id, data, rev) VALUES (?1, ?2, (SELECT COALESCE(MAX(rev), 0) + 1 FROM orders))').bind(newId, JSON.stringify(kept)),
        env.DB.prepare('DELETE FROM orders WHERE id = ?1').bind(id),
        bump(env.DB)
      ]);
      return json({ ok: true, id: newId, order: withName(kept, newId, null, null) });
    }

    if (req.method === 'GET' && !id) {
      const meta = await env.DB.prepare("SELECT v FROM meta WHERE k = 'ver'").first();
      const etag = `"${vendor ? 'v' : 's'}-${meta ? meta.v : 0}"`;
      if ((req.headers.get('If-None-Match') || '').replace(/^W\//, '') === etag) return new Response(null, { status: 304, headers: { ETag: etag, ...CORS } });
      const { results } = await env.DB.prepare('SELECT o.id AS id, o.data AS data, s.name AS sage, s.po AS spo FROM orders o LEFT JOIN sage_names s ON s.id = o.id').all();
      let orders = results.map(r => withName(JSON.parse(r.data), r.id, r.sage, r.spo));
      if (vendor) orders = orders.filter(o => VENDOR_STATUSES.includes(o.status)).map(forVendor);
      return json({ orders }, 200, { ETag: etag });
    }

    if (req.method === 'PUT' && id) {
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let body;
      try { body = JSON.parse(text); } catch (e) { return json({ error: 'bad json' }, 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad body' }, 400);
      if (!STATUSES.includes(body.status)) return json({ error: 'bad status' }, 400);
      delete body.id; delete body.fromSage; delete body.poFromSage;
      if ('fixWhat' in body) body.fixWhat = String(body.fixWhat || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if ('fixSheet' in body) body.fixSheet = body.fixSheet === true;
      if ('po' in body) body.po = String(body.po || '').trim().slice(0, 40);
      if ('bins' in body) body.bins = cleanBins(body.bins);
      if ('boxes' in body) { const n = parseInt(body.boxes, 10); body.boxes = n > 0 ? Math.min(n, 999) : 0; }

      const row = await env.DB.prepare('SELECT o.data AS data, s.name AS sage, s.po AS spo FROM (SELECT ?1 AS id) k LEFT JOIN orders o ON o.id = k.id LEFT JOIN sage_names s ON s.id = k.id').bind(id).first();
      const old = row && row.data ? JSON.parse(row.data) : null;
      const sage = row ? row.sage : null, spo = row ? row.spo : null;
      const now = new Date().toISOString();
      if ('fault' in body && !FAULTS.includes(body.fault)) { if (old && old.fault) body.fault = old.fault; else delete body.fault; }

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
      } else if (old && !old.frozen) {
        // The app shows Sage's values; don't let them overwrite what was typed before Sage had them.
        if (sage) body.customer = old.customer || '';
        if (spo) body.po = old.po || '';
      }
      // On shipping, record the customer and PO it shipped with; from then on Sage doesn't change them.
      if (body.status === 'shipped') {
        if (!(old && old.frozen)) { body.customer = sage || body.customer || ''; body.po = spo || body.po || ''; }
        body.frozen = true;
      } else delete body.frozen;

      const rec = { ...body, log: mergeLog(old, body, user.name, now), updatedAt: now, updatedBy: user.name };
      rec.createdBy = old ? (old.createdBy || null) : user.name;
      if (!old && !rec.createdAt) rec.createdAt = now;
      const data = JSON.stringify(rec);
      if (data.length > MAX_BODY * 2) return json({ error: 'too large' }, 413);
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO orders (id, data, rev) VALUES (?1, ?2, (SELECT COALESCE(MAX(rev), 0) + 1 FROM orders)) ' +
          'ON CONFLICT(id) DO UPDATE SET data = excluded.data, rev = excluded.rev'
        ).bind(id, data),
        bump(env.DB)
      ]);
      const out = withName(rec, id, sage, spo);
      return json({ ok: true, order: vendor ? forVendor(out) : out });
    }

    if (req.method === 'DELETE' && id) {
      if (vendor) return json({ error: 'not allowed' }, 403);
      await env.DB.batch([env.DB.prepare('DELETE FROM orders WHERE id = ?1').bind(id), bump(env.DB)]);
      return json({ ok: true });
    }

    return json({ error: 'method not allowed' }, 405);
  }
};
