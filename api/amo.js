// Перенос данных из amoCRM (REST API v4) в «Брокс». Только чтение amoCRM; запускает администратор.
// scan — разведка: воронки, пользователи, поля и количество записей, ничего не переносит.
const { caller, getDoc, putDoc, isAdmin, configured, sb, URL_, SRV } = require('./_sb');
const FOREVER = '876000h';

const TOKEN = process.env.AMO_TOKEN || '';
const DOMAIN = (process.env.AMO_DOMAIN || 'idpos.amocrm.ru').replace(/^https?:\/\//, '').replace(/\/.*$/, '');

async function amo(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch('https://' + DOMAIN + '/api/v4/' + path, { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1200)); continue; } // amoCRM: не больше 7 запросов в секунду
    if (r.status === 204) return null;
    const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { j = text; }
    if (r.status === 401) throw new Error('amoCRM не принял токен. Проверьте AMO_TOKEN в Vercel.');
    if (!r.ok) throw new Error('amoCRM ответил ' + r.status + (j && j.title ? ': ' + j.title : ''));
    return j;
  }
  throw new Error('amoCRM просит подождать: слишком много запросов.');
}

// Количество записей: amoCRM не отдаёт итог, поэтому ищем последнюю непустую страницу по 250 записей.
async function count(entity) {
  const has = async p => { const j = await amo(entity + '?limit=250&page=' + p); const list = j && j._embedded && Object.values(j._embedded)[0]; return Array.isArray(list) ? list.length : 0; };
  if (!(await has(1))) return 0;
  let lo = 1, hi = 2;
  while (await has(hi)) { lo = hi; hi *= 2; if (hi > 4096) break; }
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await has(mid)) lo = mid; else hi = mid; }
  return (lo - 1) * 250 + await has(lo);
}

// ── Перенос: общие помощники ─────────────────────────────────────────────
const WON = 'won', LOST = 'lost';
const KNOWN_PIPES = { 'brocs': 'main', 'рег отдел': 'p_reg', 'другие продукты': 'p_other' };
// Служебные поля рекламы и форм прячем под «Ещё поля» в карточке сделки.
const HIDDEN_FIELD = /^(utm|openstat|roistat|gclid|yclid|fbclid|_ym_|gclientid|referrer|from$|tranid|formid|referer|formname|utm_id|input$|checkbox$|emfy|web компания|ключевые слова|реферальные|клиент пользователя|местоположение клиента|сайт$|м$|д$)/i;
const iso = t => t ? new Date(Number(t) * 1000).toISOString() : '';
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
function normPhone(p) { let d = String(p || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); if (d.length === 10) d = '7' + d; return d.length >= 10 ? d : ''; }
const list = (j, key) => (j && j._embedded && j._embedded[key]) || [];

async function bulk(rows) {
  for (let i = 0; i < rows.length; i += 400) {
    const r = await sb('/rest/v1/docs?on_conflict=col,id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + 400)) });
    if (!r.ok) throw new Error('База не приняла записи: ' + (r.body && (r.body.message || r.body.hint) || r.status));
  }
}
async function all(path, key, max) {
  const out = [];
  for (let page = 1; page <= (max || 40); page++) {
    const j = await amo(path + (path.includes('?') ? '&' : '?') + 'limit=250&page=' + page);
    const l = list(j, key); out.push(...l); if (l.length < 250) break;
  }
  return out;
}

// Структура: воронки и этапы как в amoCRM, поля сделок. Существующие этапы с тем же названием сохраняют свой id.
async function importStructure() {
  const pipes = list(await amo('leads/pipelines'), 'pipelines');
  const pr = await sb('/rest/v1/docs?col=eq.pipelines&select=id,data');
  const have = Array.isArray(pr.body) ? pr.body : [];
  const pipeMap = {}, stageMap = {}, rows = [];
  pipes.sort((a, b) => (a.sort || 0) - (b.sort || 0)).forEach((p, i) => {
    const ex = have.find(h => norm(h.data.name) === norm(p.name)) || have.find(h => h.id === KNOWN_PIPES[norm(p.name)]);
    const id = ex ? ex.id : (KNOWN_PIPES[norm(p.name)] || 'amo_' + p.id);
    pipeMap[p.id] = id;
    const old = (ex && ex.data.stages) || [];
    const stages = [];
    ((p._embedded && p._embedded.statuses) || []).sort((a, b) => (a.sort || 0) - (b.sort || 0)).forEach(s => {
      if (s.id === 142) { stageMap[s.id] = WON; return; }
      if (s.id === 143) { stageMap[s.id] = LOST; return; }
      const o = old.find(x => norm(x.name) === norm(s.name));
      const sid = o ? o.id : 's' + s.id;
      stageMap[s.id] = sid; stages.push({ id: sid, name: String(s.name).trim(), color: s.color || '#99ccff' });
    });
    old.forEach(o => { if (!stages.some(x => x.id === o.id)) stages.push(o); }); // старые этапы, которых нет в amoCRM, не теряем
    rows.push({ col: 'pipelines', id, data: Object.assign({}, ex ? ex.data : {}, { name: String(p.name).trim(), stages, order: i, amoId: p.id }) });
  });
  // Поля сделок
  const cf = list(await amo('leads/custom_fields?limit=250'), 'custom_fields');
  const cur = ((await getDoc('config', 'dealfields')) || {}).list || [];
  const fieldMap = {}, L = cur.slice();
  const TYPE = { text: 'text', textarea: 'textarea', numeric: 'number', price: 'number', select: 'select', radiobutton: 'select', multiselect: 'multiselect', checkbox: 'checkbox', date: 'date', date_time: 'date', birthday: 'date', url: 'url' };
  cf.forEach(f => {
    const ex = L.find(x => x.amoId === f.id) || L.find(x => norm(x.name) === norm(f.name) && !x.amoId);
    const type = TYPE[f.type] || 'text', options = (f.enums || []).map(e => String(e.value));
    if (ex) { ex.amoId = f.id; if (HAS(type) && options.length) ex.options = Array.from(new Set([...(ex.options || []), ...options])); fieldMap[f.id] = ex.id; return; }
    const id = 'f_amo_' + f.id;
    L.push({ id, name: String(f.name).trim(), type, options: HAS(type) ? options : [], amoId: f.id, hidden: HIDDEN_FIELD.test(String(f.name).trim()) });
    fieldMap[f.id] = id;
  });
  rows.push({ col: 'config', id: 'dealfields', data: { list: L } });
  await bulk(rows);
  const st = { pipeMap, stageMap, fieldMap, at: new Date().toISOString() };
  await putDoc('config', 'amo_struct', st);
  return st;
}
const HAS = t => t === 'select' || t === 'multiselect';

function cfValues(entity, fieldMap) {
  const f = {}, extra = {};
  (entity.custom_fields_values || []).forEach(v => {
    const vals = (v.values || []).map(x => x.value);
    if (!vals.length) return;
    const id = fieldMap && fieldMap[v.field_id];
    let val = v.field_type === 'multiselect' ? vals.map(String) : vals[0];
    if (/date|birthday/.test(v.field_type || '')) val = typeof val === 'number' ? iso(val).slice(0, 10) : String(val).slice(0, 10);
    if (v.field_type === 'checkbox') val = !!val;
    if (id) f[id] = val; else extra[v.field_name] = Array.isArray(val) ? val.join(', ') : val;
  });
  return { f, extra };
}
const firstCode = (e, code) => { const v = (e.custom_fields_values || []).find(x => x.field_code === code); return v && v.values && v.values[0] ? String(v.values[0].value) : ''; };

function companyRow(c, own, uname) {
  const { extra } = cfValues(c);
  const pick = re => { const k = Object.keys(extra).find(k => re.test(k)); return k ? String(extra[k]) : ''; };
  return { col: 'companies', id: 'aco' + c.id, data: { name: c.name || 'Компания ' + c.id, owner: own(c.responsible_user_id), amoOwner: uname(c.responsible_user_id),
    city: pick(/город/i), bin: pick(/бин|иин/i), form: pick(/форма|ип|тоо/i), phone: firstCode(c, 'PHONE'), extra, createdAt: iso(c.created_at), amoId: c.id } };
}
function contactRow(c, own, uname) {
  const { extra } = cfValues(c); const phone = firstCode(c, 'PHONE'), co = (c._embedded && c._embedded.companies || [])[0];
  return { col: 'contacts', id: 'ac' + c.id, data: { name: c.name || ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || 'Контакт ' + c.id,
    phone, phoneNorm: normPhone(phone), email: firstCode(c, 'EMAIL'), company: co ? 'aco' + co.id : '', owner: own(c.responsible_user_id), amoOwner: uname(c.responsible_user_id),
    extra, createdAt: iso(c.created_at), amoId: c.id } };
}
// Контакты или компании без сделок: страница по 250 записей в порядке id.
async function importPlain(kind, page, users) {
  const own = id => users.map[String(id)] || '', uname = id => users.names[String(id)] || '';
  const items = list(await amo(kind + '?limit=250&page=' + page + '&order[id]=asc' + (kind === 'contacts' ? '&with=companies' : '')), kind);
  await bulk(items.map(c => kind === 'contacts' ? contactRow(c, own, uname) : companyRow(c, own, uname)));
  return { [kind]: items.length, done: items.length < 250 };
}

// Пачка сделок: сделки, их контакты, компании, примечания, звонки и задачи — всё одной записью в базу.
async function importLeads(query, st, users) {
  const leads = list(await amo('leads?with=contacts,loss_reason&' + query), 'leads');
  if (!leads.length) return { leads: 0, done: true };
  const own = id => users.map[String(id)] || '';
  const uname = id => (users.names[String(id)] || '');
  const rows = [], ids = leads.map(l => l.id);
  // Контакты и компании
  const cIds = new Set(), coIds = new Set();
  leads.forEach(l => { (l._embedded.contacts || []).forEach(c => cIds.add(c.id)); (l._embedded.companies || []).forEach(c => coIds.add(c.id)); });
  const contacts = cIds.size ? await all('contacts?with=companies&' + [...cIds].map(id => 'filter[id][]=' + id).join('&'), 'contacts', 2) : [];
  const companies = coIds.size ? await all('companies?' + [...coIds].map(id => 'filter[id][]=' + id).join('&'), 'companies', 2) : [];
  companies.forEach(c => rows.push(companyRow(c, own, uname)));
  contacts.forEach(c => rows.push(contactRow(c, own, uname)));
  if (0) companies.forEach(c => {
    const { extra } = cfValues(c);
    const pick = re => { const k = Object.keys(extra).find(k => re.test(k)); return k ? String(extra[k]) : ''; };
    rows.push({ col: 'companies', id: 'aco' + c.id, data: { name: c.name || 'Компания ' + c.id, owner: own(c.responsible_user_id), amoOwner: uname(c.responsible_user_id),
      city: pick(/город/i), bin: pick(/бин|иин/i), form: pick(/форма|ип|тоо/i), phone: firstCode(c, 'PHONE'), extra, createdAt: iso(c.created_at), amoId: c.id } });
  });
  if (0) contacts.forEach(c => {
    const { extra } = cfValues(c); const phone = firstCode(c, 'PHONE'), co = (c._embedded && c._embedded.companies || [])[0];
    rows.push({ col: 'contacts', id: 'ac' + c.id, data: { name: c.name || ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || 'Контакт ' + c.id,
      phone, phoneNorm: normPhone(phone), email: firstCode(c, 'EMAIL'), company: co ? 'aco' + co.id : '', owner: own(c.responsible_user_id), amoOwner: uname(c.responsible_user_id),
      extra, createdAt: iso(c.created_at), amoId: c.id } });
  });
  const contactPhone = {}; contacts.forEach(c => { contactPhone[c.id] = normPhone(firstCode(c, 'PHONE')); });
  // Примечания и звонки
  const notes = await all('leads/notes?' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'notes', 20);
  const notesBy = {};
  notes.sort((a, b) => a.created_at - b.created_at).forEach(n => {
    const p = n.params || {}, at = iso(n.created_at), by = own(n.created_by);
    const dealId = 'a' + n.entity_id;
    if (n.note_type === 'call_in' || n.note_type === 'call_out') {
      const talk = Number(p.duration) || 0;
      rows.push({ col: 'chat', id: 'acall_' + n.id, data: { deal: dealId, contact: '', owner: '', channel: 'phone', dir: n.note_type === 'call_in' ? 'in' : 'out', type: 'call', text: '',
        at, by, name: '', call: { uuid: '', phone: normPhone(p.phone), talk, missed: n.note_type === 'call_in' && !talk, link: p.link || '', amo: true } } });
      return;
    }
    let text = p.text || '', kind = 'note', sys = false;
    if (n.note_type === 'service_message' || n.note_type === 'extended_service_message') { sys = true; text = [p.service, p.text].filter(Boolean).join(': '); }
    else if (n.note_type === 'attachment') text = '📎 ' + (p.original_name || 'файл');
    else if (n.note_type === 'sms_in' || n.note_type === 'sms_out') text = 'SMS: ' + (p.text || '');
    else if (n.note_type === 'geolocation') text = '📍 ' + (p.address || p.text || 'геопозиция');
    if (!text) return;
    (notesBy[dealId] = notesBy[dealId] || []).push(Object.assign({ by, amoBy: by ? '' : uname(n.created_by), at, text: String(text).slice(0, 4000) }, sys ? { sys: true } : { kind }));
  });
  // Задачи
  const tasks = await all('tasks?filter[entity_type]=leads&' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'tasks', 10);
  const TT = { 1: 'Звонок', 2: 'Встреча', 3: 'Письмо' };
  tasks.forEach(t => rows.push({ col: 'tasks', id: 'at' + t.id, data: { text: (t.text || 'Задача') + (t.result && t.result.text ? ' — ' + t.result.text : ''), type: TT[t.task_type_id] || 'Дело',
    due: iso(t.complete_till), owner: own(t.responsible_user_id), amoOwner: uname(t.responsible_user_id), deal: 'a' + t.entity_id, done: !!t.is_completed,
    createdAt: iso(t.created_at), by: own(t.created_by), amoId: t.id } }));
  // Сделки
  const lostField = st.lostField;
  leads.forEach(l => {
    const { f } = cfValues(l, st.fieldMap);
    const lr = l._embedded.loss_reason && l._embedded.loss_reason[0];
    if (lr && lostField && !f[lostField]) f[lostField] = lr.name;
    const mainC = (l._embedded.contacts || []).find(c => c.is_main) || (l._embedded.contacts || [])[0];
    const co = (l._embedded.companies || [])[0];
    const stage = st.stageMap[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : '');
    rows.push({ col: 'deals', id: 'a' + l.id, data: {
      title: l.name || 'Сделка #' + l.id, budget: Number(l.price) || 0, pipeline: st.pipeMap[l.pipeline_id] || 'main', stage: stage || 's' + l.status_id,
      owner: own(l.responsible_user_id), amoOwner: uname(l.responsible_user_id), contact: mainC ? 'ac' + mainC.id : '', company: co ? 'aco' + co.id : '',
      tags: ((l._embedded.tags || []).map(t => t.name)), f, notes: (notesBy['a' + l.id] || []).slice(-300),
      createdAt: iso(l.created_at), updatedAt: iso(l.updated_at), closedAt: l.closed_at ? iso(l.closed_at) : undefined, amoId: l.id } });
  });
  // Звонкам из amoCRM проставляем контакт и ответственного по сделке
  const dealOf = {}; rows.filter(r => r.col === 'deals').forEach(r => { dealOf[r.id] = r.data; });
  rows.forEach(r => { if (r.col === 'chat' && dealOf[r.data.deal]) { r.data.contact = dealOf[r.data.deal].contact; r.data.owner = dealOf[r.data.deal].owner; r.data.name = ''; } });
  await bulk(rows);
  return { leads: leads.length, contacts: contacts.length, companies: companies.length, notes: notes.length, tasks: tasks.length, done: leads.length < 100 };
}

// Закреплённые примечания есть только в ленте сделки (events_timeline): там у записи pinned=true.
// Лента с limit=1 всё равно отдаёт все закреплённые, поэтому запрос лёгкий.
async function timelinePins(amoId) {
  for (let t = 0; t < 4; t++) {
    const r = await fetch('https://' + DOMAIN + '/ajax/v3/leads/' + amoId + '/events_timeline?limit=1', { headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'XMLHttpRequest' } });
    if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1500 * (t + 1))); continue; }
    if (r.status === 404 || r.status === 204) return [];
    if (!r.ok) throw new Error('amoCRM ответил ' + r.status + ' на сделку ' + amoId);
    const j = await r.json().catch(() => null);
    return ((j && j._embedded && j._embedded.items) || []).filter(x => x && x.pinned);
  }
  throw new Error('amoCRM просит подождать: слишком много запросов.');
}
// Файл с диска amoCRM → закрытое хранилище files (ссылку на него выдаёт /api/file только тем, кто видит сделку).
let driveUrl = null;
async function ensureFilesBucket() {
  await sb('/storage/v1/bucket', { method: 'POST', body: JSON.stringify({ id: 'files', name: 'files', public: false, file_size_limit: 52428800 }) }).catch(() => {});
}
async function pinFile(amoId, noteId) {
  const n = await amo('leads/notes/' + noteId).catch(() => null), p = (n && n.params) || {};
  if (!p.file_uuid) return null;
  if (driveUrl === null) { const acc = await amo('account?with=drive_url').catch(() => null); driveUrl = (acc && acc.drive_url) || ''; }
  if (!driveUrl) return null;
  const H = { headers: { Authorization: 'Bearer ' + TOKEN } };
  let mr = await fetch(driveUrl + '/v1.0/files/' + p.file_uuid, H), meta = mr.ok ? await mr.json() : null;
  if (!meta) { const lr = await fetch(driveUrl + '/v1.0/files?filter[uuid][]=' + encodeURIComponent(p.file_uuid), H); const lj = lr.ok ? await lr.json().catch(() => null) : null; meta = lj && lj._embedded && lj._embedded.files && lj._embedded.files[0] || null; }
  const href = meta && meta._links && meta._links.download && meta._links.download.href;
  const fr = href && await fetch(href, H);
  if (!fr || !fr.ok) return null;
  const buf = Buffer.from(await fr.arrayBuffer()), name = p.original_name || p.file_name || (meta && meta.name) || 'Файл', type = fr.headers.get('content-type') || 'application/octet-stream';
  const path = 'pins/' + amoId + '/' + noteId + '-' + String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
  const up = await fetch(URL_ + '/storage/v1/object/files/' + path, { method: 'POST', headers: { apikey: SRV, Authorization: 'Bearer ' + SRV, 'Content-Type': type, 'x-upsert': 'true' }, body: buf });
  return up.ok ? { path, name, type, size: buf.length } : null;
}
async function savePins(id, pins) {
  const amoId = id.slice(1), list = [];
  for (const x of pins) {
    const d = x.data || {}, at = iso(x.date_create), item = { note: x.note_id, by: x.author_name || '', at, text: String(d.text || '').slice(0, 8000) };
    if (x.note_type === 5 || d.is_drive_attachment) { item.text = ''; item.file = await pinFile(amoId, x.note_id) || { name: String(d.text || 'Файл'), missing: true }; }
    else if (x.note_type === 10 || x.note_type === 11) { const pp = d.params || {}; item.text = 'Звонок' + (pp.PHONE ? ' ' + pp.PHONE : '') + (d.text ? ': ' + d.text : ''); }
    list.push(item);
  }
  list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const cur = await getDoc('deals', id); if (!cur) return 0;
  await putDoc('deals', id, Object.assign({}, cur, { pinned: list }));
  return list.length;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const user = await caller(req);
  if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
  const me = await getDoc('members', user.id);
  if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
  if (!TOKEN) return res.status(400).json({ error: 'Нет доступа к amoCRM: добавьте AMO_TOKEN в настройках Vercel.' });
  const a = String((req.query && req.query.a) || '');
  try {
    if (a === 'scan') {
      const acc = await amo('account');
      const pipes = await amo('leads/pipelines');
      const users = await amo('users?limit=250');
      const fields = {};
      for (const e of ['leads', 'contacts', 'companies']) {
        const f = await amo(e + '/custom_fields?limit=250');
        fields[e] = ((f && f._embedded && f._embedded.custom_fields) || []).map(x => ({ id: x.id, name: x.name, type: x.type, code: x.code || '', enums: (x.enums || []).map(v => v.value).slice(0, 30) }));
      }
      const scan = {
        at: new Date().toISOString(), domain: DOMAIN, account: acc && acc.name,
        pipelines: ((pipes && pipes._embedded && pipes._embedded.pipelines) || []).map(p => ({ id: p.id, name: p.name, main: !!p.is_main,
          statuses: ((p._embedded && p._embedded.statuses) || []).map(s => ({ id: s.id, name: s.name, color: s.color, type: s.type })) })),
        users: ((users && users._embedded && users._embedded.users) || []).map(u => ({ id: u.id, name: u.name, email: u.email, active: !(u.rights && u.rights.is_active === false) })),
        fields, counts: ((await getDoc('config', 'amo_scan')) || {}).counts || {}
      };
      await putDoc('config', 'amo_scan', scan);
      return res.json(Object.assign({ ok: true }, scan));
    }
    if (a === 'templates') {
      // Шаблоны чатов amoCRM → шаблоны «Брокс». Файл скачиваем с диска amoCRM и кладём в хранилище templates.
      const all = []; for (let p = 1; p < 20; p++) { const j = await amo('chats/templates?limit=50&page=' + p); const l = (j && j._embedded && j._embedded.chat_templates) || []; all.push(...l); if (l.length < 50) break; }
      const acc = await amo('account?with=drive_url').catch(() => null), drive = acc && acc.drive_url;
      const ph = t => String(t || '').replace(/\{\{\s*contact\.(first_)?name\s*\}\}/g, '{имя}').replace(/\{\{\s*lead\.price\s*\}\}/g, '{сумма}').replace(/\{\{\s*profile\.name\s*\}\}/g, '{менеджер}').replace(/\{\{\s*contact\.responsible\.name\s*\}\}/g, '{ответственный}');
      let noFile = 0; const list = [], fileErr = [];
      for (const t of all) {
        const att = t.attachment || null; let file = null;
        if (att && !(att.id && drive)) fileErr.push({ t: t.id, step: 'attachment', drive: !!drive, att: Object.keys(att) });
        if (att && att.id && drive) {
          try {
            // Файл шаблона лежит на диске amoCRM: ищем его по uuid, при неудаче — списком файлов с фильтром.
            const H = { headers: { Authorization: 'Bearer ' + TOKEN } };
            let mr = await fetch(drive + '/v1.0/files/' + att.id, H), meta = mr.ok ? await mr.json() : null;
            if (!meta) { const lr = await fetch(drive + '/v1.0/files?filter[uuid][]=' + encodeURIComponent(att.id), H); const lj = lr.ok ? await lr.json().catch(() => null) : null;
              meta = lj && lj._embedded && lj._embedded.files && lj._embedded.files[0] || null;
              if (!meta) fileErr.push({ t: t.id, step: 'meta', status: mr.status, list: lr.status, name: att.name, type: att.type, ext: att.is_external, idLen: String(att.id).length }); }
            const href = meta && meta._links && meta._links.download && meta._links.download.href;
            const fr = href && await fetch(href, { headers: { Authorization: 'Bearer ' + TOKEN } });
            if (meta && !(fr && fr.ok)) fileErr.push({ t: t.id, step: 'download', status: fr ? fr.status : 0, links: Object.keys(meta._links || {}) });
            if (fr && fr.ok) {
              const buf = Buffer.from(await fr.arrayBuffer()), name = att.file_name || att.name || (meta && meta.name) || 'Файл', type = fr.headers.get('content-type') || 'application/octet-stream';
              const path = 'amo-' + t.id + '-' + String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
              const up = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1/object/templates/' + path, { method: 'POST',
                headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': type, 'x-upsert': 'true' }, body: buf });
              if (!up.ok) fileErr.push({ t: t.id, step: 'upload', status: up.status });
              if (up.ok) file = { url: process.env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1/object/public/templates/' + path, name, type, size: buf.length, path };
            }
          } catch (e) { console.warn('amo tpl file', t.id, e); }
          if (!file) noFile++;
        }
        const buttons = (t.buttons || []).map(b => b.text).filter(Boolean);
        list.push({ id: 'amo' + t.id, name: String(t.name || 'Шаблон').slice(0, 60), text: ph(t.content) + (buttons.length ? '\n\n' + buttons.join(' · ') : ''), file, amoId: t.id });
      }
      return res.json({ ok: true, list, noFile, fileErr, drive: !!drive });
    }
    if (a === 'pins') {
      // Пачка сделок из amoCRM (id вида a123) по порядку id; позиция и итоги хранятся в config.amo_pins.
      const after = String(req.query.after || ''), started = Date.now();
      if (!after) await ensureFilesBucket();
      const q = await sb('/rest/v1/docs?col=eq.deals&id=like.a*&select=id&order=id.asc&limit=400' + (after ? '&id=gt.' + encodeURIComponent(after) : ''));
      const ids = (Array.isArray(q.body) ? q.body : []).map(r => r.id).filter(id => /^a\d+$/.test(id));
      let last = after, scanned = 0, found = 0, notes = 0;
      for (let i = 0; i < ids.length; i += 5) {
        if (Date.now() - started > 40000) break;
        const part = ids.slice(i, i + 5);
        const got = await Promise.all(part.map(id => timelinePins(id.slice(1)).then(p => [id, p])));
        for (const [id, p] of got) if (p.length) { found++; notes += await savePins(id, p); }
        scanned += part.length; last = part[part.length - 1];
      }
      return res.json({ ok: true, after: last, scanned, found, notes, done: ids.length < 400 && scanned === ids.length });
    }
    if (a === 'pin-file-test') {
      const steps = {}; const noteId = Number(req.query.note);
      const n = await amo('leads/notes/' + noteId).catch(e => ({ err: e.message })); steps.note = n && n.err ? n.err : { type: n && n.note_type, params: Object.keys((n && n.params) || {}) };
      const p = (n && n.params) || {};
      const acc = await amo('account?with=drive_url').catch(() => null); const drive = acc && acc.drive_url; steps.drive = !!drive;
      if (p.file_uuid && drive) { const H = { headers: { Authorization: 'Bearer ' + TOKEN } };
        const m1 = await fetch(drive + '/v1.0/files/' + p.file_uuid, H); steps.meta1 = m1.status;
        const m2 = await fetch(drive + '/v1.0/files?filter[uuid][]=' + encodeURIComponent(p.file_uuid), H); const j2 = m2.ok ? await m2.json().catch(() => null) : null; steps.meta2 = m2.status + ' files=' + (j2 && j2._embedded && j2._embedded.files ? j2._embedded.files.length : 0);
        const meta = j2 && j2._embedded && j2._embedded.files && j2._embedded.files[0]; steps.links = meta ? Object.keys(meta._links || {}) : null; const fl = (j2 && j2._embedded && j2._embedded.files) || []; steps.keys = fl[0] ? Object.keys(fl[0]) : []; steps.match = fl.filter(x => JSON.stringify(x).includes(p.file_uuid)).length; steps.matchVer = fl.filter(x => JSON.stringify(x).includes(p.version_uuid)).length; steps.next = !!(j2 && j2._links && j2._links.next); steps.pageLinks = Object.keys((j2 && j2._links) || {});
        const href = meta && meta._links && meta._links.download && meta._links.download.href; if (href) { const fr = await fetch(href, H); steps.dl = fr.status + ' ' + fr.headers.get('content-type'); }
        for (const u of ['/v1.0/files/' + p.file_uuid + '?with=versions', '/v1.0/files?filter[uuids][]=' + p.file_uuid, '/v1.0/files?uuid=' + p.file_uuid, '/v1.0/files/' + p.file_uuid + '/versions/' + p.version_uuid + '/download']) { const rr = await fetch(drive + u, H); steps[u.slice(0, 40)] = rr.status; }
        const v = p.version_uuid; if (v) { const m3 = await fetch(drive + '/v1.0/files/' + p.file_uuid + '/versions/' + v, H); steps.ver = m3.status; } }
      return res.json(steps);
    }
    if (a === 'pin-test') {
      // Проверка: отдаёт ли лента сделки (там есть признак «закреплено») доступ по токену интеграции.
      const r = await fetch('https://' + DOMAIN + '/ajax/v3/leads/' + Number(req.query.id) + '/events_timeline?limit=1', { headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'XMLHttpRequest' } });
      const t = await r.text(); let items = []; try { items = (JSON.parse(t)._embedded || {}).items || []; } catch (e) {}
      return res.json({ status: r.status, len: t.length, items: items.length, pins: items.filter(x => x.pinned).map(x => ({ note: x.note_id, type: x.note_type, text: String((x.data || {}).text || '').slice(0, 40) })) });
    }
    if (a === 'notes-probe') {
      // Разведка: какие поля amoCRM отдаёт у примечаний сделок (ищем признак закрепления).
      const keys = {}, params = {}, types = {}, pinned = [];
      const walk = (o, p) => { if (o && typeof o === 'object') Object.keys(o).forEach(k => { if (/pin/i.test(k)) pinned.push(p + k + '=' + JSON.stringify(o[k]).slice(0, 40)); if (typeof o[k] === 'object') walk(o[k], p + k + '.'); }); };
      for (let p = 1; p <= Number(req.query.pages || 5); p++) {
        const j = await amo('leads/notes?limit=250&order[updated_at]=desc&page=' + p); const l = (j && j._embedded && j._embedded.notes) || [];
        l.forEach(n => { Object.keys(n).forEach(k => keys[k] = (keys[k] || 0) + 1); Object.keys(n.params || {}).forEach(k => params[k] = (params[k] || 0) + 1); types[n.note_type] = (types[n.note_type] || 0) + 1; walk(n, ''); });
        if (l.length < 250) break;
      }
      return res.json({ keys, params, types, pinned: pinned.slice(0, 30), pinnedCount: pinned.length });
    }
    if (a === 'users') {
      // Сотрудники amoCRM с группами и предложение, с кем из «Брокс» их связать (по прежней связи или почте).
      const u = await amo('users?limit=250&with=group');
      const acc = await amo('account?with=users_groups');
      const groups = {}; ((acc && acc._embedded && acc._embedded.users_groups) || []).forEach(g => { groups[g.id] = g.name; });
      const list = ((u && u._embedded && u._embedded.users) || []).map(x => ({ id: String(x.id), name: x.name, email: String(x.email || '').toLowerCase(),
        active: !(x.rights && x.rights.is_active === false), admin: !!(x.rights && x.rights.is_admin), group: groups[x.rights && x.rights.group_id] || '' }));
      const mr = await sb('/rest/v1/docs?col=eq.members&select=id,data');
      const members = (Array.isArray(mr.body) ? mr.body : []).map(r => ({ id: r.id, name: r.data.name, email: String(r.data.email || '').toLowerCase(), amoId: r.data.amoId ? String(r.data.amoId) : '' }));
      const suggest = {};
      list.forEach(x => { const m = members.find(m => m.amoId === x.id) || members.find(m => m.email && m.email === x.email); if (m) suggest[x.id] = m.id; });
      return res.json({ ok: true, users: list, members, suggest });
    }

    if (a === 'make-users') {
      // Создаёт сотрудников «Брокс» как в amoCRM: то же имя, почта и отдел; без пароля — пароль задаёт администратор.
      // Отключённые в amoCRM получают закрытый доступ. Существующих сотрудников только связывает с amoCRM.
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const link = b.link || {}, ids = Object.keys(link).slice(0, 60);
      const u = await amo('users?limit=250&with=group');
      const acc = await amo('account?with=users_groups');
      const groups = {}; ((acc && acc._embedded && acc._embedded.users_groups) || []).forEach(g => { groups[g.id] = g.name; });
      const byId = {}; ((u && u._embedded && u._embedded.users) || []).forEach(x => { byId[String(x.id)] = x; });
      const dr = await sb('/rest/v1/docs?col=eq.depts&select=id,data');
      const depts = Array.isArray(dr.body) ? dr.body : [];
      const deptFor = async name => {
        if (!name) return '';
        const d = depts.find(x => String(x.data.name || '').toLowerCase() === name.toLowerCase());
        if (d) return d.id;
        const id = 'd_amo_' + depts.length; const data = { name: name.slice(0, 50), order: depts.length };
        await putDoc('depts', id, data); depts.push({ id, data }); return id;
      };
      const prevSt = (await getDoc('config', 'amo_users')) || {};
      const map = prevSt.map || {}, skip = new Set(prevSt.skip || []);
      const out = [];
      for (const amoId of ids) {
        if (skip.has(amoId) && String(link[amoId] || '') === 'new') { out.push({ amoId, skipped: true }); continue; }
        const x = byId[amoId]; if (!x) { out.push({ amoId, error: 'нет в amoCRM' }); continue; }
        const active = !(x.rights && x.rights.is_active === false);
        const dept = await deptFor(groups[x.rights && x.rights.group_id] || '');
        const target = String(link[amoId] || '');
        if (target && target !== 'new') {
          const m = await getDoc('members', target);
          if (!m) { out.push({ amoId, error: 'сотрудник «Брокс» не найден' }); continue; }
          await putDoc('members', target, Object.assign({}, m, { amoId, dept: m.dept || dept }));
          map[amoId] = target; out.push({ amoId, id: target, linked: true }); continue;
        }
        if (map[amoId] && await getDoc('members', map[amoId])) { out.push({ amoId, id: map[amoId], exists: true }); continue; }
        const email = String(x.email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { out.push({ amoId, error: 'нет почты в amoCRM' }); continue; }
        const r = await sb('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email, email_confirm: true, user_metadata: { name: x.name } }) });
        let id = r.ok && r.body && r.body.id;
        if (!id && /already|exists/i.test(JSON.stringify(r.body || ''))) {
          // Аккаунт с этой почтой уже есть (например, прошлый запуск оборвался до карточки): берём его, если карточки сотрудника нет.
          const all = await sb('/auth/v1/admin/users?page=1&per_page=1000');
          const found = ((all.body && all.body.users) || []).find(x => String(x.email || '').toLowerCase() === email);
          if (found && !(await getDoc('members', found.id))) id = found.id;
          else { out.push({ amoId, error: 'почта уже занята другим сотрудником «Брокс»' }); continue; }
        }
        if (!id) { out.push({ amoId, error: 'Supabase не создал аккаунт' }); continue; }
        if (!active) await sb('/auth/v1/admin/users/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ ban_duration: FOREVER }) });
        await putDoc('members', id, { name: String(x.name || '').slice(0, 80), email, dept, access: 'r_manager', role: 'Менеджер', amoId, noPass: true, blocked: !active, createdAt: new Date().toISOString() });
        map[amoId] = id; out.push({ amoId, id, created: true });
      }
      await putDoc('config', 'amo_users', { map, skip: [...skip], at: new Date().toISOString() });
      return res.json({ ok: true, result: out });
    }

    if (a === 'drop-inactive') {
      // Убирает из «Брокс» сотрудников, отключённых в amoCRM: аккаунт и карточку. В amoCRM они остаются.
      // Их amo-id запоминаем как «не переносить», чтобы повторное создание их не вернуло.
      const st = (await getDoc('config', 'amo_users')) || {}; const map = st.map || {}, skip = new Set(st.skip || []);
      const mr = await sb('/rest/v1/docs?col=eq.members&select=id,data');
      const out = [];
      for (const r of (Array.isArray(mr.body) ? mr.body : [])) {
        const m = r.data || {};
        if (!m.amoId || !m.blocked || r.id === user.id) continue;
        await sb('/auth/v1/admin/users/' + encodeURIComponent(r.id), { method: 'DELETE' });
        await sb('/rest/v1/docs?col=eq.members&id=eq.' + encodeURIComponent(r.id), { method: 'DELETE' });
        delete map[m.amoId]; skip.add(String(m.amoId)); out.push(m.name);
      }
      await putDoc('config', 'amo_users', { map, skip: [...skip], at: new Date().toISOString() });
      return res.json({ ok: true, removed: out });
    }

    if (a === 'struct') {
      const st = await importStructure();
      return res.json({ ok: true, pipes: Object.keys(st.pipeMap).length, stages: Object.keys(st.stageMap).length, fields: Object.keys(st.fieldMap).length });
    }

    if (a === 'plain') {
      const kind = req.query.kind === 'companies' ? 'companies' : 'contacts';
      const page = Math.max(1, Number(req.query.page) || 1);
      const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
      const u = list(await amo('users?limit=250'), 'users'); const names = {}; u.forEach(x => { names[String(x.id)] = x.name; });
      const r = await importPlain(kind, page, { map: um, names });
      const prog = (await getDoc('config', 'amo_import')) || {};
      await putDoc('config', 'amo_import', Object.assign(prog, { [kind + 'Page']: page, at: new Date().toISOString(), last: Object.assign({ leads: 0 }, r) }));
      return res.json(Object.assign({ ok: true, page }, r));
    }

    if (a === 'import') {
      // Пробный перенос — 100 последних по изменению сделок; полный идёт страницами (page) по 100.
      const st = (await getDoc('config', 'amo_struct')) || await importStructure();
      const df = ((await getDoc('config', 'dealfields')) || {}).list || [];
      st.lostField = (df.find(x => norm(x.name) === 'причина отказа') || {}).id || '';
      const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
      const u = list(await amo('users?limit=250'), 'users'); const names = {}; u.forEach(x => { names[String(x.id)] = x.name; });
      const page = Math.max(1, Number(req.query.page) || 1);
      const order = req.query.mode === 'all' ? 'order[id]=asc' : 'order[updated_at]=desc';
      const r = await importLeads('limit=100&page=' + page + '&' + order, st, { map: um, names });
      const prog = (await getDoc('config', 'amo_import')) || {};
      await putDoc('config', 'amo_import', Object.assign(prog, { [req.query.mode === 'all' ? 'page' : 'trialPage']: page, at: new Date().toISOString(), last: r }));
      return res.json(Object.assign({ ok: true, page }, r));
    }

    if (a === 'count') {
      // Подсчёт одного вида записей: укладывается в лимит времени функции, итог дописывается в разведку.
      const e = String(req.query.e || '');
      if (!['leads', 'contacts', 'companies', 'tasks', 'leads/notes', 'contacts/notes', 'companies/notes', 'events'].includes(e)) return res.status(400).json({ error: 'Неизвестный вид записей.' });
      const n = await count(e);
      const scan = (await getDoc('config', 'amo_scan')) || {};
      scan.counts = Object.assign({}, scan.counts, { [e]: n });
      await putDoc('config', 'amo_scan', scan);
      return res.json({ ok: true, e, n });
    }
    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    console.error('amo', a, e);
    return res.status(502).json({ error: e.message || 'amoCRM не отвечает.' });
  }
};
