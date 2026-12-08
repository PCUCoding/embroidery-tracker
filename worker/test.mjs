// Runs the Worker against a real SQLite database (node:sqlite) wrapped to look like D1.
// node worker/test.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

function mkDb() {
  const sql = new DatabaseSync(':memory:');
  const db = { prepare(q){ const st = sql.prepare(q); let args=[];
    const api={ bind(...a){ args=a; return api; },
      async run(){ const r = st.run(...args); return {success:true, meta:{changes: Number(r.changes)}}; },
      async first(){ return st.get(...args) || null; },
      async all(){ return {results: st.all(...args)}; } }; return api; },
    async batch(stmts){ const out = []; sql.exec('BEGIN'); try { for (const s of stmts) out.push(await s.run()); sql.exec('COMMIT'); } catch (e) { sql.exec('ROLLBACK'); throw e; } return out; } };
  return db;
}
const env = { DB: mkDb(), TEAM_CODE: 'OLDTEAM1', USER_KAREEM: 'kar-111', USER_CAM: 'CAM 222', USER_KALE: 'KALE333', VENDOR_EMBROIDERY: 'emb444', SYNC_KEY: 'sync-secret-123' };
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

// Sage bill-to names
const sync = (rows, key='sync-secret-123') => worker.fetch(new Request('https://x/api/sage-sync', {method:'POST', headers:{'X-Sync-Key':key,'Content-Type':'application/json'}, body: JSON.stringify({rows})}), env);
r = await sync([{id:'SH000040', name:'Regina Public'}], 'wrong'); ok('sync with wrong key -> 401', r.status===401);
r = await worker.fetch(new Request('https://x/api/sage-sync', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{"rows":[]}'}), env); ok('sync with no key -> 401', r.status===401);
r = await call('GET','/api/orders'); let tagBefore = r.headers.get('ETag');
r = await sync([{id:'sh000040', name:'  Regina   Public Schools '}, {id:'SH000041', name:'U of R'}, {id:'bad id!', name:'x'}]);
j = await r.json(); ok('sync stores names (bad id skipped)', r.status===200 && j.changed===2, j);
r = await call('GET','/api/orders',{inm:tagBefore}); ok('new Sage names change the etag', r.status===200);
let tagAfter = r.headers.get('ETag');
r = await sync([{id:'SH000040', name:'Regina Public Schools'}]); j = await r.json();
ok('unchanged name is not rewritten', j.changed===0, j);
r = await call('GET','/api/orders',{inm:tagAfter}); ok('nothing changed -> 304', r.status===304);
r = await call('GET','/api/lookup?ids=SH000040,sh000041,SH999999');
j = await r.json(); ok('lookup returns Sage names', j.names.SH000040==='Regina Public Schools' && j.names.SH000041==='U of R' && !j.names.SH999999, j);
r = await call('GET','/api/lookup?ids=SH000040',{code:EMB}); ok('vendor cannot use lookup -> 403', r.status===403);
r = await call('GET','/api/lookup?ids=SH000040',{code:null}); ok('lookup needs a login -> 401', r.status===401);
r = await call('PUT','/api/orders/SH000040',{code:KALE, body:{status:'ready',customer:'typed name',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
j = await r.json(); ok('save response shows the Sage name as Customer', j.order.customer==='Regina Public Schools' && j.order.fromSage===true, j.order);
o = await one('SH000040'); ok('list shows the Sage name as Customer', o.customer==='Regina Public Schools' && o.fromSage===true, o);
r = await call('PUT','/api/orders/SH000042',{code:KALE, body:{status:'ready',customer:'Not In Sage Co',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000042'); ok('order not in Sage keeps the typed Customer', o.customer==='Not In Sage Co' && o.fromSage===false, o);
r = await sync([{id:'SH000042', name:'Now In Sage Ltd'}]);
o = await one('SH000042'); ok('name arriving later from Sage takes over', o.customer==='Now In Sage Ltd' && o.fromSage===true, o);
r = await call('PUT','/api/orders/SH000042',{code:CAM, body:{...o, note:'rush'}});
r = await sync([{id:'SH000042', name:''}]);
o = await one('SH000042'); ok('if Sage drops the name, the typed Customer comes back', o.customer==='Not In Sage Co' && o.fromSage===false && o.note==='rush', o);
let many = Array.from({length:1000}, (_, i) => ({id:'SH8' + String(i).padStart(5,'0'), name:'Name ' + i}));
r = await sync(many); j = await r.json(); ok('1000 names in one post are all stored', r.status===200 && j.changed===1000, j);
r = await sync(many); j = await r.json(); ok('posting the same 1000 again changes nothing', j.changed===0, j);
r = await call('GET','/api/lookup?ids=SH800000,SH800999'); j = await r.json(); ok('first and last of the 1000 are there', j.names.SH800000==='Name 0' && j.names.SH800999==='Name 999', j);
let big = Array.from({length:1001}, (_, i) => ({id:'SH9' + String(i).padStart(5,'0'), name:'X'}));
r = await sync(big); ok('more than 1000 rows in one post -> 400', r.status===400);
r = await worker.fetch(new Request('https://x/api/sage-sync', {method:'GET', headers:{'X-Sync-Key':'sync-secret-123'}}), env); ok('sync only accepts POST', r.status===405);

// PO numbers from Sage
r = await sync([{id:'SH000050', name:'Acme Uniforms', po:' 4500123 '}, {id:'SH000051', name:'', po:'PO-77'}]);
j = await r.json(); ok('names and POs stored', j.changed===2, j);
r = await call('GET','/api/lookup?ids=SH000050,SH000051'); j = await r.json();
ok('lookup returns POs', j.pos.SH000050==='4500123' && j.pos.SH000051==='PO-77' && j.names.SH000050==='Acme Uniforms' && !j.names.SH000051, j);
r = await call('PUT','/api/orders/SH000050',{code:KALE, body:{status:'ready',po:'typed po',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
j = await r.json(); ok('saved order shows Sage PO', j.order.po==='4500123' && j.order.poFromSage===true, j.order);
r = await call('PUT','/api/orders/SH000051',{code:KALE, body:{status:'ready',customer:'Typed Name',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000051'); ok('PO from Sage with typed Customer when Sage has no name', o.po==='PO-77' && o.poFromSage && o.customer==='Typed Name' && !o.fromSage, o);
r = await sync([{id:'SH000050', name:'Acme Uniforms', po:'4500123'}]); j = await r.json(); ok('same name and PO: no change', j.changed===0, j);
r = await sync([{id:'SH000050', name:'Acme Uniforms', po:'4500999'}]); j = await r.json(); ok('PO change alone is picked up', j.changed===1, j);
o = await one('SH000050'); ok('new PO shows', o.po==='4500999', o);
r = await call('PUT','/api/orders/SH000052',{code:CAM, body:{status:'ready',po:'  MANUAL-1 ',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000052'); ok('order not in Sage keeps a typed PO', o.po==='MANUAL-1' && o.poFromSage===false, o);
r = await call('PUT','/api/orders/SH000050',{code:CAM, body:{...(await one('SH000050')), note:'x'}});
o = await one('SH000050'); ok('saving an order keeps the typed PO underneath the Sage one', o.po==='4500999' && o.note==='x', o);

// Reused SH numbers: keep the shipped one aside
await sync([{id:'SH000060', name:'First Customer', po:'PO-A'}]);
await call('PUT','/api/orders/SH000060',{code:KALE, body:{status:'ready',bins:['5'],d:{ready:'2026-11-01'},log:[{s:'ready',d:'2026-11-01'}]}});
o = await one('SH000060');
r = await call('POST','/api/orders/SH000060/archive',{code:KAREEM}); ok('cannot keep aside an order that is not shipped -> 409', r.status===409);
await call('PUT','/api/orders/SH000060',{code:CAM, body:{...o, status:'shipped', d:{...o.d, shipped:'2026-11-30'}, log:o.log.concat([{s:'shipped',d:'2026-11-30'}])}});
r = await call('POST','/api/orders/SH000060/archive',{code:EMB}); ok('vendor cannot keep aside -> 403', r.status===403);
r = await call('GET','/api/orders/SH000060/archive'); ok('keep aside needs POST', r.status===405);
await sync([{id:'SH000060', name:'Second Customer', po:'PO-B'}]);
o = await one('SH000060'); ok('shipped order keeps the customer and PO it shipped with when Sage changes', o.customer==='First Customer' && o.po==='PO-A' && o.frozen===true, o);
r = await call('POST','/api/orders/SH000060/archive',{code:KAREEM}); j = await r.json();
ok('shipped order kept as SH000060-1', r.status===200 && j.id==='SH000060-1', j);
let kept = await one('SH000060-1');
ok('kept order has frozen customer and PO, its bins and history', kept && kept.customer==='First Customer' && kept.po==='PO-A' && kept.bins.join()==='5' && kept.log[0].by==='Kale' && kept.log.at(-1).kept==='SH000060-1' && kept.log.at(-1).by==='Kareem' && kept.archivedFrom==='SH000060', kept);
ok('number is free again', !(await one('SH000060')));
await sync([{id:'SH000060', name:'Second Customer', po:'PO-B'}]);
kept = await one('SH000060-1'); ok('new Sage name does not change the kept order', kept.customer==='First Customer' && kept.po==='PO-A', kept);
await call('PUT','/api/orders/SH000060',{code:KALE, body:{status:'ready',d:{ready:'2026-12-01'},log:[{s:'ready',d:'2026-12-01'}]}});
o = await one('SH000060'); ok('new order uses the new Sage name', o.customer==='Second Customer' && o.po==='PO-B' && o.log.length===1 && !o.frozen, o);
r = await call('PUT','/api/orders/SH000050',{code:CAM, body:{...(await one('SH000050')), status:'shipped', d:{shipped:'2026-12-05'}}});
o = await one('SH000050'); ok('typed PO underneath is replaced by the Sage PO on shipping', o.po==='4500999' && o.frozen, o);
r = await call('PUT','/api/orders/SH000050',{code:CAM, body:{...o, status:'ready'}});
o = await one('SH000050'); ok('moving back from Shipped follows Sage again', !o.frozen && o.poFromSage===true, o);
await call('PUT','/api/orders/SH000060',{code:CAM, body:{...o, status:'shipped', d:{...o.d, shipped:'2026-12-20'}, log:o.log.concat([{s:'shipped',d:'2026-12-20'}])}});
r = await call('POST','/api/orders/SH000060/archive',{code:CAM}); j = await r.json(); ok('second time becomes SH000060-2', j.id==='SH000060-2', j);
r = await call('POST','/api/orders/SH000060-1/archive',{code:CAM}); ok('a kept order cannot be kept aside again', r.status===409);
r = await call('POST','/api/orders/SH999998/archive',{code:CAM}); ok('unknown order -> 404', r.status===404);

// Fix orders
await sync([{id:'SH000070', name:'Fix Customer', po:'PO-F'}]);
await call('PUT','/api/orders/SH000070',{code:KALE, body:{status:'done',d:{embroidery:'2026-12-01',done:'2026-12-05'},log:[{s:'done',d:'2026-12-05'}]}});
const fix = (id, body, code=KAREEM) => call('POST','/api/orders/'+id+'/fix',{code, body});
r = await fix('SH000070', {what:'x'}); ok('fix needs whose mistake -> 400', r.status===400);
r = await fix('SH000070', {fault:'Someone'}); ok('fault must be Embroidery or PCU -> 400', r.status===400);
r = await fix('SH000070', {fault:'PCU'}); ok('fix needs what or instruction sheet -> 400', r.status===400);
r = await fix('SH000070', {fault:'Embroidery', what:'x'}, EMB); ok('vendor cannot create fixes -> 403', r.status===403);
r = await fix('SH999997-3', {fault:'PCU', what:'x'}); ok('fix of an unknown kept-aside or fix id -> 404', r.status===404);
r = await fix('SH999997-F1', {fault:'PCU', what:'x'}); ok('fix of an unknown fix id -> 404', r.status===404);
// Older orders that were never in the tracker
await sync([{id:'SH000071', name:'Old Sage Customer', po:'OLD-PO'}]);
r = await fix('SH000071', {fault:'PCU', sheet:true, customer:'Typed name', po:'typed po'}); j = await r.json();
ok('fix of an order not in the tracker: Sage name and PO win', r.status===200 && j.id==='SH000071-F1' && j.order.customer==='Old Sage Customer' && j.order.po==='OLD-PO' && j.order.fixOf==='SH000071' && j.order.fixNo===1, j);
ok('...and no original order is created', !(await one('SH000071')));
r = await fix('SH000072', {fault:'Embroidery', what:'names missing', customer:'  Typed   Name ', po:' P-9 '}); j = await r.json();
ok('not in Sage either: typed customer and PO used', r.status===200 && j.id==='SH000072-F1' && j.order.customer==='Typed Name' && j.order.po==='P-9', j);
r = await fix('SH000072', {fault:'PCU', what:'again'}); j = await r.json();
ok('second fix of an order not in the tracker is F2', j.id==='SH000072-F2' && j.order.fixNo===2, j);
r = await fix('SH000073', {fault:'PCU', what:'x'}, EMB); ok('vendor still cannot create fixes -> 403', r.status===403);
r = await fix('SH000070', {fault:'Embroidery', what:'  5 polos,  logo crooked ', bins:['4','4','9'], boxes:'1', date:'2026-12-08'});
j = await r.json();
ok('creates SH000070-F1 at Ready to send', r.status===200 && j.id==='SH000070-F1' && j.order.status==='ready' && j.order.d.ready==='2026-12-08', j);
let f1 = await one('SH000070-F1');
ok('fix copies customer and PO, keeps fields', f1.customer==='Fix Customer' && f1.po==='PO-F' && f1.fixOf==='SH000070' && f1.fixNo===1 && f1.fault==='Embroidery' && f1.fixWhat==='5 polos, logo crooked' && f1.fixSheet===false && f1.bins.join()==='4,9' && f1.boxes===1 && f1.log[0].by==='Kareem' && f1.log[0].fixStart, f1);
ok('original order untouched', (await one('SH000070')).status==='done');
r = await fix('SH000070-F1', {fault:'PCU', sheet:true, status:'embroidery', date:'2026-12-09'}); j = await r.json();
ok('a fix of a fix becomes F2 of the original, can start At embroidery', j.id==='SH000070-F2' && j.order.status==='embroidery' && j.order.fixSheet===true && j.order.fixWhat==='', j);
r = await call('POST','/api/orders/SH000070-F2/archive',{code:KAREEM}); ok('fix orders cannot be kept aside', r.status===409 || r.status===404);
let vlist2 = await get(EMB);
let vf2 = vlist2.find(o => o.id==='SH000070-F2');
ok('vendor sees the fix At embroidery without whose mistake', vf2 && vf2.fixWhat==='' && vf2.fixSheet===true && !('fault' in vf2), vf2);
ok('vendor does not see the Ready to send fix', !vlist2.some(o => o.id==='SH000070-F1'));
r = await call('PUT','/api/orders/SH000070-F2',{code:EMB, body:{...vf2, status:'done', d:{...vf2.d, done:'2026-12-12'}}});
j = await r.json(); ok('vendor completes a fix; response hides whose mistake', r.status===200 && j.order.status==='done' && !('fault' in j.order), j.order);
ok('whose mistake still stored', (await one('SH000070-F2')).fault==='PCU');
f1 = await one('SH000070-F1');
r = await call('PUT','/api/orders/SH000070-F1',{code:CAM, body:{...f1, fault:'Nobody', fixWhat:'5 polos, logo crooked, see sheet', fixSheet:'yes'}});
f1 = await one('SH000070-F1'); ok('staff edit: bad fault ignored, text and sheet cleaned', f1.fault==='Embroidery' && f1.fixWhat==='5 polos, logo crooked, see sheet' && f1.fixSheet===false, f1);

// Validation, CORS, delete
r = await call('PUT','/api/orders/SH000010',{body:{status:'nope'}}); ok('bad status -> 400', r.status===400);
r = await call('PUT','/api/orders/bad%20id',{body:{status:'ready'}}); ok('bad id -> 404', r.status===404);
r = await call('PUT','/api/orders/SH000011',{body:{status:'ready',note:'x'.repeat(25000)}}); ok('huge body -> 413', r.status===413);
r = await call('OPTIONS','/api/orders'); ok('CORS preflight 204', r.status===204 && r.headers.get('Access-Control-Allow-Headers').includes('X-Team-Code'));
r = await call('DELETE','/api/orders/SH000002',{code:CAM}); ok('staff can delete', r.status===200);
ok('deleted gone', !(await one('SH000002')));
r = await call('GET','/api/ping',{code:null}); ok('ping open', r.status===200);
console.log(fails ? fails+' FAILED' : 'ALL PASSED'); process.exit(fails?1:0);
