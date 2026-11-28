// Rosterly: weekly shift rosters for small teams. No AI inside. Claude connects over MCP.
const http = require('http'), fs = require('fs'), crypto = require('crypto'), path = require('path');
const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
let db = { workspaces: {} };
// Storage: Postgres when DATABASE_URL is set (survives restarts and redeploys), else a local JSON file.
let pool = null, pending = false, writing = false;
const save = () => {
  if (!pool) { try { fs.writeFileSync(DATA, JSON.stringify(db)); } catch (e) {} return; }
  pending = true; flush();
};
async function flush() {
  if (writing) return; writing = true;
  try { while (pending) { pending = false; await pool.query("INSERT INTO kv(k,v) VALUES('db',$1) ON CONFLICT (k) DO UPDATE SET v=$1", [JSON.stringify(db)]); } }
  catch (e) { console.error('save failed', e.message); pending = true; setTimeout(() => { writing = false; flush(); }, 2000); return; }
  writing = false;
}
async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } });
    await pool.query('CREATE TABLE IF NOT EXISTS kv(k text primary key, v text)');
    const r = await pool.query("SELECT v FROM kv WHERE k='db'");
    if (r.rows[0]) db = JSON.parse(r.rows[0].v);
  } else { try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) {} }
}
const rid = (n = 6) => crypto.randomBytes(n).toString('hex');
const DAYS = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const BASE = process.env.PUBLIC_URL || '';

// demo workspace
function seed() {
  if (!db.workspaces['demo-volopay']) { db.workspaces['demo-volopay'] = { name: 'Demo Cafe', rosters: {} }; save(); }
}

// ---------- domain ----------
function normDay(d) {
  const s = String(d || '').slice(0, 3).toLowerCase();
  const i = DAYS.findIndex(x => x.toLowerCase() === s);
  if (i < 0) throw new Error('day must be one of Mon,Tue,Wed,Thu,Fri,Sat,Sun');
  return DAYS[i];
}
function mkShift(s) {
  return { id: rid(3), day: normDay(s.day), start: String(s.start || ''), end: String(s.end || ''), person: String(s.person || ''), role: String(s.role || ''), note: String(s.note || '') };
}
function ws(key) { const w = db.workspaces[key]; if (!w) throw new Error('Unknown workspace key'); return w; }
function findRoster(id) {
  for (const [k, w] of Object.entries(db.workspaces)) if (w.rosters[id]) return { key: k, w, r: w.rosters[id] };
  return null;
}
function createRoster(key, a) {
  const w = ws(key);
  const r = { id: rid(4), title: String(a.title || 'Weekly roster'), week_start: String(a.week_start || ''), notes: String(a.notes || ''), shifts: (a.shifts || []).map(mkShift), updated: new Date().toISOString() };
  w.rosters[r.id] = r; save(); return r;
}
function summary(r) {
  const people = [...new Set(r.shifts.map(s => s.person).filter(Boolean))];
  const conflicts = findConflicts(r);
  return { id: r.id, title: r.title, week_start: r.week_start, shift_count: r.shifts.length, people, conflicts };
}
const toMin = t => { const m = /^(\d{1,2}):?(\d{2})?/.exec(t || ''); return m ? (+m[1]) * 60 + (+(m[2] || 0)) : null; };
function findConflicts(r) {
  const out = [];
  for (const d of DAYS) {
    const day = r.shifts.filter(s => s.day === d && s.person);
    for (let i = 0; i < day.length; i++) for (let j = i + 1; j < day.length; j++) {
      const a = day[i], b = day[j];
      if (a.person.toLowerCase() !== b.person.toLowerCase()) continue;
      const a1 = toMin(a.start), a2 = toMin(a.end), b1 = toMin(b.start), b2 = toMin(b.end);
      if ([a1, a2, b1, b2].includes(null)) continue;
      if (a1 < b2 && b1 < a2) out.push(`${a.person} is double-booked on ${d} (${a.start}-${a.end} and ${b.start}-${b.end})`);
    }
  }
  return out;
}
function rosterText(r) {
  const lines = [`${r.title}${r.week_start ? ' (week of ' + r.week_start + ')' : ''}`];
  for (const d of DAYS) {
    const ss = r.shifts.filter(s => s.day === d).sort((a, b) => (toMin(a.start) || 0) - (toMin(b.start) || 0));
    if (ss.length) lines.push(`${d}: ` + ss.map(s => `${s.start}-${s.end} ${s.person}${s.role ? ' (' + s.role + ')' : ''}`).join('; '));
  }
  return lines.join('\n');
}

// ---------- MCP (streamable HTTP, stateless JSON) ----------
const shiftSchema = { type: 'object', properties: { day: { type: 'string', description: 'Mon..Sun' }, start: { type: 'string', description: '24h HH:MM, e.g. 09:00' }, end: { type: 'string', description: '24h HH:MM' }, person: { type: 'string' }, role: { type: 'string', description: 'e.g. Barista, Cashier, Front desk' }, note: { type: 'string' } }, required: ['day', 'start', 'end', 'person'] };
const TOOLS = [
  { name: 'create_roster', description: 'Create a new weekly shift roster in the user\'s Rosterly workspace. Returns the roster id plus a link where the manager can edit it and a public link to share with staff.', inputSchema: { type: 'object', properties: { title: { type: 'string' }, week_start: { type: 'string', description: 'Monday date, YYYY-MM-DD' }, notes: { type: 'string' }, shifts: { type: 'array', items: shiftSchema } }, required: ['title', 'shifts'] } },
  { name: 'list_rosters', description: 'List rosters in the workspace with people and any double-booking conflicts.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_roster', description: 'Get one roster with all shifts (including edits the manager made in the app).', inputSchema: { type: 'object', properties: { roster_id: { type: 'string' } }, required: ['roster_id'] } },
  { name: 'add_shift', description: 'Add a shift to an existing roster.', inputSchema: { type: 'object', properties: { roster_id: { type: 'string' }, shift: shiftSchema }, required: ['roster_id', 'shift'] } },
  { name: 'update_shift', description: 'Change fields of a shift (day, start, end, person, role, note).', inputSchema: { type: 'object', properties: { roster_id: { type: 'string' }, shift_id: { type: 'string' }, changes: { type: 'object' } }, required: ['roster_id', 'shift_id', 'changes'] } },
  { name: 'delete_shift', description: 'Remove a shift from a roster.', inputSchema: { type: 'object', properties: { roster_id: { type: 'string' }, shift_id: { type: 'string' } }, required: ['roster_id', 'shift_id'] } },
];
function links(key, r, origin) { return { roster_id: r.id, edit_link: `${origin}/w/${key}/r/${r.id}`, share_link_for_staff: `${origin}/r/${r.id}` }; }
function callTool(key, name, a, origin) {
  const w = ws(key);
  const need = id => { const r = w.rosters[id]; if (!r) throw new Error('Roster not found in this workspace'); return r; };
  let out;
  if (name === 'create_roster') { const r = createRoster(key, a); out = { ...links(key, r, origin), shifts: r.shifts.length, conflicts: findConflicts(r) }; }
  else if (name === 'list_rosters') out = Object.values(w.rosters).map(summary);
  else if (name === 'get_roster') { const r = need(a.roster_id); out = { ...links(key, r, origin), title: r.title, week_start: r.week_start, notes: r.notes, shifts: r.shifts, conflicts: findConflicts(r) }; }
  else if (name === 'add_shift') { const r = need(a.roster_id); const s = mkShift(a.shift); r.shifts.push(s); r.updated = new Date().toISOString(); save(); out = { added: s, conflicts: findConflicts(r) }; }
  else if (name === 'update_shift') { const r = need(a.roster_id); const s = r.shifts.find(x => x.id === a.shift_id); if (!s) throw new Error('Shift not found'); const c = a.changes || {}; for (const f of ['day', 'start', 'end', 'person', 'role', 'note']) if (f in c) s[f] = f === 'day' ? normDay(c[f]) : String(c[f]); r.updated = new Date().toISOString(); save(); out = { updated: s, conflicts: findConflicts(r) }; }
  else if (name === 'delete_shift') { const r = need(a.roster_id); r.shifts = r.shifts.filter(x => x.id !== a.shift_id); r.updated = new Date().toISOString(); save(); out = { deleted: a.shift_id }; }
  else throw new Error('Unknown tool');
  return out;
}
function rpc(key, msg, origin) {
  const { id, method, params } = msg;
  if (id === undefined) return null; // notification
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') return ok({ protocolVersion: (params && params.protocolVersion) || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'rosterly', version: '1.0.0' }, instructions: 'Rosterly builds weekly staff rosters. Read the user\'s availability (text or photo), then call create_roster. Give the user the edit_link and share_link_for_staff.' });
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'tools/call') {
      try { const out = callTool(key, params.name, params.arguments || {}, origin); return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }); }
      catch (e) { return ok({ isError: true, content: [{ type: 'text', text: 'Error: ' + e.message }] }); }
    }
    return err(-32601, 'Method not found');
  } catch (e) { return err(-32603, e.message); }
}

// ---------- web ----------
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f6f7fb;color:#1b1f2a}
header{background:#1d2b64;color:#fff;padding:14px 24px;display:flex;align-items:center;gap:12px}header a{color:#fff;text-decoration:none;font-weight:700;font-size:20px}
main{max-width:980px;margin:24px auto;padding:0 16px}.card{background:#fff;border-radius:12px;padding:20px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{margin:0 0 8px}h2{margin:0 0 12px;font-size:18px}button,.btn{background:#3b5bdb;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-size:14px;cursor:pointer;text-decoration:none;display:inline-block}
button.ghost{background:#e9ecf5;color:#1b1f2a}button.danger{background:#e03131}input,textarea{font:inherit;padding:6px 8px;border:1px solid #cdd3e2;border-radius:6px;width:100%}
table{width:100%;border-collapse:collapse}td,th{padding:4px;text-align:left;font-size:14px;vertical-align:middle}th{color:#5b6478;font-weight:600}.day{font-weight:700;background:#eef1fb;padding:6px 10px;border-radius:6px;margin:12px 0 4px}
.warn{background:#fff4e6;border:1px solid #ffd8a8;color:#a14a00;padding:10px;border-radius:8px;margin-bottom:12px}.muted{color:#5b6478;font-size:14px}code{background:#eef1fb;padding:2px 6px;border-radius:4px;word-break:break-all}
.pill{display:inline-block;background:#e7f5ff;color:#1864ab;border-radius:99px;padding:2px 10px;font-size:13px;margin:2px}@media print{header,.noprint{display:none}}`;
const page = (title, body, script = '') => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><header><a href="/">Rosterly</a><span style="opacity:.7">Shift rosters that Claude builds and you control</span></header><main>${body}</main><script>${script}</script></body></html>`;

function landing() {
  return page('Rosterly', `<div class="card"><h1>Weekly staff rosters, built by your Claude.</h1>
<p>Tell Claude who is available and when. Rosterly turns it into a live roster your team can open on their phones. You fix anything by hand. The rota stays online after the chat ends, flags double-bookings and updates for everyone when you change it.</p>
<p class="muted">The app has no AI inside. Your own Claude plan does the thinking. Rosterly just keeps the roster live.</p>
<p><button onclick="mk()">Create my workspace</button> &nbsp; <a class="btn ghost" href="/w/demo-volopay">Open the demo workspace</a></p></div>
<div class="card"><h2>How it works</h2><ol><li>Create a workspace. You get a private link and a connector URL.</li><li>In Claude, add the connector URL (Settings, Connectors, Add custom connector).</li><li>Ask: "Make next week's roster for my cafe from these availability messages."</li><li>Open the edit link Claude returns, adjust, and share the staff link.</li></ol></div>`,
    `async function mk(){const n=prompt('Business name?','My Shop');if(n===null)return;const r=await fetch('/api/workspaces',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:n})});const j=await r.json();location='/w/'+j.key}`);
}
function dashboard(key) {
  const origin = BASE;
  return page('Workspace', `<div class="card"><h1 id="nm"></h1><p class="muted">Private workspace. Keep this page link to yourself.</p>
<h2>Connect Claude</h2><p>In Claude go to Settings, Connectors, Add custom connector, and paste this URL:</p><p><code id="mcp"></code></p>
<p class="muted">Then ask: "Create next week's roster for my cafe. Priya can do Mon-Wed mornings, Arun is free Thu-Sun after 2pm..." Claude creates the roster here.</p></div>
<div class="card"><h2>Rosters</h2><div id="list" class="muted">Loading...</div><p><button class="ghost" onclick="newR()">+ New blank roster</button></p></div>`,
    `const key=${JSON.stringify(key)};document.getElementById('mcp').textContent=location.origin+'/mcp/'+key;
async function load(){const r=await fetch('/api/w/'+key);const j=await r.json();document.getElementById('nm').textContent=j.name;
const el=document.getElementById('list');if(!j.rosters.length){el.textContent='No rosters yet. Ask Claude to create one.';return}
el.innerHTML=j.rosters.map(x=>'<div style="padding:10px 0;border-bottom:1px solid #eee"><a href="/w/'+key+'/r/'+x.id+'"><b>'+x.title.replace(/</g,'&lt;')+'</b></a> <span class="muted">week of '+(x.week_start||'?')+', '+x.shift_count+' shifts</span><br>'+x.people.map(p=>'<span class="pill">'+p.replace(/</g,'&lt;')+'</span>').join('')+(x.conflicts.length?' <span style="color:#c92a2a">'+x.conflicts.length+' conflict(s)</span>':'')+'</div>').join('')}
async function newR(){const r=await fetch('/api/w/'+key+'/rosters',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:'New roster',shifts:[]})});const j=await r.json();location='/w/'+key+'/r/'+j.id}
load()`);
}
function editor(key, id) {
  return page('Edit roster', `<div class="card"><div id="warn"></div><input id="title" style="font-size:22px;font-weight:700;margin-bottom:8px"><div style="display:flex;gap:8px"><div style="flex:1"><span class="muted">Week starting</span><input id="wk" type="date"></div><div style="flex:2"><span class="muted">Notes for staff</span><input id="notes"></div></div></div>
<div class="card"><div id="days"></div><p class="noprint"><button class="ghost" onclick="addS()">+ Add shift</button> <span id="st" class="muted"></span></p></div>
<div class="card noprint"><h2>Share with staff</h2><p>Live link (read only, updates when you edit): <code id="pub"></code></p><button class="ghost" onclick="window.print()">Print</button> <a class="btn ghost" href="/w/${key}">Back to workspace</a></div>`,
    `const key=${JSON.stringify(key)},id=${JSON.stringify(id)},D=${JSON.stringify(DAYS)};let R;const api='/api/w/'+key+'/rosters/'+id;
document.getElementById('pub').textContent=location.origin+'/r/'+id;
const q=s=>String(s).replace(/"/g,'&quot;');
async function load(){R=await (await fetch(api)).json();draw()}
function draw(){title.value=R.title;wk.value=R.week_start||'';notes.value=R.notes||'';
warn.innerHTML=R.conflicts.map(c=>'<div class="warn">'+c.replace(/</g,'&lt;')+'</div>').join('');
days.innerHTML=D.map(d=>{const ss=R.shifts.filter(s=>s.day===d);if(!ss.length)return'';return '<div class="day">'+d+'</div><table><tr><th>Start</th><th>End</th><th>Person</th><th>Role</th><th>Note</th><th></th></tr>'+ss.map(s=>'<tr><td><input value="'+q(s.start)+'" onchange="ch(\\''+s.id+'\\',\\'start\\',this.value)"></td><td><input value="'+q(s.end)+'" onchange="ch(\\''+s.id+'\\',\\'end\\',this.value)"></td><td><input value="'+q(s.person)+'" onchange="ch(\\''+s.id+'\\',\\'person\\',this.value)"></td><td><input value="'+q(s.role)+'" onchange="ch(\\''+s.id+'\\',\\'role\\',this.value)"></td><td><input value="'+q(s.note)+'" onchange="ch(\\''+s.id+'\\',\\'note\\',this.value)"></td><td><select onchange="ch(\\''+s.id+'\\',\\'day\\',this.value)">'+D.map(x=>'<option'+(x===d?' selected':'')+'>'+x+'</option>').join('')+'</select> <button class="danger" onclick="del(\\''+s.id+'\\')">x</button></td></tr>').join('')+'</table>'}).join('')||'<p class="muted">No shifts yet.</p>'}
async function send(m,u,b){st.textContent='Saving...';const r=await fetch(u,{method:m,headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});R=await r.json();draw();st.textContent='Saved'}
const ch=(sid,f,v)=>send('PATCH',api+'/shifts/'+sid,{[f]:v});const del=sid=>send('DELETE',api+'/shifts/'+sid);
const addS=()=>send('POST',api+'/shifts',{day:'Mon',start:'09:00',end:'17:00',person:'',role:''});
for(const [el,f] of [[title,'title'],[wk,'week_start'],[notes,'notes']])el.onchange=()=>send('PATCH',api,{[f]:el.value});
load()`);
}
function publicView(id) {
  const f = findRoster(id);
  if (!f) return page('Not found', '<div class="card">Roster not found.</div>');
  const r = f.r;
  const rows = DAYS.map(d => {
    const ss = r.shifts.filter(s => s.day === d).sort((a, b) => (toMin(a.start) || 0) - (toMin(b.start) || 0));
    if (!ss.length) return '';
    return `<div class="day">${d}</div><table>${ss.map(s => `<tr><td style="width:130px"><b>${esc(s.start)} - ${esc(s.end)}</b></td><td>${esc(s.person)}</td><td class="muted">${esc(s.role)}</td><td class="muted">${esc(s.note)}</td></tr>`).join('')}</table>`;
  }).join('') || '<p class="muted">No shifts yet.</p>';
  return page(r.title, `<div class="card"><h1>${esc(r.title)}</h1><p class="muted">${r.week_start ? 'Week of ' + esc(r.week_start) + '. ' : ''}${esc(r.notes)}</p>${rows}<p class="muted noprint">Live roster. Updated ${esc(r.updated)}. Refresh to see changes.</p></div>`);
}

function body(req) { return new Promise(res => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { res({}); } }); }); }
const send = (res, code, data, type = 'application/json') => { res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }); res.end(type === 'application/json' ? JSON.stringify(data) : data); };

function start() { seed(); http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; let m;
  const proto = req.headers['x-forwarded-proto'] || 'http'; const origin = BASE || `${proto}://${req.headers.host}`;
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain');
    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if ((m = /^\/mcp\/([\w-]+)$/.exec(p))) {
      if (!db.workspaces[m[1]]) return send(res, 404, { error: 'unknown workspace' });
      if (req.method === 'GET') return send(res, 405, { error: 'POST only' });
      const msg = await body(req);
      if (Array.isArray(msg)) { const out = msg.map(x => rpc(m[1], x, origin)).filter(Boolean); return out.length ? send(res, 200, out) : send(res, 202, '', 'text/plain'); }
      const out = rpc(m[1], msg, origin); return out ? send(res, 200, out) : send(res, 202, '', 'text/plain');
    }
    if (p === '/api/workspaces' && req.method === 'POST') { const b = await body(req); const key = rid(8); db.workspaces[key] = { name: String(b.name || 'My workspace').slice(0, 80), rosters: {} }; save(); return send(res, 200, { key }); }
    if ((m = /^\/api\/w\/([\w-]+)$/.exec(p))) { const w = ws(m[1]); return send(res, 200, { name: w.name, rosters: Object.values(w.rosters).map(summary) }); }
    if ((m = /^\/api\/w\/([\w-]+)\/rosters$/.exec(p)) && req.method === 'POST') { const r = createRoster(m[1], await body(req)); return send(res, 200, { ...r, conflicts: findConflicts(r) }); }
    if ((m = /^\/api\/w\/([\w-]+)\/rosters\/(\w+)(?:\/shifts(?:\/(\w+))?)?$/.exec(p))) {
      const w = ws(m[1]); const r = w.rosters[m[2]]; if (!r) return send(res, 404, { error: 'not found' });
      const isShifts = p.includes('/shifts');
      if (req.method === 'PATCH' && !isShifts) { const b = await body(req); for (const f of ['title', 'week_start', 'notes']) if (f in b) r[f] = String(b[f]); }
      else if (req.method === 'POST' && isShifts) r.shifts.push(mkShift(await body(req)));
      else if (req.method === 'PATCH' && isShifts) { const s = r.shifts.find(x => x.id === m[3]); const b = await body(req); if (s) for (const f of ['day', 'start', 'end', 'person', 'role', 'note']) if (f in b) s[f] = f === 'day' ? normDay(b[f]) : String(b[f]); }
      else if (req.method === 'DELETE' && isShifts) r.shifts = r.shifts.filter(x => x.id !== m[3]);
      if (req.method !== 'GET') { r.updated = new Date().toISOString(); save(); }
      return send(res, 200, { ...r, conflicts: findConflicts(r) });
    }
    if (p === '/') return send(res, 200, landing(), 'text/html');
    if ((m = /^\/w\/([\w-]+)$/.exec(p))) return db.workspaces[m[1]] ? send(res, 200, dashboard(m[1]), 'text/html') : send(res, 404, page('Not found', '<div class="card">Unknown workspace.</div>'), 'text/html');
    if ((m = /^\/w\/([\w-]+)\/r\/(\w+)$/.exec(p))) return send(res, 200, editor(m[1], m[2]), 'text/html');
    if ((m = /^\/r\/(\w+)$/.exec(p))) return send(res, 200, publicView(m[1]), 'text/html');
    send(res, 404, 'Not found', 'text/plain');
  } catch (e) { send(res, 400, { error: e.message }); }
}).listen(PORT, () => console.log('Rosterly on ' + PORT)); }
init().then(start).catch(e => { console.error('init failed', e); process.exit(1); });
