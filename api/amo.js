// Перенос данных из amoCRM (REST API v4) в «Брокс». Только чтение amoCRM; запускает администратор.
// scan — разведка: воронки, пользователи, поля и количество записей, ничего не переносит.
const { caller, getDoc, putDoc, isAdmin, configured, sb, URL_, ANON, SRV, body } = require('./_sb');
const { lastDealFor, phoneDeals } = require('./_chat');
const { distLead, kzDay } = require('./_dist');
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
// Типы задач аккаунта amoCRM (Связаться, Встреча, Презентация, Каспи…)
let TTcache = null;
async function taskTypes() {
  if (TTcache) return TTcache;
  const acc = await amo('account?with=task_types').catch(() => null);
  TTcache = {}; ((acc && acc._embedded && acc._embedded.task_types) || []).forEach(t => { TTcache[t.id] = t.name; });
  return TTcache;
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
    if (ex) { ex.amoId = f.id; if (HAS(type) && options.length) ex.options = Array.from(new Set([...(ex.options || []), ...options.map(alias)])); fieldMap[f.id] = ex.id; return; }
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

// Одинаковые по смыслу варианты из amoCRM записываем одним (в amoCRM «Выбрал других», у нас «Выбрали других»)
const VAL_ALIAS = { 'выбрал других': 'Выбрали других' };
const alias = v => typeof v === 'string' && VAL_ALIAS[norm(v)] ? VAL_ALIAS[norm(v)] : v;
function cfValues(entity, fieldMap) {
  const f = {}, extra = {};
  (entity.custom_fields_values || []).forEach(v => {
    const vals = (v.values || []).map(x => x.value);
    if (!vals.length) return;
    const id = fieldMap && fieldMap[v.field_id];
    let val = v.field_type === 'multiselect' ? vals.map(String) : vals[0];
    if (/date|birthday/.test(v.field_type || '')) val = typeof val === 'number' ? iso(val).slice(0, 10) : String(val).slice(0, 10);
    if (v.field_type === 'checkbox') val = !!val;
    val = Array.isArray(val) ? val.map(alias) : alias(val);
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
    phone, phoneNorm: normPhone(phone), phones: morePhones(c, phone), email: firstCode(c, 'EMAIL'), company: co ? 'aco' + co.id : '', owner: own(c.responsible_user_id), amoOwner: uname(c.responsible_user_id),
    extra, createdAt: iso(c.created_at), amoId: c.id } };
}
// Остальные телефоны контакта amoCRM (кроме основного phone), без повторов
function morePhones(c, main) {
  const f = (c.custom_fields_values || []).find(y => y.field_code === 'PHONE'), seen = new Set([normPhone(main)].filter(Boolean)), out = [];
  (f ? f.values : []).forEach(v => { const t = String(v.value || '').trim(), n = normPhone(t); if (n && !seen.has(n)) { seen.add(n); out.push(t); } });
  return out;
}
// Справочник дополнительных номеров: col='phone', id — номер (77…), data.contacts — карточки с этим номером.
// По нему вебхуки (findContact) находят клиента, который пишет или звонит со второго номера.
async function phoneIndex(rows) {
  const want = {};
  rows.filter(r => r && r.col === 'contacts' && Array.isArray(r.data.phones)).forEach(r => r.data.phones.map(normPhone).filter(Boolean).forEach(p => { (want[p] = want[p] || new Set()).add(r.id); }));
  const keys = Object.keys(want); if (!keys.length) return 0;
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const part = keys.slice(i, i + 100);
    const r = await sb('/rest/v1/docs?col=eq.phone&select=id,data&id=in.(' + part.join(',') + ')');
    if (!r.ok) throw new Error('База: ' + r.status);
    const have = {}; (Array.isArray(r.body) ? r.body : []).forEach(x => { have[x.id] = (x.data && x.data.contacts) || []; });
    part.forEach(p => { const ids = [...new Set((have[p] || []).concat([...want[p]]))]; if (!have[p] || ids.length !== have[p].length) out.push({ col: 'phone', id: p, data: { contacts: ids.slice(0, 20) } }); });
  }
  if (out.length) await bulk(out);
  return out.length;
}
// ---------- События amoCRM в ленту сделок ----------
// Смена этапа и воронки, ответственного, бюджета, названия, полей, теги, создание и удаление сделки.
// Примечания, звонки, переписка и задачи переносились раньше; события — отдельно, их не было. Только чтение amoCRM.
// Запись в ленте: { sys, amo: true, ev: <id события amoCRM>, by: <сотрудник «Брокс»>, amoBy: <имя в amoCRM>, at, text } — по ev повтор не пишется.
let evCtx = null;
async function evContext() {
  if (evCtx && Date.now() - evCtx.at < 600000) return evCtx;
  const status = {}, pipe = {};
  list(await amo('leads/pipelines'), 'pipelines').forEach(p => { pipe[p.id] = String(p.name).trim(); ((p._embedded && p._embedded.statuses) || []).forEach(x => { status[p.id + ':' + x.id] = String(x.name).trim(); if (!status[x.id]) status[x.id] = String(x.name).trim(); }); });
  status[142] = status[142] || 'Успешно реализовано'; status[143] = status[143] || 'Закрыто и не реализовано';
  const um = ((await getDoc('config', 'amo_users')) || {}).map || {}, names = {};
  list(await amo('users?limit=250'), 'users').forEach(u => { names[String(u.id)] = u.name; });
  const fields = {};
  list(await amo('leads/custom_fields?limit=250'), 'custom_fields').forEach(x => { fields[x.id] = { name: String(x.name).trim(), enums: Object.fromEntries((x.enums || []).map(e => [e.id, e.value])) }; });
  evCtx = { at: Date.now(), status, pipe, um, names, fields };
  return evCtx;
}
const EV_BASE = ['lead_added', 'lead_status_changed', 'entity_responsible_changed', 'sale_field_changed', 'name_field_changed', 'entity_tag_added', 'entity_tag_deleted', 'lead_deleted', 'lead_restored'];
const evTypes = ctx => EV_BASE.concat(Object.keys(ctx.fields).map(id => 'custom_field_' + id + '_value_changed'));
// Фильтр видов (filter[type]) amoCRM обрабатывает ненадёжно: часть видов молча пропадает (смены этапа не приходили).
// Поэтому события берём без фильтра видов, а нужные отбираем сами (evText пропускает остальные: переписку, примечания, звонки).
const evChunks = () => [''];
function evText(e, ctx) {
  const A = e.value_after || [], B = e.value_before || [], v = (arr, k) => (arr[0] && arr[0][k]) || {};
  const st = x => { if (!x || !x.id) return '—'; return ctx.status[x.pipeline_id + ':' + x.id] || ctx.status[x.id] || ('этап ' + x.id); };
  const who = id => ctx.names[String(id)] || (id ? 'сотрудник ' + id : 'никто');
  const cfv = arr => arr.map(x => x.custom_field_value || {}).map(c => { const fd = ctx.fields[c.field_id] || {}; return c.enum_id && fd.enums && fd.enums[c.enum_id] != null ? fd.enums[c.enum_id] : (c.text != null ? c.text : (c.value != null ? c.value : '')); }).filter(x => String(x) !== '').join(', ');
  switch (e.type) {
    case 'lead_added': return 'Сделка создана в amoCRM';
    case 'lead_deleted': return 'Сделка удалена в amoCRM';
    case 'lead_restored': return 'Сделка восстановлена в amoCRM';
    case 'lead_status_changed': { const a = v(A, 'lead_status'), b = v(B, 'lead_status');
      const other = a.pipeline_id && b.pipeline_id && a.pipeline_id !== b.pipeline_id;
      return 'Этап: ' + st(b) + (other ? ' («' + (ctx.pipe[b.pipeline_id] || b.pipeline_id) + '»)' : '') + ' → ' + st(a) + (other ? ' («' + (ctx.pipe[a.pipeline_id] || a.pipeline_id) + '»)' : ''); }
    case 'entity_responsible_changed': return 'Ответственный: ' + who(v(B, 'responsible_user').id) + ' → ' + who(v(A, 'responsible_user').id);
    case 'sale_field_changed': { const a = v(A, 'sale_field_value').sale, b = v(B, 'sale_field_value').sale; return '«Бюджет»: ' + (b != null && b !== '' ? b + ' → ' : '') + (a != null && a !== '' ? a : 'очищено'); }
    case 'name_field_changed': { const a = v(A, 'name_field_value').name, b = v(B, 'name_field_value').name; return '«Название»: ' + (b ? b + ' → ' : '') + (a || 'очищено'); }
    case 'entity_tag_added': return 'Добавлен тег: ' + A.map(x => (x.tag || {}).name).filter(Boolean).join(', ');
    case 'entity_tag_deleted': return 'Убран тег: ' + B.concat(A).map(x => (x.tag || {}).name).filter(Boolean).join(', ');
  }
  const m = /^custom_field_(\d+)_value_changed$/.exec(e.type || '');
  if (m) { const name = (ctx.fields[m[1]] || {}).name || ('поле ' + m[1]), a = cfv(A), b = cfv(B); if (!a && !b) return ''; return '«' + name + '»: ' + (a ? (b ? b + ' → ' : '') + a : 'очищено' + (b ? ' (было: ' + b + ')' : '')); }
  return '';
}
const evNote = (e, ctx) => { const text = evText(e, ctx); if (!text) return null; const by = ctx.um[String(e.created_by)] || '';
  return Object.assign({ sys: true, amo: true, ev: String(e.id), by, at: iso(e.created_at), text }, !by && e.created_by ? { amoBy: ctx.names[String(e.created_by)] || '' } : {}); };
// Дописать события в сделки «a<id amoCRM>», которые есть в «Брокс»; повторы (тот же ev) не пишутся
async function evSave(events, ctx) {
  const by = {}; events.forEach(e => { if (e.entity_type === 'lead' && e.entity_id) (by['a' + e.entity_id] = by['a' + e.entity_id] || []).push(e); });
  const ids = Object.keys(by), out = { deals: 0, added: 0, absent: 0 };
  for (let i = 0; i < ids.length; i += 60) {
    const part = ids.slice(i, i + 60);
    const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=in.(' + part.join(',') + ')');
    if (!r.ok) throw new Error('База: ' + r.status);
    const rows = [];
    (Array.isArray(r.body) ? r.body : []).forEach(x => {
      const notes = Array.isArray(x.data.notes) ? x.data.notes : [], have = new Set(notes.filter(n => n && n.ev).map(n => n.ev));
      const add = by[x.id].map(e => have.has(String(e.id)) ? null : evNote(e, ctx)).filter(Boolean);
      if (!add.length) return;
      // по времени, как в amoCRM; при равном времени — старые записи впереди
      const all = notes.concat(add).map((n, k) => [n, k]).sort((p, q) => String(p[0].at || '').localeCompare(String(q[0].at || '')) || p[1] - q[1]).map(p => p[0]);
      rows.push({ col: 'deals', id: x.id, data: Object.assign({}, x.data, { notes: all }) }); out.deals++; out.added += add.length;
    });
    out.absent += part.length - (Array.isArray(r.body) ? r.body.length : 0);
    if (rows.length) await bulk(rows);
  }
  return out;
}
// Все события одной сделки — для проверки на одной сделке
async function evDeal(amoId) {
  const ctx = await evContext(), all = [];
  for (const types of evChunks(ctx)) for (let page = 1; page <= 20; page++) {
    const j = await amo('events?limit=100&page=' + page + '&filter[entity][]=lead&filter[entity_id][]=' + amoId + (types ? '&' + types : ''));
    const items = list(j, 'events'); all.push(...items); if (items.length < 100) break;
  }
  return Object.assign({ events: all.length, types: all.reduce((m, e) => (m[e.type] = (m[e.type] || 0) + 1, m), {}) }, await evSave(all, ctx));
}
// Перенос по всему аккаунту: окна по 7 дней от 2018 года до момента запуска, внутри окна — страницы по 100 событий.
// Положение — в config/amo_events, каждый вызов продолжает с него (не дольше ~40 с).
async function evRun(fresh) {
  let s0 = (!fresh && await getDoc('config', 'amo_events')) || null;
  if (!s0 || s0.done && fresh) s0 = { from: Math.floor(Date.UTC(2018, 0, 1) / 1000), to: Math.floor(Date.now() / 1000), win: 2 * 86400, page: 1, chunk: 0, events: 0, added: 0, deals: 0, absent: 0, done: false, startedAt: new Date().toISOString() };
  const s = Object.assign({ chunk: 0 }, s0); if (s.done) return s;
  const ctx = await evContext(), chunks = evChunks(ctx), t0 = Date.now();
  while (!s.done && Date.now() - t0 < 38000) {
    const end = Math.min(s.from + s.win, s.to);
    const j = await amo('events?limit=100&page=' + s.page + '&filter[entity][]=lead&filter[created_at][from]=' + s.from + '&filter[created_at][to]=' + (end - 1) + (chunks[s.chunk] ? '&' + chunks[s.chunk] : ''));
    const items = list(j, 'events');
    if (items.length) { const r = await evSave(items, ctx); s.events += items.length; s.added += r.added; s.deals += r.deals; s.absent += r.absent; }
    if (items.length === 100) s.page++;
    else if (s.chunk + 1 < chunks.length) { s.chunk++; s.page = 1; }
    else { s.from = end; s.page = 1; s.chunk = 0; if (s.from >= s.to) { s.done = true; s.doneAt = new Date().toISOString(); } }
    s.at = new Date().toISOString();
    await putDoc('config', 'amo_events', s);
  }
  return s;
}

// Подгрузка всех телефонов контактов amoCRM в уже перенесённые карточки «ac…»: страница amoCRM по 250 контактов.
// Только чтение amoCRM. Меняются лишь карточки, у которых в amoCRM больше одного номера (поле phones), и справочник номеров.
async function phonesPage(page) {
  const items = list(await amo('contacts?limit=250&page=' + page + '&order[id]=asc'), 'contacts');
  const multi = items.map(c => ({ id: 'ac' + c.id, main: firstCode(c, 'PHONE'), c })).map(x => Object.assign(x, { phones: morePhones(x.c, x.main) })).filter(x => x.phones.length);
  const out = { page, got: items.length, multi: multi.length, updated: 0, same: 0, missing: 0, index: 0, done: items.length < 250 };
  if (!multi.length) return out;
  const r = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&id=in.(' + multi.map(x => x.id).join(',') + ')');
  if (!r.ok) throw new Error('База: ' + r.status);
  const cur = {}; (Array.isArray(r.body) ? r.body : []).forEach(x => { cur[x.id] = x.data; });
  const rows = [], changed = [];
  for (const x of multi) {
    const d = cur[x.id]; if (!d) { out.missing++; continue; }
    // основной номер карточки (мог быть исправлен вручную) в дополнительные не пишем; основной номер amoCRM, если он другой, — пишем
    const own = normPhone(d.phoneNorm || d.phone), uniq = [];
    [x.main].concat(x.phones).forEach(p => { const n = normPhone(p); if (n && n !== own && !uniq.some(q => normPhone(q) === n)) uniq.push(p); });
    const row = { col: 'contacts', id: x.id, data: Object.assign({}, d, { phones: uniq }) }; rows.push(row);
    if (JSON.stringify(uniq.map(normPhone)) === JSON.stringify((d.phones || []).map(normPhone))) out.same++; else { changed.push(row); out.updated++; }
  }
  if (changed.length) await bulk(changed);
  out.index = await phoneIndex(rows);
  return out;
}
// Контакты или компании без сделок: страница по 250 записей в порядке id.
async function importPlain(kind, page, users) {
  const own = id => users.map[String(id)] || '', uname = id => users.names[String(id)] || '';
  const items = list(await amo(kind + '?limit=250&page=' + page + '&order[id]=asc' + (kind === 'contacts' ? '&with=companies' : '')), kind);
  const rows = items.map(c => kind === 'contacts' ? contactRow(c, own, uname) : companyRow(c, own, uname));
  await bulk(rows); if (kind === 'contacts') await phoneIndex(rows);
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
  const TT = Object.assign({ 1: 'Связаться', 2: 'Встреча' }, await taskTypes());
  tasks.forEach(t => rows.push({ col: 'tasks', id: 'at' + t.id, data: { text: (t.text || 'Задача') + (t.result && t.result.text ? ' — ' + t.result.text : ''), type: TT[t.task_type_id] || 'Дело',
    due: iso(t.complete_till), owner: own(t.responsible_user_id), amoOwner: uname(t.responsible_user_id), deal: 'a' + t.entity_id, done: !!t.is_completed,
    createdAt: iso(t.created_at), by: own(t.created_by), amoId: t.id } }));
  // Сделки
  const lostField = st.lostField;
  leads.forEach(l => {
    const { f } = cfValues(l, st.fieldMap);
    const lr = l._embedded.loss_reason && l._embedded.loss_reason[0];
    if (lr && lostField && !f[lostField]) f[lostField] = alias(lr.name);
    const mainC = (l._embedded.contacts || []).find(c => c.is_main) || (l._embedded.contacts || [])[0];
    const co = (l._embedded.companies || [])[0];
    const stage = st.stageMap[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : '');
    rows.push({ col: 'deals', id: 'a' + l.id, data: {
      title: l.name || 'Сделка #' + l.id, budget: Number(l.price) || 0, pipeline: st.pipeMap[l.pipeline_id] || 'main', stage: stage || 's' + l.status_id,
      owner: own(l.responsible_user_id), amoOwner: uname(l.responsible_user_id), contact: mainC ? 'ac' + mainC.id : '', contacts: (l._embedded.contacts || []).filter(c => c !== mainC).map(c => 'ac' + c.id), company: co ? 'aco' + co.id : '',
      tags: ((l._embedded.tags || []).map(t => t.name)), f, notes: (notesBy['a' + l.id] || []),
      createdAt: iso(l.created_at), updatedAt: iso(l.updated_at), closedAt: l.closed_at ? iso(l.closed_at) : undefined, amoId: l.id } });
  });
  // Звонкам из amoCRM проставляем контакт и ответственного по сделке
  const dealOf = {}; rows.filter(r => r.col === 'deals').forEach(r => { dealOf[r.id] = r.data; });
  rows.forEach(r => { if (r.col === 'chat' && dealOf[r.data.deal]) { r.data.contact = dealOf[r.data.deal].contact; r.data.owner = dealOf[r.data.deal].owner; r.data.name = ''; } });
  await bulk(rows); await phoneIndex(rows);
  return { leads: leads.length, contacts: contacts.length, companies: companies.length, notes: notes.length, tasks: tasks.length, done: leads.length < 100 };
}

// Закреплённые примечания есть только в ленте сделки (events_timeline): там у записи pinned=true.
// Лента с limit=1 всё равно отдаёт все закреплённые, поэтому запрос лёгкий.
async function timelinePins(amoId) {
  for (let t = 0; t < 4; t++) {
    let r; try { r = await fetch('https://' + DOMAIN + '/ajax/v3/leads/' + amoId + '/events_timeline?limit=1', { headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout(15000) }); }
    catch (e) { await new Promise(ok => setTimeout(ok, 1500 * (t + 1))); continue; } // обрыв связи — повторяем
    if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1500 * (t + 1))); continue; }
    if (r.status === 404 || r.status === 204) return [];
    if (!r.ok) throw new Error('amoCRM ответил ' + r.status + ' на сделку ' + amoId);
    const j = await r.json().catch(() => null);
    return ((j && j._embedded && j._embedded.items) || []).filter(x => x && x.pinned);
  }
  throw new Error('amoCRM просит подождать: слишком много запросов.');
}
// Файл с диска amoCRM → закрытое хранилище files (ссылку на него выдаёт /api/file только тем, кто видит сделку).
async function ensureFilesBucket() {
  await sb('/storage/v1/bucket', { method: 'POST', body: JSON.stringify({ id: 'files', name: 'files', public: false, file_size_limit: 52428800 }) }).catch(() => {});
}
// Файлы, загруженные сотрудниками, диск amoCRM по ключу интеграции не отдаёт (только во вход сотрудника).
// Поэтому запоминаем, где файл лежит: его можно докачать из браузера, где открыт amoCRM.
async function pinFile(amoId, noteId) {
  const n = await amo('leads/notes/' + noteId).catch(() => null), p = (n && n.params) || {};
  return { name: p.original_name || p.file_name || 'Файл', missing: true, uuid: p.file_uuid || '', ver: p.version_uuid || '', fname: p.file_name || '' };
}
async function savePins(id, pins) {
  const amoId = id.slice(1), list = [];
  for (const x of pins) {
    const d = x.data || {}, at = iso(x.date_create), item = { note: x.note_id, by: x.author_name || '', at, text: String(d.text || '').slice(0, 8000) };
    if (x.note_type === 5 || d.is_drive_attachment) { item.text = ''; item.file = await pinFile(amoId, x.note_id); }
    else if (x.note_type === 10 || x.note_type === 11) { const pp = d.params || {}; item.text = 'Звонок' + (pp.PHONE ? ' ' + pp.PHONE : '') + (d.text ? ': ' + d.text : ''); }
    list.push(item);
  }
  list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const cur = await getDoc('deals', id); if (!cur) return 0;
  // закреплённые вручную в «Брокс» (pinBy) не трогаем — заменяем только пришедшие из amoCRM
  // и изменённые сотрудниками (editBy), и удалённые ими (pinsDel) — тоже
  const own = (cur.pinned || []).filter(p => p && (p.pinBy || p.editBy)), skip = new Set((cur.pinsDel || []).concat(own.map(p => p.note)).filter(Boolean).map(String));
  await putDoc('deals', id, Object.assign({}, cur, { pinned: own.concat(list.filter(p => !skip.has(String(p.note)))), pinsAt: new Date().toISOString() }));
  return list.length;
}

// Одна пачка: сделки amoCRM от новых к старым, начиная ниже номера after. Возвращает итоги пачки.
// Вся лента сделки: закреплённое всегда в первой странице, сообщения — по страницам (ссылка next).
async function timelineAll(amoId) {
  let url = 'https://' + DOMAIN + '/ajax/v3/leads/' + amoId + '/events_timeline', out = [], chats = {};
  for (let page = 0; page < 8 && url; page++) {
    let r = null;
    for (let t = 0; t < 4 && !r; t++) {
      try { const x = await fetch(url, { headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout(20000) });
        if (x.status === 429) { await new Promise(ok => setTimeout(ok, 1500 * (t + 1))); continue; }
        if (x.status === 404 || x.status === 204) return out;
        if (!x.ok) throw new Error('amoCRM ответил ' + x.status + ' на сделку ' + amoId);
        r = await x.json().catch(() => ({})); }
      catch (e) { if (/amoCRM ответил/.test(e.message)) throw e; await new Promise(ok => setTimeout(ok, 1500 * (t + 1))); }
    }
    if (!r) throw new Error('amoCRM не отдал ленту сделки ' + amoId);
    out = out.concat((r._embedded && r._embedded.items) || []);
    const ch = r._embedded && r._embedded.chats; if (ch && typeof ch === 'object' && !Array.isArray(ch)) Object.assign(chats, ch);
    const next = r._links && r._links.next && r._links.next.href;
    url = next ? (/^https?:/.test(next) ? next : 'https://' + DOMAIN + next) : '';
  }
  out.chats = chats;
  return out;
}
// Сообщения мессенджеров: 89 — от клиента, 90 — клиенту. Канал определяем по источнику (Wazzup, ProfitBot…).
const chanOf = o => /telegram|tg/i.test(o || '') ? 'telegram' : /instagram|insta/i.test(o || '') ? 'instagram' : /max/i.test(o || '') && !/wazzup|whats/i.test(o || '') ? 'max' : 'whatsapp';
// Наш номер по названию канала: «[WA] 77059525587» — номер целиком, «WA/5134» — по последним цифрам среди наших номеров.
let ourNums = null;
async function ourLines() {
  if (ourNums) return ourNums;
  const m = (await getDoc('config', 'messaging')) || {}, wz = ((await getDoc('config', 'messaging_wz')) || {}).channels || [];
  ourNums = [...new Set(String(m.numbers || '').split(/[,;\s]+/).map(normPhone).concat(wz.map(c => normPhone(c.phone))).filter(Boolean))];
  return ourNums;
}
function lineOf(chats, chatId, nums) {
  const c = chats && chats[chatId]; if (!c) return { from: '', line: '' };
  const names = Object.values(c.contacts || {}).map(x => x && x.source_name).filter(Boolean);
  const line = names[0] || ''; const dg = line.replace(/\D/g, '');
  const from = dg.length >= 10 ? normPhone(dg) : dg.length >= 3 ? (nums.find(n => n.endsWith(dg)) || '') : '';
  return { from, line };
}
// live — сообщения добираются за время простоя: пишем их как обычные (без imp), чтобы они были видны в списках и уведомлениях
async function saveChats(id, items, also, live) {
  const deal = await getDoc('deals', id); if (!deal) return 0;
  // Сообщения, что уже пришли в «Брокс» через Wazzup/ProfitBot, не дублируем (тот же текст ±3 минуты) — и в этой сделке, и в её копии (also).
  let have = [];
  for (const k of [id].concat(also || [])) { const ex = await sb('/rest/v1/docs?col=eq.chat&data->>deal=eq.' + encodeURIComponent(k) + '&select=id,data->>at,data->>dir,data->>text&limit=2000'); have = have.concat(Array.isArray(ex.body) ? ex.body : []); }
  const haveIds = new Set(have.map(x => x.id));
  const dup = (dir, text, at) => have.some(h => h.dir === dir && (h.text || '').trim() === (text || '').trim() && Math.abs(new Date(h.at) - new Date(at)) < 180000);
  const rows = []; let last = deal.lastMsgAt || ''; const nums = await ourLines();
  for (const x of items) {
    const d = x.data || {}, m = d.message || {}, dirn = x.type === 89 ? 'in' : 'out', at = iso(x.date_create), cid = 'c_amo_' + String(x.id).replace(/[^A-Za-z0-9_-]/g, '');
    const origin = dirn === 'in' ? (d.author && d.author.origin) : (d.recipient && d.recipient.origin), text = String(m.text || d.text || '').slice(0, 8000);
    if (!haveIds.has(cid) && dup(dirn, text, at)) continue;
    const ln = lineOf(items.chats, d.chat_id, nums);
    const kind = m.type && m.type !== 'text' ? ({ picture: 'image', image: 'image', video: 'video', voice: 'voice', audio: 'voice', file: 'document' }[m.type] || 'document') : 'text';
    rows.push({ col: 'chat', id: cid, data: { deal: id, contact: deal.contact || '', owner: deal.owner || '', channel: chanOf(origin), dir: dirn, text, type: kind,
      media_url: m.media || '', file_name: m.media_file_name || '', from: ln.from, line: ln.line, imp: !live, name: dirn === 'in' ? ((d.author && (d.author.full_name || d.author.name)) || '') : '',
      amoBy: dirn === 'out' ? (x.author_name || (d.author && d.author.name) || '') : '', source: 'amo', status: dirn === 'out' ? (d.delivery_status ? String(d.delivery_status) : 'sent') : '', at } });
    if (at > last) last = at;
  }
  if (!rows.length) return 0;
  await bulk(rows);
  if (last && last !== deal.lastMsgAt) await putDoc('deals', id, Object.assign({}, await getDoc('deals', id), { lastMsgAt: last }));
  return rows.length;
}
async function pinsBatch(after, budgetMs, par) {
  par = par || 8;
  const started = Date.now();
  // Порядок по id (по индексу базы), а не по data->amoId: тот запрос шёл 8 с и падал по таймауту.
  // Сначала сделки с 8-значным номером amoCRM, затем (after = 10 000 000) — с 7-значным.
  const d7 = after && after <= 1e7, lt = after && after < 1e7 ? after : (!d7 && after ? after : 0);
  const q = await sb('/rest/v1/docs?col=eq.deals&select=id&order=id.desc&limit=400&id=like.a' + '_'.repeat(d7 ? 7 : 8) + (lt ? '&id=lt.a' + lt : ''));
  if (!q.ok || !Array.isArray(q.body)) throw new Error('База не отдала список сделок: ' + q.status);
  const ids = q.body.map(r => r.id).filter(id => /^a\d+$/.test(id));
  let last = after, scanned = 0, found = 0, notes = 0, msgs = 0;
  for (let i = 0; i < ids.length; i += par) {
    if (Date.now() - started > budgetMs) break;
    const part = ids.slice(i, i + par); // при превышении лимита amoCRM (429) запрос повторяется с паузой
    const got = await Promise.all(part.map(id => timelineAll(id.slice(1)).then(items => [id, items])));
    const res = await Promise.all(got.map(async ([id, items]) => {
      const pins = items.filter(x => x && x.pinned), chats = items.filter(x => x && (x.type === 89 || x.type === 90)); chats.chats = items.chats;
      return [pins.length ? await savePins(id, pins) : -1, chats.length ? await saveChats(id, chats) : 0];
    }));
    res.forEach(([p, c]) => { if (p >= 0) { found++; notes += p; } msgs += c; });
    scanned += part.length; last = Number(part[part.length - 1].slice(1));
  }
  const end = ids.length < 400 && scanned === ids.length;
  return { after: end && !d7 ? 1e7 : last, scanned, found, notes, msgs, done: end && d7 };
}
// Подпись вызова цепочки: знает только сервер (выводится из секретного ключа Supabase).
const chainSig = () => require('crypto').createHmac('sha256', SRV).update('amo-pins-chain').digest('hex');
// Подпись вызова по расписанию (pg_cron в Supabase): знает только сервер
const cronToken = () => require('crypto').createHmac('sha256', SRV).update('amo-pins-cron').digest('hex').slice(0, 40);
function nextLink(req, run) {
  // Запускаем следующую пачку и не ждём её ответа.
  return fetch('https://' + req.headers.host + '/api/amo?a=pins-chain&run=' + encodeURIComponent(run), { method: 'POST', headers: { 'x-chain': chainSig() }, signal: AbortSignal.timeout(8000) }).catch(() => {});
}
// Одна страница воронки amoCRM: переписка и закреплённое её сделок (в том числе закрытых).
async function pipePage(pipe, page, lim, par) {
  const leads = list(await amo('leads?limit=' + lim + '&page=' + page + '&order[id]=desc&filter[pipeline_id]=' + pipe), 'leads');
  let found = 0, notes = 0, msgs = 0, missing = 0, withChats = 0;
  for (let i = 0; i < leads.length; i += par) {
    const part = leads.slice(i, i + par);
    const got = await Promise.all(part.map(l => timelineAll(l.id).then(items => ['a' + l.id, items])));
    const r = await Promise.all(got.map(async ([id, items]) => {
      if (!(await getDoc('deals', id))) return [-1, 0, 1];
      const pins = items.filter(x => x && x.pinned), chats = items.filter(x => x && (x.type === 89 || x.type === 90)); chats.chats = items.chats;
      return [pins.length ? await savePins(id, pins) : -1, chats.length ? await saveChats(id, chats) : 0, 0, chats.length];
    }));
    r.forEach(([p, c, m, n]) => { if (p >= 0) { found++; notes += p; } msgs += c; missing += m; if (n) withChats++; });
  }
  return { pipe, page, got: leads.length, found, notes, msgs, withChats, missing, done: leads.length < lim };
}
// Файлы сообщений из amoCRM → своё хранилище chatfiles (одна порция). deadline — до какого времени брать новые файлы.
async function mediaBatch(b, deadline) {
  const deal = String(b.deal || ''), after = String(b.after || ''), dry = !!b.dry, all = !b.check, max = Math.min(Number(b.max) || 12, 60), par = Math.min(Math.max(Number(b.par) || 1, 1), 10);
  const q = deal ? '/rest/v1/docs?col=eq.chat&select=id,data&limit=2000&data->>deal=eq.' + encodeURIComponent(deal)
    : '/rest/v1/docs?col=eq.chat&select=id,data&order=id.asc&limit=' + Math.min(Number(b.limit) || 1500, 3000) + (after ? '&id=gt.' + encodeURIComponent(after) : '');
  const r = await sb(q); if (!r.ok) throw new Error('База не отдала сообщения: ' + r.status);
  const rows = Array.isArray(r.body) ? r.body : [];
  const H = { apikey: SRV, Authorization: 'Bearer ' + SRV };
  if (!dry) await fetch(URL_ + '/storage/v1/bucket', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify({ id: 'chatfiles', name: 'chatfiles', public: true, file_size_limit: 52428800 }) }).catch(() => {});
  const out = { scanned: rows.length, amo: 0, alive: 0, fixed: 0, failed: [], last: rows.length ? rows[rows.length - 1].id : after, done: !deal && rows.length < (Number(b.limit) || 1500) };
  const isAmo = u => /^https:\/\/drive-[a-z0-9]+\.amocrm\.(ru|com)\/download\//.test(String(u || ''));
  // кандидаты: файлы amoCRM, ещё не помеченные удалёнными; берём не больше max, копируем по par одновременно
  const cand = [];
  for (let i = 0; i < rows.length; i++) {
    const x = rows[i], u = x.data && x.data.media_url; if (!isAmo(u)) continue; out.amo++; if (x.data.media_lost) { out.lost = (out.lost || 0) + 1; continue; }
    if (cand.length >= max) { out.last = rows[i - 1] ? rows[i - 1].id : after; out.done = false; out.more = true; break; }
    cand.push(i);
  }
  const drive = () => out._drive || (out._drive = amo('account?with=drive_url').then(a => (a && a.drive_url) || '', () => ''));
  async function one(x, u) {
    // По умолчанию копируем все файлы с диска amoCRM (amoCRM отключаем — и рабочие ссылки потом пропадут); check — только сломанные
    if (!all) { const t = await fetch(u, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(10000) }).catch(() => null); if (t && (t.ok || t.status === 206)) { out.alive++; return; } }
    if (dry) { out.fixed++; return; }
    try {
      let f = await fetch(u, { headers: { Authorization: 'Bearer ' + TOKEN }, signal: AbortSignal.timeout(25000) }), why = 'direct ' + f.status;
      if (!f.ok) {
        // прямая ссылка не отдаёт — спрашиваем диск amoCRM о файле по uuid (download/<аккаунт>/<файл>/<версия>/<имя>) и берём его ссылку на скачивание
        const parts = String(u).split('/download/')[1].split('/'), fid = parts[1], vid = parts[2], dr = await drive();
        const HT = { headers: { Authorization: 'Bearer ' + TOKEN }, signal: AbortSignal.timeout(15000) };
        for (const mu of [dr && dr + '/v1.0/files/' + fid, dr && vid && dr + '/v1.0/files/' + fid + '/versions/' + vid].filter(Boolean)) {
          const mr = await fetch(mu, HT).catch(() => null), meta = mr && mr.ok ? await mr.json().catch(() => null) : null; why += ' | meta ' + (mr ? mr.status : 0);
          const href = meta && meta._links && meta._links.download && meta._links.download.href;
          if (href) { f = await fetch(href, { headers: { Authorization: 'Bearer ' + TOKEN }, signal: AbortSignal.timeout(25000) }); why += ' | dl ' + f.status; if (f.ok) break; }
          else if (meta && !out.metaKeys) out.metaKeys = Object.keys(meta).concat(Object.keys(meta._links || {}));
        }
      }
      if (!f.ok) { out.failed.push({ id: x.id, why });
        // amoCRM файл удалил (404 и по прямой ссылке, и в API диска) — помечаем, чтобы следующие проходы его не трогали, а лента показала «файл удалён в amoCRM»
        if (/direct 404/.test(why) && !/dl 200/.test(why)) { const cur = await getDoc('chat', x.id); if (cur) await putDoc('chat', x.id, Object.assign({}, cur, { media_lost: true })); }
        return; }
      const buf = Buffer.from(await f.arrayBuffer()), type = f.headers.get('content-type') || 'application/octet-stream';
      const name = decodeURIComponent(String(u).split('/').pop().split('?')[0] || 'file'), path = 'amo/' + x.id.replace(/[^A-Za-z0-9_-]/g, '_') + '/' + name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
      const up = await fetch(URL_ + '/storage/v1/object/chatfiles/' + path, { method: 'POST', headers: Object.assign({ 'Content-Type': type, 'x-upsert': 'true' }, H), body: buf });
      if (!up.ok) { out.failed.push({ id: x.id, step: 'upload', status: up.status }); return; }
      const cur = await getDoc('chat', x.id); if (!cur) return;
      await putDoc('chat', x.id, Object.assign({}, cur, { media_url: URL_ + '/storage/v1/object/public/chatfiles/' + path, media_amo: u, file_name: cur.file_name || name }));
      out.fixed++;
    } catch (e) { out.failed.push({ id: x.id, error: e.message }); }
  }
  // файлы берутся по порядку; после deadline новые не начинаем — продолжение со следующего непройденного
  let next = 0, stopAt = -1;
  await Promise.all(Array.from({ length: Math.min(par, cand.length) }, async () => {
    while (next < cand.length && stopAt < 0) {
      if (Date.now() > deadline) { stopAt = next; break; }
      const i = cand[next++]; await one(rows[i], rows[i].data.media_url);
    }
  }));
  if (stopAt >= 0 && stopAt < cand.length) { const i = cand[stopAt]; out.last = rows[i - 1] ? rows[i - 1].id : after; out.done = false; out.more = true; }
  delete out._drive;
  return out;
}

// Копирование файлов amoCRM на сервере, без браузера: порция за порцией (config/amo_media), каждая запускает следующую.
// Если цепочка оборвалась, её подхватывает ежеминутное расписание (pins-cron).
async function mediaChain(req, res, run) {
  const p = (await getDoc('config', 'amo_media')) || {};
  if (!p.run || run !== p.run || p.stop || p.done) return res.json({ ok: true, idle: true });
  if (p.lockAt && Date.now() - new Date(p.lockAt) < 58000) return res.json({ ok: true, busy: true });
  await putDoc('config', 'amo_media', Object.assign({}, p, { lockAt: new Date().toISOString() }));
  let r;
  try { r = await mediaBatch({ after: p.after || '', max: 60, par: 6, limit: 1000 }, Date.now() + 35000); }
  catch (e) { const cur = (await getDoc('config', 'amo_media')) || p;
    await putDoc('config', 'amo_media', Object.assign({}, cur, { lockAt: '', err: e.message, errAt: new Date().toISOString(), fails: (cur.fails || 0) + 1 }));
    if ((cur.fails || 0) < 20) { await new Promise(ok => setTimeout(ok, 10000)); await mediaNext(req, run); }
    return res.json({ ok: false, error: e.message }); }
  const cur = (await getDoc('config', 'amo_media')) || {};
  if (cur.run !== run) return res.json({ ok: true, replaced: true });
  const up = r.failed.filter(x => x.step === 'upload' || x.error).length;
  const n = Object.assign({}, cur, { lockAt: '', after: r.last || cur.after, calls: (cur.calls || 0) + 1, scanned: (cur.scanned || 0) + r.scanned,
    fixed: (cur.fixed || 0) + r.fixed, lost: (cur.lost || 0) + r.failed.length - up, errors: (cur.errors || 0) + up,
    lastErr: up ? JSON.stringify(r.failed.filter(x => x.step === 'upload' || x.error).slice(0, 2)) : (cur.lastErr || ''), at: new Date().toISOString(), fails: 0, err: '' });
  if (r.done && !r.more) { n.done = true; n.doneAt = new Date().toISOString(); }
  await putDoc('config', 'amo_media', n);
  if (!n.done && !n.stop) await mediaNext(req, run);
  return res.json({ ok: true, batch: { scanned: r.scanned, fixed: r.fixed, failed: r.failed.length, last: r.last } });
}
function mediaNext(req, run) {
  return fetch('https://' + req.headers.host + '/api/amo?a=media-chain&run=' + encodeURIComponent(run), { method: 'POST', headers: { 'x-chain': chainSig() }, signal: AbortSignal.timeout(8000) }).catch(() => {});
}
async function pinsChain(req, res) {
  const p = (await getDoc('config', 'amo_pins')) || {};
  if (req.query.run !== p.run || p.stop || p.done) return res.json({ ok: true, idle: true });
  // Замок: пока идёт пачка (до 55 с), вторую не запускаем.
  if (p.lockAt && Date.now() - new Date(p.lockAt) < 58000) return res.json({ ok: true, busy: true });
  await putDoc('config', 'amo_pins', Object.assign({}, p, { lockAt: new Date().toISOString() }));
  let r;
  const q = Array.isArray(p.pipeQ) ? p.pipeQ : [];
  if (p.slow && q.length) {
    // Очередь воронок: одна страница первой воронки
    let pr;
    try { pr = await pipePage(q[0].pipe, q[0].page || 1, 4, 2); }
    catch (e) { await putDoc('config', 'amo_pins', Object.assign({}, p, { lockAt: '', err: e.message, errAt: new Date().toISOString(), fails: (p.fails || 0) + 1 }));
      if ((p.fails || 0) < 20) { await new Promise(ok => setTimeout(ok, 15000)); await nextLink(req, p.run); }
      return res.json({ ok: false, error: e.message }); }
    const cur = (await getDoc('config', 'amo_pins')) || {};
    if (cur.run !== p.run) return res.json({ ok: true, replaced: true });
    const nq = (Array.isArray(cur.pipeQ) ? cur.pipeQ : q).map(x => Object.assign({}, x));
    if (pr.done) nq.shift(); else nq[0].page = (nq[0].page || 1) + 1;
    if (nq[0] && !pr.done) nq[0].deals = (nq[0].deals || 0) + pr.got;
    const n = Object.assign({}, cur, { lockAt: '', pipeQ: nq, pipeMsgs: (cur.pipeMsgs || 0) + pr.msgs, msgs: (cur.msgs || 0) + pr.msgs, at: new Date().toISOString(), fails: 0, err: '' });
    await putDoc('config', 'amo_pins', n);
    if (!n.stop) { await new Promise(ok => setTimeout(ok, 8000)); await nextLink(req, p.run); }
    return res.json({ ok: true, pipe: pr });
  }
  try { r = await pinsBatch(Number(p.after) || 0, p.slow ? 20000 : 45000, p.slow ? 3 : 8); }
  catch (e) { await putDoc('config', 'amo_pins', Object.assign({}, p, { err: e.message, errAt: new Date().toISOString(), fails: (p.fails || 0) + 1 }));
    if ((p.fails || 0) < 20) { await new Promise(ok => setTimeout(ok, 8000)); await nextLink(req, p.run); }
    return res.json({ ok: false, error: e.message }); }
  const cur = (await getDoc('config', 'amo_pins')) || {};
  if (cur.run !== p.run) return res.json({ ok: true, replaced: true });
  const n = Object.assign({}, cur, { lockAt: '', after: r.after, scanned: (cur.scanned || 0) + r.scanned, deals: (cur.deals || 0) + r.found, notes: (cur.notes || 0) + r.notes, msgs: (cur.msgs || 0) + r.msgs, at: new Date().toISOString(), fails: 0, err: '' });
  if (r.done) n.done = true;
  await putDoc('config', 'amo_pins', n);
  if (!n.done && !n.stop) { if (p.slow) await new Promise(ok => setTimeout(ok, 8000)); await nextLink(req, p.run); }
  return res.json({ ok: true, batch: r });
}

// Сверка страницы сделок amoCRM с «Брокс»: только читает обе стороны.
// По каждой сделке — есть ли она, совпадают ли название, бюджет, воронка, этап, ответственный, контакты, поля;
// сколько примечаний, звонков и задач в amoCRM и сколько из них есть в «Брокс». chats=1 — ещё и переписка из ленты.
async function auditPage(page, lim, chats) {
  const leads = list(await amo('leads?with=contacts,loss_reason&limit=' + lim + '&page=' + page + '&order[id]=asc'), 'leads');
  if (!leads.length) return { got: 0, done: true, deals: [] };
  const st = (await getDoc('config', 'amo_struct')) || {}, um = ((await getDoc('config', 'amo_users')) || {}).map || {};
  const ids = leads.map(l => l.id);
  const dr = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=in.(' + ids.map(i => 'a' + i).join(',') + ')');
  const have = {}; (Array.isArray(dr.body) ? dr.body : []).forEach(x => { have[x.id] = x.data; });
  const notes = await all('leads/notes?' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'notes', 60);
  const tasks = await all('tasks?filter[entity_type]=leads&' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'tasks', 20);
  // Что из звонков и задач amoCRM есть в «Брокс» — по id записей
  const exist = async (col, rows) => { const got = new Set();
    for (let i = 0; i < rows.length; i += 150) { const r = await sb('/rest/v1/docs?col=eq.' + col + '&select=id&id=in.(' + rows.slice(i, i + 150).join(',') + ')'); (Array.isArray(r.body) ? r.body : []).forEach(x => got.add(x.id)); }
    return got; };
  const callIds = notes.filter(n => n.note_type === 'call_in' || n.note_type === 'call_out').map(n => 'acall_' + n.id);
  const gotCalls = await exist('chat', callIds), gotTasks = await exist('tasks', tasks.map(t => 'at' + t.id));
  const by = {}; const B = id => (by[id] = by[id] || { notes: 0, calls: 0, callsHave: 0, tasks: 0, tasksHave: 0 });
  notes.forEach(n => { const b = B('a' + n.entity_id), p = n.params || {};
    if (n.note_type === 'call_in' || n.note_type === 'call_out') { b.calls++; if (gotCalls.has('acall_' + n.id)) b.callsHave++; return; }
    const text = (n.note_type === 'service_message' || n.note_type === 'extended_service_message') ? [p.service, p.text].filter(Boolean).join('') : n.note_type === 'attachment' || n.note_type === 'geolocation' || /^sms_/.test(n.note_type) ? 'x' : (p.text || '');
    if (text) b.notes++; });
  tasks.forEach(t => { const b = B('a' + t.entity_id); b.tasks++; if (gotTasks.has('at' + t.id)) b.tasksHave++; });
  const out = [];
  for (const l of leads) {
    const id = 'a' + l.id, d = have[id], b = B(id), diff = [];
    if (!d) { out.push({ id, name: l.name, missing: true, created: iso(l.created_at), amoNotes: b.notes, amoCalls: b.calls, amoTasks: b.tasks }); continue; }
    const changed = d.updatedAt && l.updated_at * 1000 > new Date(d.updatedAt).getTime() + 1000;
    if ((l.name || 'Сделка #' + l.id) !== d.title) diff.push('название');
    if ((Number(l.price) || 0) !== (Number(d.budget) || 0)) diff.push('бюджет');
    if ((st.pipeMap || {})[l.pipeline_id] && st.pipeMap[l.pipeline_id] !== d.pipeline) diff.push('воронка');
    const stage = (st.stageMap || {})[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : 's' + l.status_id);
    if (stage !== d.stage) diff.push('этап');
    const ow = um[String(l.responsible_user_id)] || '';
    if (ow && ow !== d.owner) diff.push('ответственный');
    const cs = (l._embedded.contacts || []).map(c => 'ac' + c.id), mine = [d.contact].concat(d.contacts || []).filter(Boolean);
    if (cs.some(c => !mine.includes(c))) diff.push('контакты');
    const { f } = cfValues(l, st.fieldMap || {}), df = d.f || {};
    const fd = Object.keys(f).filter(k => JSON.stringify(f[k]) !== JSON.stringify(df[k]) && !(k === st.lostField));
    if (fd.length) diff.push('поля:' + fd.length);
    const hn = (d.notes || []).filter(n => !n.pin).length;
    const row = { id, diff, changed: !!changed, notes: [b.notes, hn], calls: [b.calls, b.callsHave], tasks: [b.tasks, b.tasksHave] };
    if (chats) { try { const items = await timelineAll(l.id); const ch = items.filter(x => x && (x.type === 89 || x.type === 90));
      const r = await sb('/rest/v1/docs?col=eq.chat&select=id&data->>deal=eq.' + id + '&id=like.c_amo_*&limit=2000');
      row.chats = [ch.length, Array.isArray(r.body) ? r.body.length : -1]; row.pins = [items.filter(x => x && x.pinned).length, (d.pinned || []).length]; } catch (e) { row.chats = ['err', e.message.slice(0, 60)]; } }
    out.push(row);
  }
  return { got: leads.length, done: leads.length < lim, deals: out };
}

// Сверка с amoCRM (config/amo_fill): mode full — все сделки по страницам, затем каждую ночь (с 00:30 по Алматы) — изменённые в amoCRM
const FILL_KEYS = ['newDeals', 'contacts', 'notes', 'calls', 'tasks', 'filled'];
const nextNight = () => { const d = new Date(Date.now() + 5 * 3600e3); d.setUTCHours(0, 30, 0, 0); if (d.getTime() <= Date.now() + 5 * 3600e3) d.setUTCDate(d.getUTCDate() + 1); return new Date(d.getTime() - 5 * 3600e3).toISOString(); };
async function fillStep() {
  let c = (await getDoc('config', 'amo_fill')) || {};
  if (!c.on) return { idle: true };
  if (c.lockAt && Date.now() - new Date(c.lockAt).getTime() < 75000) return { busy: true };
  if (c.waitUntil && Date.now() < new Date(c.waitUntil).getTime()) return { wait: true };
  if (!c.passAt) c = Object.assign({}, c, { passAt: new Date().toISOString(), page: 1, tot: {} });
  await putDoc('config', 'amo_fill', Object.assign({}, c, { lockAt: new Date().toISOString() }));
  const t0 = Date.now(); let r = null;
  try {
    while (Date.now() - t0 < 20000) {
      r = await resyncPage(c.mode === 'changed' ? c.from : 1, c.page, 50, false, true);
      const tot = Object.assign({}, c.tot); tot.deals = (tot.deals || 0) + (r.got || 0);
      FILL_KEYS.forEach(k => { const v = k === 'newDeals' ? (r.newDeals && r.newDeals.imported) || 0 : r[k] || 0; tot[k] = (tot[k] || 0) + v; });
      c = Object.assign({}, c, { tot, page: c.page + 1, at: new Date().toISOString(), err: '' });
      if (r.done) {
        // проход окончен: следующий — ночью, только сделки, изменённые в amoCRM с начала этого прохода
        const pass = Object.assign({ mode: c.mode || 'full', from: c.passAt, to: new Date().toISOString() }, tot);
        c = Object.assign({}, c, { mode: 'changed', from: Math.floor(new Date(c.passAt).getTime() / 1000) - 3600, passAt: '', page: 1, tot: {}, waitUntil: nextNight(), passes: [pass].concat(c.passes || []).slice(0, 10) });
        break;
      }
      await putDoc('config', 'amo_fill', Object.assign({}, c, { lockAt: new Date().toISOString() }));
    }
  } catch (e) { c = Object.assign({}, c, { err: String(e.message || e).slice(0, 300), at: new Date().toISOString() }); }
  const cur = (await getDoc('config', 'amo_fill')) || {};
  await putDoc('config', 'amo_fill', Object.assign({}, c, { on: cur.on !== false, lockAt: '' }));
  return { ok: true, page: c.page };
}

// Новая заявка из amoCRM (сайт, Tilda и др. ещё шлют туда) легла в этап заявок «Brocs» на сотрудника не из распределения
// (в amoCRM ответственный по умолчанию) — распределяем, как заявки «Брокс». Возвращает, сколько раздали.
async function distFresh(ids) {
  const cfg = await getDoc('config', 'leaddist');
  if (!cfg || !cfg.on || !Array.isArray(cfg.list) || !cfg.list.length || !ids.length) return 0;
  const inList = new Set(cfg.list.map(x => x.id)), r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=in.(' + ids.join(',') + ')');
  let n = 0;
  for (const x of (Array.isArray(r.body) ? r.body : [])) {
    const d = x.data;
    if ((d.pipeline || 'main') !== 'main' || d.dist || (cfg.stage && d.stage !== cfg.stage) || inList.has(d.owner)) continue;
    const dl = await distLead(String(d.title || '') + ' ' + ((d.notes || []).map(z => z.text || '').join(' ')).slice(0, 2000), 'main'); if (!dl) break;
    const was = d.amoOwner || '';
    d.owner = dl.owner; d.dist = Object.assign({}, dl.dist, { amo: true });
    d.notes = (d.notes || []).concat([Object.assign({}, dl.note, { text: dl.note.text + ' — заявка пришла из amoCRM' + (was ? ' (там ответственный: ' + was + ')' : '') })]);
    await putDoc('deals', x.id, d); n++;
  }
  return n;
}

// Новые для «Брокс» сделки amoCRM: переносим целиком (контакты, примечания, звонки, задачи, переписка, закреплённое).
// Если клиент уже написал в «Брокс» через Wazzup или ProfitBot и у него есть своя сделка — не дублируем.
async function importFresh(got, st, um, names) {
  const ex = await sb('/rest/v1/docs?col=eq.deals&select=id&id=in.(' + got.map(l => 'a' + l.id).join(',') + ')');
  const have = new Set((Array.isArray(ex.body) ? ex.body : []).map(x => x.id));
  let fresh = got.filter(l => !have.has('a' + l.id));
  const mainC = l => { const cs = (l._embedded && l._embedded.contacts) || []; return (cs.find(c => c.is_main) || cs[0] || {}).id; };
  const cids = [...new Set(fresh.map(mainC).filter(Boolean))], phoneOf = {};
  if (cids.length) list(await amo('contacts?limit=250&' + cids.map(id => 'filter[id][]=' + id).join('&')), 'contacts').forEach(c => {
    const f = (c.custom_fields_values || []).find(x => x.field_code === 'PHONE'); phoneOf[c.id] = normPhone(f && f.values && f.values[0] && f.values[0].value); });
  const dup = [];
  for (const l of fresh) {
    const ph = phoneOf[mainC(l)]; if (!ph) continue;
    // Заявка уже пришла в «Брокс» напрямую (сайт, Tilda, WhatsApp): у клиента есть своя сделка «Брокс» (не копия из amoCRM) —
    // открытая или созданная за последние 3 дня. Контакт той сделки бывает и перенесённым из amoCRM (ac…): ищем по всем контактам с этим номером.
    const c = await sb('/rest/v1/docs?col=eq.contacts&select=id&data->>phoneNorm=eq.' + ph + '&limit=50');
    const cids = (Array.isArray(c.body) ? c.body : []).map(x => x.id);
    if (cids.length) { const d = await sb('/rest/v1/docs?col=eq.deals&select=id,data->>stage,data->>createdAt&data->>contact=in.(' + cids.map(encodeURIComponent).join(',') + ')&limit=100');
      const mine = (Array.isArray(d.body) ? d.body : []).filter(x => !/^a\d+$/.test(x.id) && (!['won', 'lost'].includes(x.stage) || Date.now() - Date.parse(x.createdAt || 0) < 3 * 864e5));
      if (mine.length) dup.push(l.id); }
  }
  fresh = fresh.filter(l => !dup.includes(l.id));
  let r = { leads: 0 };
  if (fresh.length) {
    const df = ((await getDoc('config', 'dealfields')) || {}).list || [];
    st.lostField = (df.find(x => norm(x.name) === 'причина отказа') || {}).id || '';
    r = await importLeads('limit=50&' + fresh.map(l => 'filter[id][]=' + l.id).join('&'), st, { map: um, names });
    r.dist = await distFresh(fresh.map(l => 'a' + l.id)).catch(() => 0);
  }
  let msgs = 0, pins = 0;
  for (let i = 0; i < fresh.length; i += 4) {
    const tl = await Promise.all(fresh.slice(i, i + 4).map(l => timelineAll(l.id).then(items => ['a' + l.id, items])));
    for (const [id, items] of tl) {
      const p = items.filter(x => x && x.pinned), ch = items.filter(x => x && (x.type === 89 || x.type === 90)); ch.chats = items.chats;
      if (p.length) pins += await savePins(id, p);
      if (ch.length) msgs += await saveChats(id, ch);
    }
  }
  return { existed: have.size, dup: dup.length, imported: r.leads || 0, msgs, pins };
}

// Догрузка изменений amoCRM в уже перенесённые сделки. Правило: где правка свежее, та и остаётся.
// Поля сделки берём из amoCRM, только если там её меняли позже, чем в «Брокс». Примечания, звонки и задачи,
// которых нет в «Брокс», добавляем; то, что сотрудники добавили в «Брокс», не трогаем.
// fill — только недостающее: новые сделки, контакты, примечания, звонки, задачи и пустые поля; данные «Брокс» не перезаписываем
async function resyncPage(from, page, lim, force, fill) {
  const leads = list(await amo('leads?with=contacts,loss_reason&limit=' + lim + '&page=' + page + '&order[id]=asc&filter[updated_at][from]=' + from), 'leads');
  if (!leads.length) return { got: 0, done: true };
  const st = (await getDoc('config', 'amo_struct')) || await importStructure(), um = ((await getDoc('config', 'amo_users')) || {}).map || {};
  const u = list(await amo('users?limit=250'), 'users'); const names = {}; u.forEach(x => { names[String(x.id)] = x.name; });
  const own = id => um[String(id)] || '', uname = id => names[String(id)] || '';
  const dr = await sb('/rest/v1/docs?col=eq.deals&select=id,data,updated_at&id=in.(' + leads.map(l => 'a' + l.id).join(',') + ')');
  const cur = {}; (Array.isArray(dr.body) ? dr.body : []).forEach(x => { cur[x.id] = x; });
  const fresh = leads.filter(l => !cur['a' + l.id]), old = leads.filter(l => cur['a' + l.id]);
  const out = { got: leads.length, done: leads.length < lim, fields: 0, sorted: 0, notes: 0, calls: 0, tasks: 0, contacts: 0, filled: 0 };
  if (fresh.length) Object.assign(out, { newDeals: await importFresh(fresh, st, um, names) });
  if (!old.length) return out;
  const ids = old.map(l => l.id), rows = [];
  const exist = async (col, list_, sel) => { const got = {};
    for (let i = 0; i < list_.length; i += 150) { const r = await sb('/rest/v1/docs?col=eq.' + col + '&select=' + (sel || 'id') + '&id=in.(' + list_.slice(i, i + 150).join(',') + ')'); (Array.isArray(r.body) ? r.body : []).forEach(x => { got[x.id] = x; }); }
    return got; };
  // Контакты сделок: новые — добавляем, изменённые в amoCRM позже — обновляем, не теряя полей «Брокс»
  const cIds = [...new Set(old.flatMap(l => ((l._embedded && l._embedded.contacts) || []).map(c => c.id)))];
  if (cIds.length) {
    const cs = await all('contacts?with=companies&' + cIds.map(id => 'filter[id][]=' + id).join('&'), 'contacts', 4);
    const hc = await exist('contacts', cs.map(c => 'ac' + c.id), 'id,data,updated_at');
    cs.forEach(c => { const row = contactRow(c, own, uname), h = hc[row.id];
      if (!h) { rows.push(row); out.contacts++; }
      else if (fill) { const add = {}; Object.keys(row.data).forEach(k => { const v = h.data[k], nv = row.data[k]; if ((v == null || v === '' || (Array.isArray(v) && !v.length)) && nv != null && nv !== '' && !(Array.isArray(nv) && !nv.length)) add[k] = nv; });
        if (Object.keys(add).length) { rows.push({ col: 'contacts', id: row.id, data: Object.assign({}, h.data, add) }); out.contacts++; } }
      else if (c.updated_at * 1000 > new Date(h.updated_at).getTime()) { rows.push({ col: 'contacts', id: row.id, data: Object.assign({}, h.data, row.data) }); out.contacts++; } });
  }
  // Примечания и звонки
  const notes = await all('leads/notes?' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'notes', 60);
  const calls = notes.filter(n => n.note_type === 'call_in' || n.note_type === 'call_out');
  const hCalls = await exist('chat', calls.map(n => 'acall_' + n.id));
  const addNotes = {};
  notes.sort((a, b) => a.created_at - b.created_at).forEach(n => {
    const p = n.params || {}, at = iso(n.created_at), by = own(n.created_by), dealId = 'a' + n.entity_id, d = cur[dealId].data;
    if (n.note_type === 'call_in' || n.note_type === 'call_out') {
      if (hCalls['acall_' + n.id]) return;
      const talk = Number(p.duration) || 0; out.calls++;
      rows.push({ col: 'chat', id: 'acall_' + n.id, data: { deal: dealId, contact: d.contact || '', owner: d.owner || '', channel: 'phone', dir: n.note_type === 'call_in' ? 'in' : 'out', type: 'call', text: '',
        at, by, name: '', call: { uuid: '', phone: normPhone(p.phone), talk, missed: n.note_type === 'call_in' && !talk, link: p.link || '', amo: true } } });
      return;
    }
    let text = p.text || '', sys = false;
    if (n.note_type === 'service_message' || n.note_type === 'extended_service_message') { sys = true; text = [p.service, p.text].filter(Boolean).join(': '); }
    else if (n.note_type === 'attachment') text = '📎 ' + (p.original_name || 'файл');
    else if (n.note_type === 'sms_in' || n.note_type === 'sms_out') text = 'SMS: ' + (p.text || '');
    else if (n.note_type === 'geolocation') text = '📍 ' + (p.address || p.text || 'геопозиция');
    if (!text) return;
    (addNotes[dealId] = addNotes[dealId] || []).push(Object.assign({ by, amoBy: by ? '' : uname(n.created_by), at, text: String(text).slice(0, 4000) }, sys ? { sys: true } : { kind: 'note' }));
  });
  // Задачи: новые добавляем; изменённые в amoCRM позже — обновляем (выполненную в «Брокс» не открываем заново)
  const tasks = await all('tasks?filter[entity_type]=leads&' + ids.map(id => 'filter[entity_id][]=' + id).join('&'), 'tasks', 20);
  const ht = await exist('tasks', tasks.map(t => 'at' + t.id), 'id,data,updated_at');
  const TT = Object.assign({ 1: 'Связаться', 2: 'Встреча' }, await taskTypes());
  tasks.forEach(t => { const id = 'at' + t.id, h = ht[id];
    if (h && (fill || h.data.done && !t.is_completed || new Date(h.updated_at).getTime() >= t.updated_at * 1000)) return;
    out.tasks++;
    rows.push({ col: 'tasks', id, data: Object.assign({}, h ? h.data : {}, { text: (t.text || 'Задача') + (t.result && t.result.text ? ' — ' + t.result.text : ''), type: TT[t.task_type_id] || 'Дело',
      due: iso(t.complete_till), owner: own(t.responsible_user_id), amoOwner: uname(t.responsible_user_id), deal: 'a' + t.entity_id, done: !!t.is_completed,
      createdAt: iso(t.created_at), by: own(t.created_by), amoId: t.id }) }); });
  // Сделки
  const df = ((await getDoc('config', 'dealfields')) || {}).list || [], lostField = (df.find(x => norm(x.name) === 'причина отказа') || {}).id || '';
  for (const l of old) {
    const id = 'a' + l.id, h = cur[id], d = Object.assign({}, h.data);
    let changed = false;
    const key = n => String(n.at || '') + '|' + String(n.text || '').slice(0, 80);
    const haveN = new Set((d.notes || []).map(key)), haveAt = new Set((d.notes || []).map(n => String(n.at || '')).concat(d.notesDel || []));
    const add = (addNotes[id] || []).filter(n => fill ? !haveAt.has(String(n.at || '')) : !haveN.has(key(n)));
    if (add.length) { d.notes = (d.notes || []).concat(add).sort((a, b) => String(a.at).localeCompare(String(b.at))); out.notes += add.length; changed = true; }
    if (fill) {
      const { f } = cfValues(l, st.fieldMap), df0 = d.f || {}, addF = {}, empty = v => v == null || v === '' || (Array.isArray(v) && !v.length);
      Object.keys(f).forEach(k => { if (empty(df0[k]) && !empty(f[k])) addF[k] = f[k]; });
      const cs = l._embedded.contacts || [], mainC = cs.find(c => c.is_main) || cs[0], co = (l._embedded.companies || [])[0];
      let ch = false; if (Object.keys(addF).length) { d.f = Object.assign({}, df0, addF); ch = true; }
      if (!d.contact && mainC) { d.contact = 'ac' + mainC.id; ch = true; }
      const mine = [d.contact].concat(d.contacts || []).filter(Boolean), extra = cs.map(c => 'ac' + c.id).filter(c => !mine.includes(c));
      if (extra.length) { d.contacts = (d.contacts || []).concat(extra); ch = true; }
      if (!d.company && co) { d.company = 'aco' + co.id; ch = true; }
      if (!(Number(d.budget) > 0) && Number(l.price) > 0) { d.budget = Number(l.price); ch = true; }
      if (!d.title && l.name) { d.title = l.name; ch = true; }
      if (ch) { out.filled++; changed = true; }
    } else if (l.updated_at * 1000 > new Date(h.data.updatedAt || h.updated_at).getTime() + 1000) {
      const { f } = cfValues(l, st.fieldMap);
      const lr = l._embedded.loss_reason && l._embedded.loss_reason[0]; if (lr && lostField && !f[lostField]) f[lostField] = alias(lr.name);
      const cs = l._embedded.contacts || [], mainC = cs.find(c => c.is_main) || cs[0], co = (l._embedded.companies || [])[0];
      const stage = st.stageMap[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : 's' + l.status_id);
      const extra = cs.filter(c => c !== mainC).map(c => 'ac' + c.id), keep = (d.contacts || []).filter(c => !extra.includes(c) && c !== (mainC && 'ac' + mainC.id));
      Object.assign(d, { title: l.name || 'Сделка #' + l.id, budget: Number(l.price) || 0, pipeline: st.pipeMap[l.pipeline_id] || d.pipeline, stage,
        owner: d.dist && d.dist.amo ? d.owner : own(l.responsible_user_id) || d.owner, amoOwner: uname(l.responsible_user_id), contact: mainC ? 'ac' + mainC.id : d.contact, contacts: extra.concat(keep),
        company: co ? 'aco' + co.id : d.company, tags: (l._embedded.tags || []).map(t => t.name), f: Object.assign({}, d.f, f),
        updatedAt: iso(l.updated_at), closedAt: l.closed_at ? iso(l.closed_at) : d.closedAt });
      out.fields++; changed = true;
    } else if (force) {
      // Сотрудники разложили сделки в amoCRM: воронку, этап и ответственного берём оттуда
      const stage = st.stageMap[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : 's' + l.status_id);
      const pipeline = st.pipeMap[l.pipeline_id] || d.pipeline, owner = d.dist && d.dist.amo ? d.owner : own(l.responsible_user_id) || d.owner;
      if (d.stage !== stage || d.pipeline !== pipeline || d.owner !== owner) {
        Object.assign(d, { pipeline, stage, owner, amoOwner: uname(l.responsible_user_id), closedAt: l.closed_at ? iso(l.closed_at) : d.closedAt });
        out.sorted++; changed = true;
      }
    }
    if (changed) rows.push({ col: 'deals', id, data: d });
  }
  if (rows.length) await bulk(rows);
  return out;
}

// Пара в amoCRM для сделки «Брокс»: сделки контактов с тем же телефоном. Берём ту, что создана не раньше чем за 3 дня
// до сделки «Брокс» (это та же заявка из WhatsApp), иначе открытую сделку клиента. Нет такой — сделка есть только в «Брокс».
async function amoPairFor(phone, createdAt) {
  const j = await amo('contacts?with=leads&limit=50&query=' + encodeURIComponent(phone.slice(-10)));
  const phones = c => ((c.custom_fields_values || []).find(x => x.field_code === 'PHONE') || { values: [] }).values.map(v => normPhone(v.value));
  const ids = [...new Set(list(j, 'contacts').filter(c => phones(c).includes(phone)).flatMap(c => ((c._embedded && c._embedded.leads) || []).map(l => l.id)))];
  if (!ids.length) return null;
  const leads = list(await amo('leads?limit=250&' + ids.slice(0, 200).map(id => 'filter[id][]=' + id).join('&')), 'leads');
  const t0 = new Date(createdAt || 0).getTime() - 3 * 864e5, open = l => l.status_id !== 142 && l.status_id !== 143;
  const near = leads.filter(l => l.created_at * 1000 >= t0).sort((a, b) => (open(b) - open(a)) || (a.created_at - b.created_at));
  if (near.length) return near[0];
  return leads.filter(open).sort((a, b) => b.updated_at - a.updated_at)[0] || leads.sort((a, b) => b.updated_at - a.updated_at)[0] || null; // иначе последняя сделка клиента
}

async function mergeDupsPage(after, lim, dry) {
  // Идём по ключу (col,id) двумя диапазонами — до «a» и от «b»: сделки из amoCRM («a…») не перебираем, иначе таймаут
  const range = !after || after < 'a' ? '&id=lt.a' + (after ? '&id=gt.' + encodeURIComponent(after) : '') : '&id=gt.' + encodeURIComponent(after < 'b' ? 'b' : after);
  let r = await sb('/rest/v1/docs?col=eq.deals&select=id,data' + range + '&data->>stage=not.in.(won,lost,cold)&order=id&limit=' + lim);
  if (r.ok && Array.isArray(r.body) && r.body.length < lim && (!after || after < 'a')) {
    const r2 = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=gte.b&data->>stage=not.in.(won,lost,cold)&order=id&limit=' + (lim - r.body.length));
    if (r2.ok && Array.isArray(r2.body)) r.body = r.body.concat(r2.body);
  }
  if (!r.ok) throw new Error('База: ' + (r.body && r.body.message || r.status));
  const deals = Array.isArray(r.body) ? r.body : [];
  const out = { got: deals.length, last: deals.length ? deals[deals.length - 1].id : after, done: deals.length < lim, merged: 0, imported: 0, nophone: 0, noamo: 0, list: [] };
  if (!deals.length) return out;
  const ctx = {};
  for (const d of deals) {
    const c = d.data.contact ? await getDoc('contacts', d.data.contact) : null, phone = c && (c.phoneNorm || normPhone(c.phone) || normPhone(c.chat_whatsapp)); // номер WhatsApp — из самого чата
    const l = phone ? await amoPairFor(phone, d.data.createdAt) : null;
    // Пары в amoCRM нет — последняя другая сделка того же клиента в «Брокс» (так переписка лежит и в amoCRM)
    const own = !l && d.data.contact ? await lastDealFor(d.data.contact, d.id) : null;
    if (!l && !own) { out[phone ? 'noamo' : 'nophone']++; continue; }
    await mergeInto(d, c, l, own, out, dry, ctx);
  }
  return out;
}

// Слить сделку-копию «Брокс» d (контакт c) в сделку amoCRM l (или в другую сделку клиента own) и убрать копию (резерв — col='merged').
async function mergeInto(d, c, l, own, out, dry, ctx) {
  {
    const tid = l ? 'a' + l.id : own.id;
    out.list.push(d.id + '>' + tid);
    if (dry) { out.merged++; return; }
    let t = await getDoc('deals', tid);
    if (!t && l) {
      let st = ctx.st, users = ctx.users;
      if (!st) { st = (await getDoc('config', 'amo_struct')) || await importStructure(); const df = ((await getDoc('config', 'dealfields')) || {}).list || []; st.lostField = (df.find(x => norm(x.name) === 'причина отказа') || {}).id || ''; }
      if (!users) { const um = ((await getDoc('config', 'amo_users')) || {}).map || {}, names = {}; list(await amo('users?limit=250'), 'users').forEach(x => { names[String(x.id)] = x.name; }); users = { map: um, names }; }
      ctx.st = st; ctx.users = users;
      await importLeads('filter[id][]=' + l.id, st, users); out.imported++;
      t = await getDoc('deals', tid); if (!t) { out.noamo++; return; }
    }
    const rows = [];
    // Переписка и задачи — в сделку из amoCRM
    for (const col of ['chat', 'tasks']) {
      const q = await sb('/rest/v1/docs?col=eq.' + col + '&select=id,data&data->>deal=eq.' + encodeURIComponent(d.id));
      (Array.isArray(q.body) ? q.body : []).forEach(x => rows.push({ col, id: x.id, data: Object.assign({}, x.data, { deal: tid }) })); // контакт сообщений — ниже, когда ясно, какие контакты остались
    }
    // Примечания, непрочитанные и номер WhatsApp контакта
    const now = new Date().toISOString();
    const notes = (t.notes || []).concat((d.data.notes || []).filter(n => !/^Сделка создана из/.test(n.text || '')),
      [{ sys: true, by: ctx.by || '', at: now, text: 'Объединено со сделкой «' + (d.data.title || '') + '»' + (ctx.by ? '' : ' из WhatsApp («Брокс»)') }]).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const tags = [...new Set((t.tags || []).concat(d.data.tags || []))];
    // Контакты: все из обеих сделок; один и тот же контакт или один и тот же телефон — один раз.
    // Контакт копии с тем же телефоном, что у контакта сделки, не добавляем, но его чат WhatsApp (chat_/wzch_)
    // переносим в этот контакт — иначе следующее сообщение клиента не найдёт сделку и создаст новую.
    // В контакт с другим номером чат не переносим никогда: исходящие ушли бы чужому человеку.
    const cache = {}, contactOf = async id => { if (!id) return null; if (!(id in cache)) cache[id] = await getDoc('contacts', id); return cache[id]; };
    const phoneOf = async id => { const x = await contactOf(id); return x ? normPhone(x.phoneNorm || x.phone) : ''; };
    const tMain = t.contact || d.data.contact || '', have = [tMain].concat(Array.isArray(t.contacts) ? t.contacts : []).filter(Boolean), phones = new Map();
    for (const id of have) { const p = await phoneOf(id); if (p && !phones.has(p)) phones.set(p, id); }
    const extra = (Array.isArray(t.contacts) ? t.contacts : []).filter(id => id && id !== tMain), chatTo = {}, moved = {};
    for (const id of [d.data.contact].concat(Array.isArray(d.data.contacts) ? d.data.contacts : [])) {
      if (!id || have.includes(id)) continue; const p = await phoneOf(id);
      if (p && phones.has(p)) { const src = await contactOf(id); moved[id] = phones.get(p); if (src) chatTo[phones.get(p)] = Object.assign(chatTo[phones.get(p)] || {}, src); continue; }
      have.push(id); extra.push(id); if (p) phones.set(p, id);
    }
    t.contact = tMain; t.contacts = extra; if (!t.company && d.data.company) t.company = d.data.company;
    rows.push({ col: 'deals', id: tid, data: Object.assign({}, t, tags.length ? { tags } : {}, !Number(t.budget) && Number(d.data.budget) ? { budget: d.data.budget } : {}, { updatedAt: now, notes, unread: (Number(t.unread) || 0) + (Number(d.data.unread) || 0),
      lastMsgAt: [t.lastMsgAt, d.data.lastMsgAt].filter(Boolean).sort().pop() || t.lastMsgAt }) });
    // Сообщения остаются за своим клиентом: контакт, который остался в сделке, — он же, слитый по номеру — тот, к кому перенесён чат
    rows.forEach(x => { if (x.col !== 'chat') return; const was = x.data.contact; x.data.contact = was && have.includes(was) ? was : moved[was] || t.contact || was; });
    for (const id of Object.keys(chatTo)) {
      const tc = await contactOf(id), src = chatTo[id]; if (!tc) continue;
      const add = {}; Object.keys(src).filter(k => /^(chat|wzch)_/.test(k)).forEach(k => { if (!tc[k]) add[k] = src[k]; });
      if (Object.keys(add).length) rows.push({ col: 'contacts', id, data: Object.assign({}, tc, add) });
    }
    rows.push({ col: 'merged', id: d.id, data: { deal: d.data, into: tid, at: now } });
    await bulk(rows);
    const del = await sb('/rest/v1/docs?col=eq.deals&id=eq.' + encodeURIComponent(d.id), { method: 'DELETE' });
    if (!del.ok) throw new Error('Не удалось убрать копию ' + d.id + ': ' + del.status);
    out.merged++;
  }
}

// «Неразобранное» первой воронки: у каждой сделки ищем сделки клиента в amoCRM по телефону и считаем сообщения amoCRM,
// которых нет в «Брокс» (ни в этой сделке, ни в той же сделке amoCRM, перенесённой в «Брокс»). Ничего не меняет.
async function unsortedPage(after, lim) {
  const st0 = await getDoc('pipelines', 'main'), stage = st0 && st0.stages && st0.stages[0] ? st0.stages[0].id : 'b01';
  const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->>pipeline=eq.main&data->>stage=eq.' + encodeURIComponent(stage) + (after ? '&id=gt.' + encodeURIComponent(after) : '') + '&order=id&limit=' + lim);
  if (!r.ok) throw new Error('База: ' + (r.body && r.body.message || r.status));
  const deals = Array.isArray(r.body) ? r.body : [];
  const out = { got: deals.length, last: deals.length ? deals[deals.length - 1].id : after, done: deals.length < lim, list: [] };
  const chatOf = async id => { const q = await sb('/rest/v1/docs?col=eq.chat&data->>deal=eq.' + encodeURIComponent(id) + '&select=data->>at,data->>dir,data->>text&limit=3000'); return Array.isArray(q.body) ? q.body : []; };
  for (const d of deals) {
    const c = d.data.contact ? await getDoc('contacts', d.data.contact) : null;
    const phone = c && (c.phoneNorm || normPhone(c.phone) || (String(c.chat_whatsapp || '').replace(/\D/g, '').length <= 12 ? normPhone(c.chat_whatsapp) : ''));
    const row = { id: d.id, at: d.data.createdAt || '', own: await chatOf(d.id).then(x => x.length), phone: !!phone, leads: 0, pairs: [] };
    if (phone) {
      const j = await amo('contacts?with=leads&limit=50&query=' + encodeURIComponent(phone.slice(-10)));
      const phones = x => ((x.custom_fields_values || []).find(y => y.field_code === 'PHONE') || { values: [] }).values.map(v => normPhone(v.value));
      const ids = [...new Set(list(j, 'contacts').filter(x => phones(x).includes(phone)).flatMap(x => ((x._embedded && x._embedded.leads) || []).map(l => l.id)))];
      row.leads = ids.length;
      const leads = ids.length ? list(await amo('leads?limit=250&' + ids.slice(0, 50).map(id => 'filter[id][]=' + id).join('&')), 'leads') : [];
      leads.sort((a, b) => b.updated_at - a.updated_at);
      const mine = await chatOf(d.id);
      for (const l of leads.slice(0, 5)) {
        const items = (await timelineAll(l.id)).filter(x => x && (x.type === 89 || x.type === 90));
        const inBroks = await getDoc('deals', 'a' + l.id), have = mine.concat(inBroks ? await chatOf('a' + l.id) : []);
        const miss = items.filter(x => { const dir = x.type === 89 ? 'in' : 'out', at = iso(x.date_create), t = String(((x.data || {}).message || {}).text || (x.data || {}).text || '').trim();
          return !have.some(h => h.dir === dir && (h.text || '').trim() === t && Math.abs(new Date(h.at) - new Date(at)) < 180000); });
        row.pairs.push({ amo: l.id, pipe: l.pipeline_id, status: l.status_id, inBroks: !!inBroks, amoMsgs: items.length, missing: miss.length,
          lastMiss: miss.length ? iso(Math.max(...miss.map(x => x.date_create))) : '' });
      }
    }
    out.list.push(row);
  }
  return out;
}

// Открытые в «Брокс» сделки из amoCRM: страница по ключу в диапазоне «a…», сверяем с amoCRM и правим расхождения.
async function syncOpenPage(after, lim) {
  const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=gt.' + encodeURIComponent(after || 'a') + '&id=lt.b&data->>stage=not.in.(won,lost,cold)&order=id&limit=' + lim);
  if (!r.ok) throw new Error('База: ' + (r.body && r.body.message || r.status));
  const deals = (Array.isArray(r.body) ? r.body : []).filter(d => /^a\d+$/.test(d.id));
  const out = { got: r.body.length, last: r.body.length ? r.body[r.body.length - 1].id : after, done: r.body.length < lim, fixed: 0, gone: 0, list: [] };
  if (!deals.length) return out;
  const st = (await getDoc('config', 'amo_struct')) || await importStructure(), um = ((await getDoc('config', 'amo_users')) || {}).map || {};
  const names = {}; list(await amo('users?limit=250'), 'users').forEach(x => { names[String(x.id)] = x.name; });
  const leads = {}; for (let i = 0; i < deals.length; i += 200) list(await amo('leads?limit=250&' + deals.slice(i, i + 200).map(d => 'filter[id][]=' + d.id.slice(1)).join('&')), 'leads').forEach(l => { leads['a' + l.id] = l; });
  const rows = [];
  for (const d of deals) {
    const l = leads[d.id]; if (!l) { out.gone++; continue; }
    const stage = st.stageMap[l.status_id] || (l.status_id === 142 ? WON : l.status_id === 143 ? LOST : 's' + l.status_id);
    const pipeline = st.pipeMap[l.pipeline_id] || d.data.pipeline, owner = d.data.dist && d.data.dist.amo ? d.data.owner : um[String(l.responsible_user_id)] || d.data.owner;
    if (d.data.stage === stage && d.data.pipeline === pipeline && d.data.owner === owner) continue;
    out.list.push(d.id + ':' + d.data.pipeline + '/' + d.data.stage + '>' + pipeline + '/' + stage + (d.data.owner !== owner ? ' owner' : ''));
    rows.push({ col: 'deals', id: d.id, data: Object.assign({}, d.data, { pipeline, stage, owner, amoOwner: names[String(l.responsible_user_id)] || d.data.amoOwner || '',
      closedAt: l.closed_at ? iso(l.closed_at) : d.data.closedAt }) });
    out.fixed++;
  }
  if (rows.length) await bulk(rows);
  return out;
}

let FUNNEL_CACHE = null;
module.exports = async (req, res) => {
  // Звено цепочки переноса закреплённого: проверяем подпись вместо входа сотрудника.
  if (req.query && req.query.a === 'pins-chain') {
    const sig = String(req.headers['x-chain'] || ''), want = chainSig();
    if (sig.length !== want.length || !require('crypto').timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return res.status(403).json({ error: 'Нет доступа.' });
    if (!TOKEN) return res.status(400).json({ error: 'Нет AMO_TOKEN.' });
    return pinsChain(req, res);
  }
  if (req.query && req.query.a === 'media-chain') {
    const sig = String(req.headers['x-chain'] || ''), want = chainSig();
    if (sig.length !== want.length || !require('crypto').timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return res.status(403).json({ error: 'Нет доступа.' });
    if (!TOKEN) return res.status(400).json({ error: 'Нет AMO_TOKEN.' });
    return mediaChain(req, res, String(req.query.run || ''));
  }
  // Раз в минуту из Supabase: если цепочка переноса оборвалась (пачки нет дольше 75 с), запускаем следующую.
  if (req.query && req.query.a === 'pins-cron') {
    const k = String(req.query.k || ''), want = cronToken();
    if (k.length !== want.length || !require('crypto').timingSafeEqual(Buffer.from(k), Buffer.from(want))) return res.status(403).json({ error: 'Нет доступа.' });
    const m = TOKEN ? (await getDoc('config', 'amo_media')) || {} : {};
    if (m.run && !m.stop && !m.done) {
      // копирование файлов amoCRM: если порции нет дольше 75 с — продолжаем отсюда
      const lm = Math.max(new Date(m.at || 0).getTime(), new Date(m.lockAt || 0).getTime(), new Date(m.startedAt || 0).getTime());
      if (Date.now() - lm >= 75000) return mediaChain(req, res, m.run);
    }
    const p = (await getDoc('config', 'amo_pins')) || {};
    if (!TOKEN || !p.run || p.stop || p.done) return res.json(TOKEN ? Object.assign({ ok: true, idle: true }, { fill: await fillStep() }) : { ok: true, idle: true });
    const last = Math.max(new Date(p.at || 0).getTime(), new Date(p.lockAt || 0).getTime(), new Date(p.startedAt || 0).getTime());
    if (Date.now() - last < 75000) return res.json({ ok: true, fresh: true });
    req.query.run = p.run; return pinsChain(req, res);
  }
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const user = await caller(req);
  if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
  const me = await getDoc('members', user.id);
  // Закреплённое и переписка из amoCRM для одной сделки — любому, кто видит сделку (проверяем его же правами)
  // amoCRM больше не используем: подтягивание переписки и закреплённого при открытии сделки выключено
  if (req.query && req.query.a === 'deal-sync') return res.json({ ok: true, off: true });
  if (req.query && req.query.a === 'deal-sync-old') {
    if (!TOKEN) return res.json({ ok: false, error: 'нет AMO_TOKEN' });
    const id = String(req.query.deal || ''); if (!/^a\d+$/.test(id)) return res.status(400).json({ error: 'Не сделка из amoCRM' });
    const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const vr = await fetch(URL_ + '/rest/v1/docs?col=eq.deals&id=eq.' + encodeURIComponent(id) + '&select=id', { headers: { apikey: ANON, Authorization: 'Bearer ' + tok } }).then(r => r.json()).catch(() => []);
    if (!Array.isArray(vr) || !vr.length) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
    try {
      const items = await timelineAll(id.slice(1)), pins = items.filter(x => x && x.pinned), chats = items.filter(x => x && (x.type === 89 || x.type === 90)); chats.chats = items.chats;
      const n = await savePins(id, pins), m = chats.length ? await saveChats(id, chats) : 0;
      return res.json({ ok: true, pins: n, msgs: m });
    } catch (e) { return res.json({ ok: false, error: e.message }); }
  }
  // Аналитика воронки по заявкам периода: руководитель и те, кому открыта аналитика, видят всех, остальные — только свои сделки
  if (req.query && req.query.a === 'funnel') {
    if (!me || me.blocked) return res.status(403).json({ error: 'Нет доступа.' });
    const from = String(req.query.from || ''), to = String(req.query.to || ''), home = String(req.query.pipe || 'main');
    if (!/^\d{4}-\d\d-\d\dT/.test(from) || !/^\d{4}-\d\d-\d\dT/.test(to) || to <= from) return res.status(400).json({ error: 'Неверный период' });
    if (new Date(to) - new Date(from) > 93 * 864e5) return res.status(400).json({ error: 'Выберите период до 3 месяцев' });
    const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const all = isAdmin(me) || await fetch(URL_ + '/rest/v1/rpc/can_reports', { method: 'POST', headers: { apikey: ANON, Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).then(v => v === true).catch(() => false);
    let owner = all ? String(req.query.owner || '') : user.id;
    const key = [from, to, home, owner, req.query.lite === '1', req.query.paid === '1'].join('|'); FUNNEL_CACHE = FUNNEL_CACHE || new Map();
    const hit = FUNNEL_CACHE.get(key); if (hit && Date.now() - hit.at < 180000 && req.query.fresh !== '1') return res.json(Object.assign({ all, cached: true }, hit.v));
    try {
      const F = require('./_funnel'); const v = await F.funnel(F.serverSrc(sb), { from, to, home, owner, lite: req.query.lite === '1', paid: req.query.paid === '1' });
      FUNNEL_CACHE.set(key, { at: Date.now(), v }); if (FUNNEL_CACHE.size > 40) FUNNEL_CACHE.delete(FUNNEL_CACHE.keys().next().value);
      return res.json(Object.assign({ all }, v));
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }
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
              const fl = (lj && lj._embedded && lj._embedded.files) || [];
              meta = fl.find(x => x.uuid === att.id) || fl.find(x => x.name === att.name || x.name === att.file_name) || null;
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
    if (a === 'pins-start') {
      // Запуск или продолжение переноса закреплённого (fresh=1 — заново с самых новых сделок).
      await ensureFilesBucket();
      const old = (await getDoc('config', 'amo_pins')) || {}, fresh = req.query.fresh === '1' || old.done;
      const p = fresh ? { after: 0, scanned: 0, deals: 0, notes: 0, msgs: 0 } : Object.assign({}, old, { after: Number(old.after) || 0 });
      Object.assign(p, { run: require('crypto').randomBytes(8).toString('hex'), stop: false, done: false, err: '', fails: 0, lockAt: '', startedAt: new Date().toISOString() });
      if (req.query.slow === '1') p.slow = true; else if (req.query.slow === '0') p.slow = false;
      if (req.query.pipes) p.pipeQ = String(req.query.pipes).split(',').map(x => { const [pipe, page] = x.split(':').map(Number); return { pipe, page: page || 1 }; }).filter(x => x.pipe);
      await putDoc('config', 'amo_pins', p);
      await nextLink(req, p.run);
      return res.json({ ok: true, run: p.run });
    }
    if (a === 'pins-tick') {
      // Если цепочка оборвалась (пачки нет дольше 75 с), запускаем следующую пачку отсюда.
      const p = (await getDoc('config', 'amo_pins')) || {};
      if (!p.run || p.stop || p.done) return res.json({ ok: true, idle: true });
      const last = Math.max(new Date(p.at || 0).getTime(), new Date(p.lockAt || 0).getTime(), new Date(p.startedAt || 0).getTime());
      if (Date.now() - last < 20000) return res.json({ ok: true, fresh: true });
      req.query.run = p.run; return pinsChain(req, res);
    }
    if (a === 'pins-cronsetup') {
      // Расписание в Supabase; адрес с подписью не уходит в браузер
      const r = await sb('/rest/v1/rpc/amo_cron_setup', { method: 'POST', body: JSON.stringify({ p_url: 'https://' + req.headers.host + '/api/amo?a=pins-cron&k=' + cronToken() }) });
      if (r.ok) { const p = (await getDoc('config', 'amo_pins')) || {}; await putDoc('config', 'amo_pins', Object.assign({}, p, { cron: true })); }
      return res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true } : { error: 'Supabase не принял расписание: ' + JSON.stringify(r.body).slice(0, 200) });
    }
    if (a === 'media-start') {
      // Запуск копирования файлов amoCRM на сервере (after — с какого сообщения продолжать; fresh=1 — с начала)
      const b = body(req), old = (await getDoc('config', 'amo_media')) || {};
      const p = req.query.fresh === '1' ? {} : Object.assign({}, old);
      if (b.after) p.after = String(b.after);
      Object.assign(p, { run: require('crypto').randomBytes(8).toString('hex'), stop: false, done: false, err: '', fails: 0, lockAt: '', startedAt: new Date().toISOString() });
      await putDoc('config', 'amo_media', p);
      await mediaNext(req, p.run);
      return res.json({ ok: true, run: p.run, after: p.after || '' });
    }
    if (a === 'media-status') return res.json({ ok: true, media: (await getDoc('config', 'amo_media')) || {} });
    if (a === 'media-stop') {
      const p = (await getDoc('config', 'amo_media')) || {};
      await putDoc('config', 'amo_media', Object.assign({}, p, { stop: true }));
      return res.json({ ok: true });
    }
    if (a === 'pins-stop') {
      const p = (await getDoc('config', 'amo_pins')) || {};
      await putDoc('config', 'amo_pins', Object.assign({}, p, { stop: true }));
      return res.json({ ok: true });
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

    if (a === 'import-new') {
      const st = (await getDoc('config', 'amo_struct')) || await importStructure();
      const df = ((await getDoc('config', 'dealfields')) || {}).list || [];
      st.lostField = (df.find(x => norm(x.name) === 'причина отказа') || {}).id || '';
      const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
      const u = list(await amo('users?limit=250'), 'users'); const names = {}; u.forEach(x => { names[String(x.id)] = x.name; });
      const from = Number(req.query.from) || 1796410800, page = Math.max(1, Number(req.query.page) || 1);
      const got = list(await amo('leads?limit=40&page=' + page + '&order[id]=asc&with=contacts&filter[created_at][from]=' + from), 'leads');
      if (!got.length) return res.json({ ok: true, page, got: 0, done: true });
      return res.json(Object.assign({ ok: true, page, got: got.length, done: got.length < 40 }, await importFresh(got, st, um, names)));
    }
    if (a === 'field-merge') {
      // Заменить вариант поля сделки во всех сделках (from → to) и убрать from из списка вариантов; dry=1 — только посчитать
      const field = String(req.query.field || ''), from = String(req.query.from || ''), to = String(req.query.to || ''), dry = req.query.dry === '1';
      if (!/^f_[a-z0-9_]+$/i.test(field) || !from || !to) return res.status(400).json({ error: 'Нужны field, from, to' });
      const rows = []; let after = '', seen = 0;
      for (;;) {
        const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&order=id&limit=1000' + (after ? '&id=gt.' + encodeURIComponent(after) : '') + '&data->f->>' + field + '=eq.' + encodeURIComponent(from));
        if (!r.ok) throw new Error('База: ' + r.status);
        const b = Array.isArray(r.body) ? r.body : []; seen += b.length;
        b.forEach(x => rows.push({ col: 'deals', id: x.id, data: Object.assign({}, x.data, { f: Object.assign({}, x.data.f, { [field]: to }) }) }));
        if (b.length < 1000) break; after = b[b.length - 1].id;
      }
      const cfg = (await getDoc('config', 'dealfields')) || {}, list = Array.isArray(cfg.list) ? cfg.list : [], fd = list.find(x => x.id === field);
      const hadOpt = !!(fd && Array.isArray(fd.options) && fd.options.includes(from));
      if (!dry) {
        if (rows.length) await bulk(rows);
        if (hadOpt) { fd.options = fd.options.filter(o => o !== from); if (!fd.options.includes(to)) fd.options.push(to); await putDoc('config', 'dealfields', Object.assign({}, cfg, { list })); }
      }
      return res.json({ ok: true, dry, deals: seen, option: hadOpt });
    }
    if (a === 'events-deal') {
      const id = String(req.query.deal || '').replace(/^a/, ''); if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Нужен номер сделки amoCRM' });
      return res.json(Object.assign({ ok: true }, await evDeal(id)));
    }
    if (a === 'timeline-peek') {
      // Разбор ленты одной сделки amoCRM (только чтение): какие виды записей есть, по 2 образца каждого, и события v4 без фильтра видов
      const id = String(req.query.deal || '').replace(/^a/, ''); if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Нужен номер сделки amoCRM' });
      const items = await timelineAll(id), types = {};
      items.forEach(x => { const k = String(x.type) + (x.data && x.data.event_type ? ':' + x.data.event_type : ''); (types[k] = types[k] || { n: 0, sample: [] }).n++; if (types[k].sample.length < 2) types[k].sample.push(JSON.stringify(x).slice(0, 700)); });
      const ev = list(await amo('events?limit=100&filter[entity][]=lead&filter[entity_id][]=' + id), 'events');
      return res.json({ ok: true, timeline: items.length, types, events: ev.length, evTypes: ev.reduce((m, e) => (m[e.type] = (m[e.type] || 0) + 1, m), {}), evOldest: ev.length ? iso(Math.min(...ev.map(e => e.created_at))) : '' });
    }
    if (a === 'events-run') return res.json(Object.assign({ ok: true }, await evRun(req.query.fresh === '1')));
    if (a === 'phones-sync') {
      // Все телефоны контактов из amoCRM: несколько страниц по 250 за вызов (не дольше ~40 с); next — с какой страницы продолжать
      const t0 = Date.now(), pages = []; let page = Math.max(1, Number(req.query.page) || 1);
      for (let i = 0; i < 8 && Date.now() - t0 < 40000; i++, page++) { const x = await phonesPage(page); pages.push(x); if (x.done) break; }
      const sum = k => pages.reduce((s, x) => s + (x[k] || 0), 0), last = pages[pages.length - 1];
      return res.json({ ok: true, next: last.done ? 0 : page, done: !!last.done, pages: pages.length, got: sum('got'), multi: sum('multi'), updated: sum('updated'), same: sum('same'), missing: sum('missing'), index: sum('index') });
    }
    if (a === 'unsorted') return res.json(Object.assign({ ok: true }, await unsortedPage(String(req.query.after || ''), Math.min(10, Number(req.query.limit) || 6))));
    if (a === 'merge-deals') {
      // Из «Поиска дублей»: сделки ids сливаются в keep, копии уходят в резерв (col='merged')
      const b = body(req), keep = String(b.keep || ''), ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(x => x && x !== keep).slice(0, 20);
      const t = keep ? await getDoc('deals', keep) : null;
      if (!t) return res.status(404).json({ error: 'Сделка, которую оставляем, не найдена. Обновите страницу.' });
      const out = { merged: 0, imported: 0, noamo: 0, skipped: 0, list: [] }, ctx = { by: user.id };
      for (const id of ids) {
        const dd = await getDoc('deals', id); if (!dd) { out.skipped++; continue; }
        await mergeInto({ id, data: dd }, dd.contact ? await getDoc('contacts', dd.contact) : null, null, { id: keep }, out, false, ctx);
      }
      return res.json(Object.assign({ ok: true }, out));
    }
    if (a === 'merge-pairs') {
      // Только копии, что всё ещё лежат в первом этапе первой воронки: сделку, которую уже взяли в работу, не трогаем
      const st0 = await getDoc('pipelines', 'main'), first = st0 && st0.stages && st0.stages[0] ? st0.stages[0].id : 'b01';
      const out = { merged: 0, imported: 0, noamo: 0, skipped: 0, list: [] }, ctx = {};
      for (const pair of String(req.query.ids || '').split(',').filter(Boolean).slice(0, 4)) {
        const [bid, aid] = pair.split(':'); const dd = bid && /^\d+$/.test(aid || '') ? await getDoc('deals', bid) : null;
        if (!dd || dd.pipeline !== 'main' || dd.stage !== first || /^a\d+$/.test(bid)) { out.skipped++; continue; }
        await mergeInto({ id: bid, data: dd }, dd.contact ? await getDoc('contacts', dd.contact) : null, { id: Number(aid) }, null, out, req.query.dry === '1', ctx);
      }
      return res.json(Object.assign({ ok: true }, out));
    }
    if (a === 'fix-media') {
      // Фото и файлы сообщений, перенесённых из amoCRM, лежат на диске amoCRM (drive-b.amocrm.ru), а по открытой ссылке он их уже не отдаёт (404).
      // Скачиваем файл с токеном amoCRM, кладём в своё хранилище chatfiles и меняем ссылку в сообщении. По частям: deal — одна сделка,
      // иначе обход всех сообщений по id (after — с какого продолжать). check — сначала проверить открытую ссылку и не трогать рабочие.
      return res.json(Object.assign({ ok: true }, await mediaBatch(body(req), Date.now() + 45000)));
    }
    if (a === 'chat-gap') {
      // Сообщения WhatsApp за время простоя «Брокс» (сайт не принимал вебхуки Wazzup): берём их из amoCRM, куда Wazzup пишет переписку,
      // и кладём в сделку клиента «Брокс» (по номеру сделки amoCRM или по телефону клиента). Уже имеющиеся не дублируются. dry — только посчитать.
      const b = body(req), from = Math.floor(new Date(b.from) / 1000), to = Math.floor(new Date(b.to) / 1000), dry = !!b.dry;
      if (!from || !to || to <= from || to - from > 6 * 3600) return res.status(400).json({ error: 'Нужен период до 6 часов (from, to).' });
      const leads = new Map(), contacts = new Set();
      // фильтру видов amoCRM не доверяем (см. выше): берём все события периода и отбираем сообщения сами
      let evN = 0;
      for (let p = 1; p < 60; p++) {
        const ev = list(await amo('events?limit=100&page=' + p + '&filter[created_at][from]=' + from + '&filter[created_at][to]=' + to), 'events'); evN += ev.length;
        ev.filter(e => /chat_message/.test(e.type || '')).forEach(e => { if (e.entity_type === 'lead') leads.set(String(e.entity_id), 1); else if (e.entity_type === 'contact') contacts.add(String(e.entity_id)); });
        if (ev.length < 100) break;
      }
      // Чаты только у контакта: берём последнюю сделку этого контакта в amoCRM
      for (const cid of contacts) { const c = await amo('contacts/' + cid + '?with=leads').catch(() => null); const ls = (c && c._embedded && c._embedded.leads) || []; if (ls.length) leads.set(String(Math.max(...ls.map(x => x.id))), 1); }
      const out = { events: evN, leads: leads.size, saved: 0, deals: [], nodeal: [] };
      for (const lid of leads.keys()) {
        let target = (await getDoc('deals', 'a' + lid)) ? 'a' + lid : '';
        let phone = '';
        if (!target) {
          const l = await amo('leads/' + lid + '?with=contacts').catch(() => null), cs = (l && l._embedded && l._embedded.contacts) || [];
          for (const c of cs) { const cc = await amo('contacts/' + c.id).catch(() => null); const f = ((cc && cc.custom_fields_values) || []).find(x => x.field_code === 'PHONE'); phone = normPhone(f && f.values && f.values[0] && f.values[0].value); if (phone) break; }
          const p = phone ? await phoneDeals(phone).catch(() => null) : null; if (p && p.open) target = p.open.id;
        }
        if (!target) { out.nodeal.push({ lead: lid, phone: phone ? phone.slice(0, 4) + '…' + phone.slice(-2) : '' }); continue; }
        const items = await timelineAll(lid), chats = items.filter(x => x && (x.type === 89 || x.type === 90) && Number(x.date_create) >= from - 60 && Number(x.date_create) <= to + 60); chats.chats = items.chats;
        const n = dry ? chats.length : (chats.length ? await saveChats(target, chats, null, true) : 0);
        out.saved += n; out.deals.push({ lead: lid, deal: target, msgs: chats.length, saved: dry ? null : n });
      }
      return res.json(Object.assign({ ok: true, dry }, out));
    }
    if (a === 'merge-into') {
      // Копии из amoCRM (a…) слить в основные сделки клиента «Брокс»: pairs [[копия, основная], …]; dry — только проверить.
      // Остаются основная сделка, её этап и ответственный; переписка, задачи, примечания и контакты копии переходят в неё, копия — в архив merged.
      const b = body(req), pairs = (Array.isArray(b.pairs) ? b.pairs : []).slice(0, 30), out = { merged: 0, list: [], skipped: [] }, ctx = { by: user.id };
      let st = (await getDoc('config', 'leaddist_state')) || {}, stCh = false;
      for (const [cid, tid] of pairs) {
        const d = /^a\d+$/.test(String(cid)) ? await getDoc('deals', String(cid)) : null, t = tid && !/^a\d+$/.test(String(tid)) ? await getDoc('deals', String(tid)) : null;
        if (!d || !t || cid === tid) { out.skipped.push(cid + '>' + tid); continue; }
        if (b.dry) { out.list.push(cid + '>' + tid); continue; }
        // раздача копии сегодня засчиталась менеджеру — возвращаем, чтобы распределение оставалось ровным
        if (d.dist && d.dist.amo && st.day === d.dist.day && st.day === kzDay() && st.cnt && Number(st.cnt[d.owner]) > 0) { st.cnt[d.owner]--; stCh = true; }
        await mergeInto({ id: String(cid), data: d }, d.contact ? await getDoc('contacts', d.contact) : null, null, { id: String(tid) }, out, false, ctx);
      }
      if (stCh) await putDoc('config', 'leaddist_state', st);
      return res.json(Object.assign({ ok: true }, out));
    }
    if (a === 'dist-amo') {
      // Раздать уже перенесённые заявки из amoCRM, что лежат в этапе заявок «Brocs» на сотруднике не из распределения
      const cfg = await getDoc('config', 'leaddist'); if (!cfg || !cfg.on) return res.status(400).json({ error: 'Распределение заявок выключено.' });
      const inList = new Set((cfg.list || []).map(x => x.id));
      const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data->>owner,data->dist&data->>pipeline=eq.main&data->>stage=eq.' + encodeURIComponent(cfg.stage || 'b02') + '&limit=1000');
      const ids = (Array.isArray(r.body) ? r.body : []).filter(x => /^a\d+$/.test(x.id) && !x.dist && !inList.has(x.owner)).map(x => x.id);
      if (req.query.dry === '1') return res.json({ ok: true, found: ids.length, ids });
      return res.json({ ok: true, found: ids.length, given: await distFresh(ids) });
    }
    if (a === 'chats-fill') {
      const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 5), out = [];
      for (const pair of ids) {
        const id = Number(pair.split(':')[0]), copy = pair.split(':')[1] || ''; if (!id) continue;
        if (!(await getDoc('deals', 'a' + id))) {
          const st = (await getDoc('config', 'amo_struct')) || await importStructure(), um = ((await getDoc('config', 'amo_users')) || {}).map || {}, names = {};
          list(await amo('users?limit=250'), 'users').forEach(x => { names[String(x.id)] = x.name; });
          await importLeads('filter[id][]=' + id, st, { map: um, names });
        }
        const items = await timelineAll(id), chats = items.filter(x => x && (x.type === 89 || x.type === 90)); chats.chats = items.chats;
        out.push({ id, msgs: chats.length, saved: chats.length && (await getDoc('deals', 'a' + id)) ? await saveChats('a' + id, chats, copy ? [copy] : []) : 0 });
      }
      return res.json({ ok: true, list: out });
    }
    if (a === 'sync-open') return res.json(Object.assign({ ok: true }, await syncOpenPage(String(req.query.after || ''), 200)));
    if (a === 'merge-dups') {
      // Страница по 8 сделок «Брокс» (не из amoCRM) в открытых этапах; dry=1 — только показать пары
      return res.json(Object.assign({ ok: true }, await mergeDupsPage(String(req.query.after || ''), 8, req.query.dry === '1')));
    }
    if (a === 'fill-start' || a === 'fill-stop' || a === 'fill-status') {
      // Сверка с amoCRM: запустить полный проход заново, остановить, узнать ход
      const c = (await getDoc('config', 'amo_fill')) || {};
      if (a === 'fill-start') await putDoc('config', 'amo_fill', Object.assign({}, c, { on: true, mode: 'full', passAt: '', page: 1, tot: {}, waitUntil: '', lockAt: '', err: '' }));
      if (a === 'fill-stop') await putDoc('config', 'amo_fill', Object.assign({}, c, { on: false }));
      const total = (((await getDoc('config', 'amo_scan')) || {}).counts || {}).leads || 0;
      return res.json(Object.assign({ ok: true, total }, (await getDoc('config', 'amo_fill')) || {}));
    }
    if (a === 'fill-page') {
      // Одна страница сверки вручную (проверка): page, from
      return res.json(Object.assign({ ok: true }, await resyncPage(Number(req.query.from) || 1, Math.max(1, Number(req.query.page) || 1), Math.min(50, Number(req.query.limit) || 50), false, true)));
    }
    if (a === 'resync') {
      // Изменения в amoCRM после переноса: сделки, изменённые с from (по умолчанию — конец переноса), страница по 50.
      const from = Number(req.query.from) || 1796564953, page = Math.max(1, Number(req.query.page) || 1);
      return res.json(Object.assign({ ok: true, page }, await resyncPage(from, page, 50, req.query.force === '1')));
    }
    if (a === 'tasks-sync') {
      const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
      const u = list(await amo('users?limit=250'), 'users'); const names = {}; u.forEach(x => { names[String(x.id)] = x.name; });
      const own = id => um[String(id)] || '';
      const mode = req.query.mode === 'changed' ? 'changed' : 'open', page = Math.max(1, Number(req.query.page) || 1);
      const q = mode === 'open' ? 'filter[is_completed]=0' : 'filter[updated_at][from]=' + (Number(req.query.from) || 1796410800);
      const tasks = list(await amo('tasks?limit=250&page=' + page + '&order[id]=asc&' + q), 'tasks');
      if (!tasks.length) return res.json({ ok: true, mode, page, got: 0, done: true });
      const ids = tasks.map(t => 'at' + t.id);
      const ex = await sb('/rest/v1/docs?col=eq.tasks&select=id,updated_at,data->>done&id=in.(' + ids.join(',') + ')');
      const doneHere = new Set((Array.isArray(ex.body) ? ex.body : []).filter(x => x.done === 'true').map(x => x.id)), had = new Set((Array.isArray(ex.body) ? ex.body : []).map(x => x.id)), updHere = {}; (Array.isArray(ex.body) ? ex.body : []).forEach(x => { updHere[x.id] = new Date(x.updated_at).getTime(); });
      const TT = Object.assign({ 1: 'Связаться', 2: 'Встреча' }, await taskTypes()), rows = [], unmapped = {};
      for (const t of tasks) {
        const id = 'at' + t.id;
        if (doneHere.has(id) && !t.is_completed) continue; // в «Брокс» уже выполнили
        if (req.query.force !== '1' && had.has(id) && updHere[id] >= t.updated_at * 1000) continue; // в «Брокс» свежее — не трогаем
        const link = t.entity_type === 'leads' ? { deal: 'a' + t.entity_id } : t.entity_type === 'contacts' ? { contact: 'ac' + t.entity_id } : t.entity_type === 'companies' ? { company: 'aco' + t.entity_id } : {};
        const owner = own(t.responsible_user_id); if (!owner) unmapped[names[String(t.responsible_user_id)] || t.responsible_user_id] = (unmapped[names[String(t.responsible_user_id)] || t.responsible_user_id] || 0) + 1;
        rows.push({ col: 'tasks', id, data: Object.assign({ text: (t.text || 'Задача') + (t.result && t.result.text ? ' — ' + t.result.text : ''), type: TT[t.task_type_id] || 'Дело',
          due: iso(t.complete_till), owner, amoOwner: names[String(t.responsible_user_id)] || '', done: !!t.is_completed, createdAt: iso(t.created_at), by: own(t.created_by), amoId: t.id }, link) });
      }
      if (rows.length) await bulk(rows);
      return res.json({ ok: true, mode, page, got: tasks.length, saved: rows.length, added: rows.filter(r => !had.has(r.id)).length, unmapped, done: tasks.length < 250 });
    }
    if (a === 'phone-hunt') {
      const ids = String(req.query.ids || '').split(',').filter(x => /^a[0-9]+$/.test(x)).slice(0, 10), dry = req.query.dry === '1';
      const ours = new Set(((await ourLines().catch(() => [])) || []).map(x => normPhone(x)).filter(Boolean));
      const out = [];
      for (const id of ids) {
        const d = await getDoc('deals', id); if (!d) { out.push({ id, err: 'нет сделки' }); continue; }
        let items; try { items = await timelineAll(id.slice(1)); } catch (e) { out.push({ id, err: e.message }); continue; }
        const inc = items.filter(x => x && x.type === 89), found = {}, where = {};
        // ищем номер в источнике чата и во входящих сообщениях: структура у интеграций разная, поэтому просматриваем всё текстом
        const scan = (obj, tag) => { const txt = JSON.stringify(obj || {}); (txt.match(/(?:\+?7|8)[ \-()]*\d{3}[ \-()]*\d{3}[ \-]*\d{2}[ \-]*\d{2}/g) || []).forEach(m => { const p = normPhone(m); if (p && p.length === 11 && !ours.has(p)) { found[p] = (found[p] || 0) + 1; where[p] = where[p] || tag; } }); };
        Object.values(items.chats || {}).forEach(c => scan(c, 'chat'));
        // заявка из «Неразобранного»: в metadata бывает номер клиента
        const uids = [...new Set(Object.values(items.chats || {}).map(c => c && c.unsorted_uid).filter(Boolean))];
        for (const u of uids.slice(0, 2)) { const ur = await amo('leads/unsorted/' + u).catch(() => null); if (ur) scan(ur, 'unsorted'); }
        const shape = o => o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).slice(0, 12).map(([k, v]) => [k, v && typeof v === 'object' ? shape(v) : typeof v === 'string' ? 's' + v.length + (/^[+0-9 ()-]{10,}$/.test(v) ? 'P' : '') : typeof v])) : typeof o;
        inc.forEach(x => scan(x.data && (x.data.author || x.data.contact || x.data.source || x.data), 'msg'));
        const best = Object.keys(found).sort((p, q) => found[q] - found[p])[0] || '';
        const keys = [...new Set(Object.values(items.chats || {}).flatMap(c => Object.keys(c || {})))].slice(0, 30);
        const origins = [...new Set(Object.values(items.chats || {}).flatMap(c => Object.values((c && c.contacts) || {}).map(x => (x && x.origin || '') + '|' + (x && x.origin_title || '') + '|' + (x && x.source_name || ''))))];
        const row = { id, origins, uids: uids.length, shape: req.query.shape === '1' ? shape(Object.values(items.chats || {})[0]) : undefined, inc: inc.length, phones: Object.keys(found).length, best: best ? best.slice(0, 4) + '…' + best.slice(-2) : '', where: where[best] || '', chatKeys: keys };
        if (best && !dry) {
          const cid = d.contact; const cur = cid ? await getDoc('contacts', cid) : null;
          if (cur) { await putDoc('contacts', cid, Object.assign({}, cur, { phone: '+' + best, phoneNorm: best })); row.saved = 'contact'; }
          else { const nid = 'ph' + best; const ex = await getDoc('contacts', nid);
            await putDoc('contacts', nid, Object.assign({ name: (inc[0] && inc[0].data && inc[0].data.author && inc[0].data.author.name) || '+' + best, owner: d.owner || '', createdAt: new Date().toISOString() }, ex || {}, { phone: '+' + best, phoneNorm: best }));
            await putDoc('deals', id, Object.assign({}, d, { contact: nid })); row.saved = 'new'; }
        }
        out.push(row);
      }
      return res.json({ ok: true, out });
    }
    if (a === 'fix-contacts') {
      const ids = String(req.query.ids || '').split(',').filter(x => /^a[0-9]+$/.test(x)).slice(0, 50);
      if (!ids.length) return res.json({ ok: true, got: 0 });
      const leads = list(await amo('leads?with=contacts&' + ids.map(id => 'filter[id][]=' + id.slice(1)).join('&') + '&limit=50'), 'leads');
      const cids = [...new Set(leads.flatMap(l => ((l._embedded && l._embedded.contacts) || []).map(c => c.id)))];
      const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
      const cs = cids.length ? await all('contacts?with=companies&' + cids.map(id => 'filter[id][]=' + id).join('&'), 'contacts', 2) : [];
      const byC = {}; cs.forEach(c => { byC[c.id] = contactRow(c, id => um[String(id)] || '', () => ''); });
      const ex = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=in.(' + ids.join(',') + ')');
      const deals = {}; (Array.isArray(ex.body) ? ex.body : []).forEach(x => { deals[x.id] = x.data; });
      const rows = [], out = { got: leads.length, contacts: cs.length, withPhone: 0, dealsFixed: 0, noContactInAmo: 0 };
      for (const l of leads) {
        const d = deals['a' + l.id]; if (!d) continue;
        const lc = (l._embedded && l._embedded.contacts) || []; if (!lc.length) { out.noContactInAmo++; continue; }
        const main = lc.find(c => c.is_main) || lc[0], mainId = 'ac' + main.id;
        for (const c of lc) { const r = byC[c.id]; if (!r) continue; const cur = await getDoc('contacts', r.id);
          // текущие поля (чаты, ответственный) сохраняем, имя и телефон — из amoCRM, если там есть
          const data = Object.assign({}, r.data, cur || {}); if (r.data.phone) { data.phone = r.data.phone; data.phoneNorm = r.data.phoneNorm; out.withPhone++; } if (!cur || !cur.name) data.name = r.data.name;
          rows.push({ col: 'contacts', id: r.id, data }); }
        const extra = lc.map(c => 'ac' + c.id).filter(id => id !== (d.contact || mainId)), have = Array.isArray(d.contacts) ? d.contacts : [];
        const nd = Object.assign({}, d, { contact: d.contact || mainId, contacts: have.concat(extra.filter(id => !have.includes(id))) });
        if (nd.contact !== d.contact || nd.contacts.length !== have.length) { rows.push({ col: 'deals', id: 'a' + l.id, data: nd }); out.dealsFixed++; }
      }
      const uniq = Object.values(Object.fromEntries(rows.map(r => [r.col + '|' + r.id, r])));
      if (uniq.length) await bulk(uniq);
      return res.json(Object.assign({ ok: true }, out));
    }
    if (a === 'bots-import') {
      // Боты amoCRM → «Брокс». Триггеры (к каким этапам привязаны) не переносим — их подключают в «Воронки».
      const r = await fetch('https://' + DOMAIN + '/ajax/v4/bots?limit=250&with=text', { headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'XMLHttpRequest' } });
      if (!r.ok) return res.status(400).json({ error: 'amoCRM не отдал ботов: ' + r.status });
      const j = await r.json().catch(() => ({})), items = (j._embedded && j._embedded.items) || [];
      const st = (await getDoc('config', 'amo_struct')) || {}, stageMap = st.stageMap || {}, pipeMap = st.pipeMap || {};
      const TT = Object.assign({ 1: 'Связаться', 2: 'Встреча' }, await taskTypes().catch(() => ({})));
      const bots = [], skipped = [];
      for (const b of items) {
        let p = {}; try { p = typeof b.text === 'string' ? JSON.parse(b.text) : (b.text || {}); } catch (e) { skipped.push(b.name); continue; }
        const blocks = {}, keys = Object.keys(p).filter(k => /^\d+$/.test(k)).sort((x, y) => x - y);
        if (!keys.length) { skipped.push(b.name); continue; }
        const head = k => 'b' + k;
        for (const k of keys) {
          const stp = p[k] || {}, chain = []; let gotoNext = '';
          for (const q of (stp.question || [])) {
            const pr = q.params || {};
            if (q.handler === 'send_external_message') { const m = pr.message || {}; const btns = (Array.isArray(m.buttons) ? m.buttons : []).map(x => typeof x === 'string' ? x : (x && (x.text || x.value)) || '').filter(Boolean);
              const att = (Array.isArray(m.attachments) ? m.attachments : []).map(x => x && (x.link || x.url || x.name)).filter(Boolean);
              chain.push({ type: 'msg', text: String(m.text || '') + (att.length ? '\n' + att.join('\n') : ''), buttons: btns }); }
            else if (q.handler === 'show') chain.push({ type: 'msg', text: String(pr.value || ''), buttons: [] });
            else if (q.handler === 'send_internal') chain.push({ type: 'note', text: '🔔 Сотруднику: ' + String(pr.message || '') });
            else if (q.handler === 'action' && pr.name === 'change_status') { const v = pr.params || {}, ps = stageMap[v.value] || (v.value === 142 ? 'won' : v.value === 143 ? 'lost' : ''), pp = pipeMap[v.pipeline_id] || 'main';
              chain.push(ps ? { type: 'stage', to: pp + '|' + ps } : { type: 'note', text: 'Смена этапа (этап не найден в «Брокс»)' }); }
            else if (q.handler === 'action') chain.push({ type: 'note', text: 'Действие amoCRM «' + (pr.name || '') + '» (не переносится)' });
            else if (q.handler === 'trigger') { const t = pr.trigger || {}, ss = t.settings || {};
              if (t.action === 'create_task') { const mins = (Number(ss['deadline-days']) || 0) * 1440 + (Number(ss['deadline-hours']) || 0) * 60 + (Number(ss['deadline-minutes']) || 0);
                chain.push({ type: 'task', ttype: ss.task_type_name || TT[ss.task_type] || 'Связаться', text: String(ss.task_text || ''), owner: 'deal', due: '', dueMin: mins }); }
              else chain.push({ type: 'note', text: 'Действие amoCRM «' + (t.action || '') + '» (не переносится)' }); }
            else if (q.handler === 'waits') { const conds = [];
              for (const c of (pr.conditions || [])) { const e = c.event || {}, to = c.action && c.action.step != null ? head(c.action.step) : '';
                if (e.source === 'timer') conds.push({ t: 'timer', m: Math.round((Number(e.delay) || 0) / 60), next: to });
                else if (e.source === 'message') conds.push({ t: 'reply', next: to }); }
              chain.push({ type: 'wait', conds }); }
            else if (q.handler === 'goto') gotoNext = pr.step != null ? head(pr.step) : '';
            else if (q.handler === 'conditions') { const first = ((pr.conditions || [])[0] || {}), to = first.result && first.result[0] && first.result[0].params && first.result[0].params.step;
              chain.push({ type: 'note', text: 'Условие amoCRM по полям (перенесено упрощённо)' }); if (to != null) gotoNext = head(to); }
          }
          // ответ клиента на кнопки (answer → buttons): прерыватель с ветками по тексту кнопки и «иначе»
          const ans = (stp.answer || []).find(x => x.handler === 'buttons');
          if (ans) { const conds = [];
            for (const o of (ans.params || [])) { const g = (o.params || []).find(x => x.handler === 'goto'), to = g && g.params && g.params.step != null ? head(g.params.step) : '';
              if (o.type === 'else') conds.push({ t: 'reply', next: to }); else [o.value].concat(o.synonyms || []).filter(Boolean).forEach(v => conds.push({ t: 'text', v: String(v), next: to })); }
            // «иначе» — последним, чтобы сначала проверялись кнопки
            conds.sort((x, y) => (x.t === 'reply') - (y.t === 'reply')); chain.push({ type: 'wait', conds }); }
          if (!chain.length) chain.push({ type: 'note', text: 'Пустой шаг' });
          chain.forEach((x, i) => { const id = i ? head(k) + '_' + i : head(k); if (x.type !== 'wait') x.next = i < chain.length - 1 ? head(k) + '_' + (i + 1) : gotoNext; blocks[id] = x; });
        }
        // ссылки на несуществующие шаги — в «конец»
        Object.values(blocks).forEach(x => { if (x.next && !blocks[x.next]) x.next = ''; (x.conds || []).forEach(c => { if (c.next && !blocks[c.next]) c.next = ''; }); });
        bots.push({ id: 'amo_bot_' + b.id, name: b.name || ('Salesbot ' + b.id), start: head(keys[0]), blocks, amoId: b.id });
      }
      const cur = ((await getDoc('config', 'bots')) || {}).list || [];
      const list = cur.filter(x => !String(x.id).startsWith('amo_bot_')).concat(bots);
      await putDoc('config', 'bots', { list });
      return res.json({ ok: true, imported: bots.length, skipped, names: bots.map(x => x.name) });
    }
    if (a === 'deal-contacts') {
      // Дополнить уже перенесённые сделки остальными контактами из amoCRM (раньше переносился только основной)
      const page = Math.max(1, Number(req.query.page) || 1);
      const leads = list(await amo('leads?limit=250&page=' + page + '&order[id]=asc&with=contacts'), 'leads');
      if (!leads.length) return res.json({ ok: true, page, got: 0, done: true });
      const multi = leads.filter(l => ((l._embedded && l._embedded.contacts) || []).length > 1);
      let saved = 0, newC = 0;
      if (multi.length) {
        const ex = await sb('/rest/v1/docs?col=eq.deals&select=id,data&id=in.(' + multi.map(l => 'a' + l.id).join(',') + ')');
        const byId = {}; (Array.isArray(ex.body) ? ex.body : []).forEach(x => { byId[x.id] = x.data; });
        const rows = [], need = new Set();
        for (const l of multi) {
          const d = byId['a' + l.id]; if (!d) continue;
          const cs = l._embedded.contacts, main = d.contact || ('ac' + ((cs.find(c => c.is_main) || cs[0]).id));
          const extra = cs.map(c => 'ac' + c.id).filter(id => id !== main);
          const have = Array.isArray(d.contacts) ? d.contacts : [];
          const merged = have.concat(extra.filter(id => !have.includes(id)));
          if (merged.length === have.length) continue;
          extra.forEach(id => need.add(id));
          rows.push({ col: 'deals', id: 'a' + l.id, data: Object.assign({}, d, { contacts: merged }) });
        }
        if (need.size) {
          const ec = await sb('/rest/v1/docs?col=eq.contacts&select=id&id=in.(' + [...need].join(',') + ')');
          const got = new Set((Array.isArray(ec.body) ? ec.body : []).map(x => x.id)), miss = [...need].filter(id => !got.has(id));
          if (miss.length) {
            const um = ((await getDoc('config', 'amo_users')) || {}).map || {};
            const cs = await all('contacts?with=companies&' + miss.map(id => 'filter[id][]=' + id.slice(2)).join('&'), 'contacts', 2);
            const cr = cs.map(c => contactRow(c, id => um[String(id)] || '', () => '')); newC = cr.length; if (cr.length) await bulk(cr);
          }
        }
        if (rows.length) { await bulk(rows); saved = rows.length; }
      }
      return res.json({ ok: true, page, got: leads.length, multi: multi.length, saved, newC, done: leads.length < 250 });
    }
    if (a === 'pins-step') {
      // Медленный перенос без цепочки: одна пачка до 20 с, по 3 сделки одновременно. Работает и при stop (цепочка выключена).
      const p = (await getDoc('config', 'amo_pins')) || {};
      if (p.done) return res.json({ ok: true, done: true });
      const r = await pinsBatch(Number(p.after) || 0, 20000, 3);
      const cur = (await getDoc('config', 'amo_pins')) || {};
      const n = Object.assign({}, cur, { after: r.after, scanned: (cur.scanned || 0) + r.scanned, deals: (cur.deals || 0) + r.found, notes: (cur.notes || 0) + r.notes, msgs: (cur.msgs || 0) + r.msgs, at: new Date().toISOString(), slow: true });
      if (r.done) n.done = true;
      await putDoc('config', 'amo_pins', n);
      return res.json({ ok: true, batch: r, after: n.after, msgs: n.msgs, done: !!n.done });
    }
    if (a === 'pins-pipe') {
      // Переписка и закреплённое всех сделок одной воронки amoCRM (в том числе закрытых) — страница по 32 сделки.
      const pipe = Number(req.query.pipe) || 0, page = Math.max(1, Number(req.query.page) || 1), lim = Math.min(32, Math.max(1, Number(req.query.limit) || 32));
      if (!pipe) return res.status(400).json({ error: 'Не указана воронка.' });
      const par = Math.min(8, Math.max(1, Number(req.query.par) || 8));
      return res.json(Object.assign({ ok: true }, await pipePage(pipe, page, lim, par)));
    }
    if (a === 'audit') {
      const page = Math.max(1, Number(req.query.page) || 1), lim = Math.min(250, Math.max(1, Number(req.query.limit) || 100));
      return res.json(Object.assign({ ok: true, page }, await auditPage(page, lim, req.query.chats === '1')));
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
