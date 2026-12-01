// Runs the Worker against a real SQLite database (node:sqlite) wrapped to look like D1.
// node worker/test.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

function mkDb() {
  const sql = new DatabaseSync(':memory:');
  return { prepare(q){ const st = sql.prepare(q.replace(/\?(\d+)/g,'?')); let args=[];
    const api={ bind(...a){ args=a; return api; },
      async run(){ st.run(...args); return {success:true}; },
      async first(){ return st.get(...args) || null; },
      async all(){ return {results: st.all(...args)}; } }; return api; } };
}
const env = { DB: mkDb(), TEAM_CODE: 'OLDTEAM1', USER_KAREEM: 'kar-111', USER_CAM: 'CAM 222', USER_KALE: 'KALE333', VENDOR_EMBROIDERY: 'emb444' };
const KAREEM = 'KAR111', CAM = 'cam-222', KALE = 'KALE333', EMB = 'EMB444';
const mk = e => (method, path, {code=KAREEM, body, inm}={}) => worker.fetch(new Request('https://x'+path, {method, headers: {...(code!==null?{'X-Team-Code':code}:{}), ...(inm?{'If-None-Match':inm}:{}), 'Content-Type':'application/json'}, body: body?JSON.stringify(body):undefined}), e);
const call = mk(env);
let fails = 0; const ok = (n, c, extra) => { console.log((c?'PASS ':'FAIL ')+n+(c||extra===undefined?'':'  '+JSON.stringify(extra))); if(!c) fails++; };
const get = async (code=KAREEM) => (await (await call('GET','/api/orders',{code})).json()).orders;
const one = async (id, code=KAREEM) => (await get(code)).find(o => o.id === id);

// Sign-in
let r = await call('GET','/api/orders',{code:null}); ok('no code -> 401', r.status===401);
r = await call('GET','/api/orders',{code:'WRONG'}); ok('wrong code -> 401', r.status===401);
r = await call('GET','/api/orders',{code:'OLDTEAM1'}); ok('old team code stops working once user codes exist', r.status===401);
r = await call('GET','/api/me',{code:'kar 111'}); let j = await r.json(); ok('me: Kareem, staff (code case/space tolerant)', r.status===200 && j.name==='Kareem' && j.role==='staff', j);
j = await (await call('GET','/api/me',{code:CAM})).json(); ok('me: Cam', j.name==='Cam' && j.role==='staff', j);
j = await (await call('GET','/api/me',{code:EMB})).json(); ok('me: Embroidery is vendor', j.name==='Embroidery' && j.role==='vendor', j);
r = await call('GET','/api/me',{code:'nope'}); ok('me with wrong code -> 401', r.status===401);
const legacy = mk({ DB: mkDb(), TEAM_CODE: 'OLDTEAM1' });
j = await (await legacy('GET','/api/me',{code:'oldteam1'})).json(); ok('no user codes yet: team code still works as "Team"', j.name==='Team' && j.role==='staff', j);

// Staff create + attribution
r = await call('GET','/api/orders'); let etag = r.headers.get('ETag'); ok('empty list', (await r.json()).orders.length===0);
r = await call('PUT','/api/orders/SH000001',{code:KALE, body:{status:'ready',customer:'Regina Public',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01',t:'x',by:'Somebody Else'}]}});
j = await r.json(); ok('Kale adds an order', r.status===200 && j.order.log[0].by==='Kale' && j.order.createdBy==='Kale' && j.order.updatedBy==='Kale', j);
r = await call('GET','/api/orders',{inm:etag}); ok('etag changed after write -> 200', r.status===200); etag = r.headers.get('ETag');
r = await call('GET','/api/orders',{inm:etag}); ok('same etag -> 304', r.status===304);
r = await call('GET','/api/orders',{inm:'W/'+etag}); ok('weak etag -> 304', r.status===304);

let o = await one('SH000001');
r = await call('PUT','/api/orders/SH000001',{code:CAM, body:{...o, status:'embroidery', d:{...o.d, embroidery:'2026-12-02'}, log:[{...o.log[0], by:'Cam'}, {s:'embroidery',d:'2026-12-02',t:'y'}]}});
o = await one('SH000001');
ok('Cam drops it off: new entry by Cam', o.status==='embroidery' && o.log.length===2 && o.log[1].by==='Cam' && o.log[1].d==='2026-12-02', o.log);
ok('earlier entry cannot be rewritten (still Kale)', o.log[0].by==='Kale');
ok('createdBy kept, updatedBy Cam', o.createdBy==='Kale' && o.updatedBy==='Cam');

// Vendor
await call('PUT','/api/orders/SH000002',{body:{status:'ready',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
await call('PUT','/api/orders/SH000003',{body:{status:'shipped',d:{shipped:'2026-11-01'},log:[{s:'shipped',d:'2026-11-01'}]}});
let vlist = await get(EMB);
ok('vendor only sees At embroidery / Pick up', vlist.length===1 && vlist[0].id==='SH000001', vlist.map(x=>x.id));
r = await call('GET','/api/orders',{code:EMB}); const vtag = r.headers.get('ETag');
ok('vendor etag differs from staff etag', vtag && vtag !== etag);
r = await call('PUT','/api/orders/SH000001',{code:EMB, body:{...o, status:'done', customer:'HACKED', note:'x', d:{...o.d, done:'2026-12-10'}, log:o.log.concat([{s:'done',d:'2026-12-10'},{s:'shipped',d:'2026-12-11'}])}});
o = await one('SH000001');
ok('vendor marks complete', r.status===200 && o.status==='done' && o.d.done==='2026-12-10', o);
ok('vendor cannot change customer or note', o.customer==='Regina Public' && !o.note);
ok('vendor gets exactly one history entry, by Embroidery', o.log.length===3 && o.log[2].s==='done' && o.log[2].by==='Embroidery', o.log);
r = await call('PUT','/api/orders/SH000001',{code:EMB, body:{...o, status:'embroidery'}});
o = await one('SH000001');
ok('vendor can undo back to At embroidery', r.status===200 && o.status==='embroidery' && !o.d.done && o.d.embroidery==='2026-12-02' && o.log[3].by==='Embroidery' && o.log[3].s==='embroidery', o);
r = await call('PUT','/api/orders/SH000001',{code:EMB, body:{...o, status:'back', d:{...o.d, back:'2026-12-12'}}}); ok('vendor cannot move to To ship -> 403', r.status===403);
r = await call('PUT','/api/orders/SH000002',{code:EMB, body:{status:'embroidery',d:{embroidery:'2026-12-03'}}}); ok('vendor cannot touch a To drop off order -> 403', r.status===403);
r = await call('PUT','/api/orders/SH000009',{code:EMB, body:{status:'embroidery',d:{embroidery:'2026-12-03'}}}); ok('vendor cannot add orders -> 403', r.status===403);
r = await call('PUT','/api/orders/SH000001',{code:EMB, body:{...o, status:'embroidery', customer:'X'}}); ok('vendor cannot save without a status change -> 403', r.status===403);
r = await call('PUT','/api/orders/SH000001',{code:EMB, body:{...o, status:'done', d:{...o.d, done:'soon'}}}); ok('vendor needs a real date -> 400', r.status===400);
r = await call('DELETE','/api/orders/SH000001',{code:EMB}); ok('vendor cannot delete -> 403', r.status===403);

// Staff undo (shorter log) and date fix still get recorded
o = await one('SH000001');
const before = o.log.length;
r = await call('PUT','/api/orders/SH000001',{code:KAREEM, body:{...o, status:'ready', log:o.log.slice(0,1)}});
o = await one('SH000001');
ok('undo with a shorter log keeps history and adds an entry by Kareem', o.status==='ready' && o.log.length===before+1 && o.log[before].by==='Kareem' && o.log[before].s==='ready', o.log);
r = await call('PUT','/api/orders/SH000001',{code:KAREEM, body:{...o, d:{...o.d, ready:'2026-11-30'}}});
o = await one('SH000001');
ok('date fix is recorded as a fix by Kareem', o.log.at(-1).fix===true && o.log.at(-1).d==='2026-11-30' && o.log.at(-1).by==='Kareem', o.log.at(-1));
r = await call('PUT','/api/orders/SH000001',{code:KAREEM, body:{...o, note:'rush'}});
o = await one('SH000001');
ok('editing a note adds no history entry', o.note==='rush' && o.log.at(-1).fix===true && o.updatedBy==='Kareem');

// Bins
r = await call('PUT','/api/orders/SH000020',{code:KALE, body:{status:'ready',d:{ready:'2026-12-01'},bins:['33',' 7','35','33','bin-12x'],log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000020');
ok('bins cleaned (trimmed, no repeats)', JSON.stringify(o.bins)===JSON.stringify(['33','7','35','BIN12X']), o.bins);
ok('adding with bins logs a bins entry by Kale', o.log.some(e => Array.isArray(e.bins) && e.by==='Kale'), o.log);
r = await call('PUT','/api/orders/SH000020',{code:CAM, body:{...o, bins:['33','7','36']}});
o = await one('SH000020');
ok('Cam changes bins: logged by Cam', JSON.stringify(o.bins)===JSON.stringify(['33','7','36']) && o.log.at(-1).by==='Cam' && o.log.at(-1).bins.join()==='33,7,36', o.log.at(-1));
r = await call('PUT','/api/orders/SH000020',{code:CAM, body:{...o, status:'embroidery', d:{...o.d, embroidery:'2026-12-02'}, log:o.log.concat([{s:'embroidery',d:'2026-12-02'}])}});
o = await one('SH000020');
ok('status change alone adds no bins entry', o.log.at(-1).s==='embroidery' && !o.log.at(-1).bins && o.bins.length===3, o.log.at(-1));
r = await call('PUT','/api/orders/SH000020',{code:EMB, body:{...o, status:'done', bins:['1'], d:{...o.d, done:'2026-12-05'}}});
o = await one('SH000020');
ok('vendor cannot change bins', r.status===200 && o.status==='done' && JSON.stringify(o.bins)===JSON.stringify(['33','7','36']) && !o.log.at(-1).bins, o);
ok('vendor still sees bins', ((await get(EMB)).find(x => x.id==='SH000020') || {}).bins?.length===3);

// Full case boxes (a count)
r = await call('PUT','/api/orders/SH000030',{code:KALE, body:{status:'ready',d:{ready:'2026-12-01'},boxes:'4',bins:['33'],log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000030');
ok('boxes saved as a number', o.boxes===4, o.boxes);
ok('boxes logged by Kale', o.log.some(e => e.boxes===4 && e.by==='Kale'), o.log);
r = await call('PUT','/api/orders/SH000030',{code:CAM, body:{...o, boxes:5}});
o = await one('SH000030');
ok('Cam changes boxes: logged by Cam', o.boxes===5 && o.log.at(-1).boxes===5 && o.log.at(-1).by==='Cam', o.log.at(-1));
r = await call('PUT','/api/orders/SH000030',{code:CAM, body:{...o, boxes:-3}});
o = await one('SH000030');
ok('bad box count becomes 0 (cleared)', o.boxes===0 && o.log.at(-1).boxes===0, o);
r = await call('PUT','/api/orders/SH000030',{code:CAM, body:{...o, boxes:2, status:'embroidery', d:{...o.d, embroidery:'2026-12-02'}, log:o.log.concat([{s:'embroidery',d:'2026-12-02'}])}});
o = await one('SH000030');
r = await call('PUT','/api/orders/SH000030',{code:EMB, body:{...o, status:'done', boxes:9, d:{...o.d, done:'2026-12-04'}}});
o = await one('SH000030');
ok('vendor cannot change boxes', r.status===200 && o.status==='done' && o.boxes===2 && !('boxes' in o.log.at(-1)), o);

// Validation, CORS, delete
r = await call('PUT','/api/orders/SH000010',{body:{status:'nope'}}); ok('bad status -> 400', r.status===400);
r = await call('PUT','/api/orders/bad%20id',{body:{status:'ready'}}); ok('bad id -> 404', r.status===404);
r = await call('PUT','/api/orders/SH000011',{body:{status:'ready',note:'x'.repeat(25000)}}); ok('huge body -> 413', r.status===413);
r = await call('OPTIONS','/api/orders'); ok('CORS preflight 204', r.status===204 && r.headers.get('Access-Control-Allow-Headers').includes('X-Team-Code'));
r = await call('DELETE','/api/orders/SH000002',{code:CAM}); ok('staff can delete', r.status===200);
ok('deleted gone', !(await one('SH000002')));
r = await call('GET','/api/ping',{code:null}); ok('ping open', r.status===200);
console.log(fails ? fails+' FAILED' : 'ALL PASSED'); process.exit(fails?1:0);
