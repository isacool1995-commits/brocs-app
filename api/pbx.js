// Телефония onlinePBX: звонок по клику из сделки, история звонков в ленте сделки, записи разговоров и вебхук.
// Документация API: https://api.onlinepbx.ru (сервер запросов api2.onlinepbx.ru, тело x-www-form-urlencoded).
const { URL_, ANON, sb, caller, getDoc, putDoc, body, configured, isAdmin } = require('./_sb');
const { bumpUnread, normPhone, findContact, openDealFor, lastDealFor, closedDealFor, dealForClient, firstStage, newId } = require("./_chat");
const { notifyDeal } = require('./_push');
const { distLead } = require('./_dist');
const { applySource } = require('./_source');
const { wzOwnerSync } = require('./_wzsync');

const API = 'https://api2.onlinepbx.ru/';
const KEY = process.env.ONLINEPBX_API_KEY || '';
let session = null; // { key_id, key } живёт три дня с последнего обращения, поэтому держим его между запросами

async function pbxDomain() {
  const cfg = await getDoc('config', 'pbx');
  return String((cfg && cfg.domain) || process.env.ONLINEPBX_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

async function pbxAuth(domain) {
  const r = await fetch(API + domain + '/auth.json', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ auth_key: KEY }).toString()
  });
  const j = await r.json().catch(() => ({}));
  if (String(j.status) !== '1' || !j.data || !j.data.key) throw new Error('onlinePBX не принял API-ключ. Проверьте ONLINEPBX_API_KEY в Vercel и домен в «Настройки → Телефония».');
  session = { domain, key_id: j.data.key_id, key: j.data.key };
  return session;
}

async function pbx(path, params) {
  const domain = await pbxDomain();
  if (!domain) throw new Error('Не указан домен onlinePBX: впишите его в «Настройки → Телефония».');
  if (!KEY) throw new Error('Телефония не подключена: добавьте ONLINEPBX_API_KEY в настройках Vercel.');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!session || session.domain !== domain || attempt) await pbxAuth(domain);
    const r = await fetch(API + domain + '/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-pbx-authentication': session.key_id + ':' + session.key },
      body: new URLSearchParams(params).toString()
    });
    const j = await r.json().catch(() => ({}));
    if (j.isNotAuth && !attempt) continue;
    return j;
  }
}

const iso = s => new Date((Number(s) || Date.now() / 1000) * 1000).toISOString();

// Сотрудник по внутреннему номеру onlinePBX (поле «Внутренний номер» в карточке пользователя).
async function membersByExt() {
  const r = await sb('/rest/v1/docs?col=eq.members&select=id,data');
  const map = {};
  (Array.isArray(r.body) ? r.body : []).forEach(x => { const e = String((x.data && x.data.ext) || '').trim(); if (e) map[e] = x.id; });
  return map;
}

// Звонок из истории onlinePBX превращаем в запись ленты сделки (коллекция chat, канал phone).
// opt: { owner — ответственный по умолчанию, missedTask — ставить задачу «Перезвонить» } из «Настройки → Телефония».
async function saveCall(c, exts, opt) {
  const type = c.accountcode || '';
  if (type !== 'inbound' && type !== 'outbound') return 'local'; // внутренние звонки между сотрудниками пропускаем
  const id = 'call_' + String(c.uuid).replace(/[^A-Za-z0-9-]/g, '');
  if (await getDoc('chat', id)) return 'exists';
  const dir = type === 'inbound' ? 'in' : 'out';
  const phone = normPhone(dir === 'in' ? c.caller_id_number : c.destination_number);
  if (!phone) return 'nophone';
  const evUser = (c.events || []).filter(e => e && e.type === 'user' && e.answered_stamp).map(e => String(e.number || ''))[0] || '';
  const ext = dir === 'out' ? String(c.caller_id_number || '') : evUser;
  const talk = Number(c.user_talk_time) || 0, at = iso(c.start_stamp);

  // Исходящий из сделки «Брокс» ложится в ту сделку, из которой звонили (запись pbx_dial), а не в первую найденную по номеру.
  const dial = dir === 'out' && opt.dial && opt.dial[phone];
  const dialDeal = dial && Math.abs(new Date(dial.at) - new Date(at)) < 30 * 60000 ? await getDoc('deals', dial.deal) : null;
  let contact = null, deal = null;
  if (dialDeal) {
    deal = { id: dial.deal, data: dialDeal };
    const cd = dialDeal.contact ? await getDoc('contacts', dialDeal.contact) : null;
    contact = cd ? { id: dialDeal.contact, data: cd } : await findContact('phone', phone, '');
  } else {
    contact = await findContact('phone', phone, '');
    // открытая сделка — у этого контакта или у любого контакта с тем же номером (дубли)
    const fc = contact ? await dealForClient(contact.id, phone, '', '') : { deal: null, other: '' };
    deal = fc.deal;
    if (contact && fc.other) contact = { id: fc.other, data: (await getDoc('contacts', fc.other)) || contact.data };
    if (!deal && contact && dir === 'out') deal = await lastDealFor(contact.id); // исходящий клиенту без открытой сделки — в его последнюю
    // Входящий от клиента без открытой сделки — как с сообщениями: в его последнюю сделку (закрытая остаётся закрытой, «Холодную» возвращаем в работу).
    // Только свежие звонки двигают «Холодную»; старые, догруженные из журнала АТС, просто ложатся в последнюю сделку — без дубля.
    if (!deal && contact && dir === 'in') deal = Date.now() - new Date(at).getTime() < 2 * 3600000 ? await closedDealFor(contact.id, 'телефон', new Date().toISOString(), 'позвонил') : null;
    if (!deal && contact && dir === 'in') deal = await lastDealFor(contact.id);
  }
  if (!contact && dir === 'out') return 'nocontact'; // исходящие на незнакомые номера не заводим в CRM
  if (!contact && opt.fill) return 'unknown'; // догрузка старых звонков: новую сделку задним числом не заводим, номер — в отчёт
  if (!contact) {
    contact = { id: newId(), data: { name: c.caller_id_name && !/^\d+$/.test(c.caller_id_name) ? c.caller_id_name : '+' + phone, phone: '+' + phone, phoneNorm: phone, email: '', company: '', owner: '', createdAt: at } };
    await putDoc('contacts', contact.id, contact.data);
  }
  if (!deal) {
    // Ответил сотрудник — сделка его; иначе (пропущенный, без внутреннего номера) — по распределению заявок
    const dist = !exts[ext] && dir === 'in' ? await distLead('', 'main') : null;
    deal = { id: newId(), data: {
      title: 'Звонок: ' + contact.data.name, budget: 0, pipeline: 'main', stage: (dist && dist.stage) || await firstStage(),
      owner: exts[ext] || (dist && dist.owner) || opt.owner || '', contact: contact.id, company: contact.data.company || '', tags: ['Звонок'], f: {},
      createdAt: at, updatedAt: at, dist: dist ? dist.dist : undefined,
      notes: [{ sys: true, by: '', at, text: 'Сделка создана из ' + (dir === 'in' ? 'входящего' : 'исходящего') + ' звонка' }].concat(dist ? [dist.note] : [])
    } };
    if (dir === 'in') { const src = await applySource(deal.data, { kind: 'call' }); if (src) deal.data.notes = (deal.data.notes || []).concat([{ sys: true, by: '', at: new Date().toISOString(), text: '«Источник»: ' + src + ' — автоматически' }]); }
  }
  const missed = dir === 'in' && !talk;
  const ddata = Object.assign({}, deal.data, { updatedAt: new Date().toISOString(), lastMsgAt: [deal.data.lastMsgAt, at].filter(Boolean).sort().pop() });
  if (missed && !opt.fill) bumpUnread(ddata);
  // Распределение: сделку без ответственного получает тот, кто ответил на звонок, иначе ответственный по умолчанию.
  if (!ddata.owner && (exts[ext] || opt.owner)) {
    ddata.owner = exts[ext] || opt.owner;
    ddata.notes = (ddata.notes || []).concat([{ sys: true, kind: 'owner', by: '', to: ddata.owner, at: new Date().toISOString(), text: 'Ответственный назначен по звонку' }]);
  }
  await putDoc('deals', deal.id, ddata);
  if (!deal.data || deal.data.owner !== ddata.owner || ddata.dist) await wzOwnerSync(deal.id, ddata);
  // Пропущенный входящий: задача «Перезвонить» ответственному, одна на звонок.
  if (missed && opt.missedTask && !opt.fill && ddata.owner && !(await getDoc('tasks', 'mc_' + c.uuid))) {
    await putDoc('tasks', 'mc_' + String(c.uuid).replace(/[^A-Za-z0-9-]/g, ''), {
      text: 'Перезвонить: ' + contact.data.name + ' (+' + phone + '), пропущенный звонок', type: 'Звонок',
      due: new Date(Date.now() + 15 * 60000).toISOString(), owner: ddata.owner, deal: deal.id, done: false, by: '', createdAt: new Date().toISOString(), auto: 'missed'
    });
  }
  await putDoc('chat', id, {
    deal: deal.id, contact: contact.id, owner: ddata.owner || '', channel: 'phone', dir, type: 'call', text: '',
    name: contact.data.name, at, by: exts[ext] || '',
    call: { uuid: c.uuid, phone, ext, dur: Number(c.duration) || 0, talk, missed, cause: c.hangup_cause || '' }
  });
  if (missed && Date.now() - new Date(at).getTime() < 30 * 60000) await notifyDeal(deal.id, ddata, { kind: 'call', title: '📞 Пропущенный звонок', body: contact.data.name + ' · +' + phone });
  return true;
}

// Забираем свежие звонки. Вызывают вебхук, открытые вкладки «Брокс» раз в минуту и звонок по клику.
// Повторные вызовы чаще раза в 20 секунд пропускаются; записи не дублируются, id звонка = uuid.
// Окно всегда не меньше 3 часов: onlinePBX отдаёт звонок только после его окончания, а ищет по времени начала.
// Раньше окно начиналось от начала последнего сохранённого звонка: длинный разговор, во время которого коллега начал
// другой звонок, оказывался позади окна и терялся. Уже сохранённые звонки отсеиваем одним запросом.
// back — часы для ручной догрузки пропущенного (администратор, «Настройки → Телефония»), до 72.
const LOOK = 3 * 3600;
async function missingCalls(from, to) {
  const j = await pbx('mongo_history/search.json', { start_stamp_from: from, start_stamp_to: to });
  if (String(j.status) !== '1') throw new Error((j.comment || 'onlinePBX не отдал историю звонков') + (j.errorCode ? ' (' + j.errorCode + ')' : ''));
  const all = (Array.isArray(j.data) ? j.data : []).sort((a, b) => (a.start_stamp || 0) - (b.start_stamp || 0));
  const have = new Set(), idOf = c => 'call_' + String(c.uuid).replace(/[^A-Za-z0-9-]/g, '');
  for (let i = 0; i < all.length; i += 80) {
    const ids = all.slice(i, i + 80).filter(c => c && c.uuid).map(idOf);
    if (!ids.length) continue;
    const r = await sb('/rest/v1/docs?col=eq.chat&select=id&id=in.(' + ids.map(encodeURIComponent).join(',') + ')');
    if (!r.ok) throw new Error('База не ответила: ' + r.status);
    (Array.isArray(r.body) ? r.body : []).forEach(x => have.add(x.id));
  }
  return { all, calls: all.filter(c => c && c.uuid && !have.has(idOf(c))) };
}

// Догрузка пропущенного за прошлые дни (администратор): окно [сейчас − skip − hours, сейчас − skip] часов, hours до 12, skip до 168.
// Старые звонки ложатся в сделки клиентов тихо: без непрочитанного, задач «Перезвонить» и уведомлений;
// звонки с незнакомых номеров не заводят сделок задним числом, их номера возвращаются списком.
async function fill(hours, skip) {
  const nowS = Math.floor(Date.now() / 1000), h = Math.min(12, Math.max(1, Number(hours) || 12)), sk = Math.min(168, Math.max(0, Number(skip) || 0));
  const to = nowS - sk * 3600, from = to - h * 3600;
  const { all, calls } = await missingCalls(from, to);
  const exts = await membersByExt();
  const cfg = (await getDoc('config', 'pbx')) || {};
  const opt = { owner: cfg.owner || '', missedTask: false, fill: true, dial: {} };
  const out = { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(), seen: all.length, missing: calls.length, added: 0, talked: 0, unknown: [], other: {} };
  for (const c of calls) {
    const ok = await saveCall(c, exts, opt);
    if (ok === true) { out.added++; if (Number(c.user_talk_time) > 0) out.talked++; }
    else if (ok === 'unknown') out.unknown.push({ at: new Date((Number(c.start_stamp) || 0) * 1000).toISOString(), phone: normPhone(c.caller_id_number), talk: Number(c.user_talk_time) || 0 });
    else out.other[ok] = (out.other[ok] || 0) + 1;
  }
  return out;
}

async function sync(force, back) {
  const st = (await getDoc('config', 'pbx_sync')) || {};
  const nowS = Math.floor(Date.now() / 1000);
  if (!force && st.ranAt && nowS - st.ranAt < 20) return { skipped: true };
  await putDoc('config', 'pbx_sync', Object.assign({}, st, { ranAt: nowS }));
  const since = Math.max(Number(st.stamp) || 0, nowS - 6 * 3600) - 180; // после простоя — с последнего звонка, но не дальше 6 часов
  const from = back ? nowS - Math.min(72, Math.max(1, Number(back) || 0)) * 3600 : Math.min(since, nowS - LOOK);
  const { all, calls } = await missingCalls(from, nowS);
  const exts = await membersByExt();
  const cfg = (await getDoc('config', 'pbx')) || {};
  const opt = { owner: cfg.owner || '', missedTask: cfg.missedTask !== false, dial: ((await getDoc('config', 'pbx_dial')) || {}).map || {} };
  let added = 0, stamp = Math.max(Number(st.stamp) || 0, ...all.map(c => Number(c.start_stamp) || 0)); const seen = [];
  for (const c of calls) {
    const ok = await saveCall(c, exts, opt); if (ok === true) added++;
    seen.push({ type: c.accountcode || '', from: String(c.caller_id_number || ''), to: String(c.destination_number || ''), talk: c.user_talk_time || 0, saved: ok });
    stamp = Math.max(stamp, Number(c.start_stamp) || 0);
  }
  // Причины пропуска звонков (без номеров) — для разбора, почему звонок не попал в сделку.
  await putDoc('config', 'pbx_sync', { ranAt: nowS, stamp, ok: true, added, at: new Date().toISOString(), last: seen.slice(-10).map(x => ({ type: x.type, talk: x.talk, saved: x.saved })) });
  return { added, seen: all.length, fresh: calls.length, calls: seen.slice(-10) };
}

// Последние звонки из сделок: номер → сделка. Держим записи за последний час.
async function rememberDial(phone, dealId, by) {
  const cur = ((await getDoc('config', 'pbx_dial')) || {}).map || {};
  const map = {}, edge = Date.now() - 3600000;
  Object.keys(cur).forEach(k => { if (new Date(cur[k].at) > edge) map[k] = cur[k]; });
  map[phone] = { deal: dealId, by, at: new Date().toISOString() };
  await putDoc('config', 'pbx_dial', { map });
}

// Сделку читаем от имени сотрудника: если права не позволяют её видеть, звонить по ней нельзя.
async function dealAs(token, id) {
  const r = await fetch(URL_ + '/rest/v1/docs?col=eq.deals&select=id,data&id=eq.' + encodeURIComponent(String(id || '')), { headers: { apikey: ANON, Authorization: 'Bearer ' + token } });
  const rows = r.ok ? await r.json() : [];
  return rows[0] || null;
}

const CALL_ERRORS = {
  USER_NOT_REGISTERED: 'Ваш внутренний номер сейчас не в сети. Включите телефон в браузере: слева внизу «Телефон» → «Подключить», и повторите звонок.',
  USER_BUSY: 'Ваш внутренний номер занят другим разговором.'
};

// Вебхук onlinePBX (kb.onlinepbx.ru/vebkhuki-onlinepbx): POST x-www-form-urlencoded с полями event, direction, caller, callee, uuid.
// Поля ищем и по запасным именам на случай другой версии панели.
function pick(o, names) { for (const n of names) { if (o[n] != null && o[n] !== '') return String(o[n]); } return ''; }

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const a = String((req.query && req.query.a) || '');
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try {
    if (a === 'hook') {
      const b = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
      const q = Object.assign({}, req.query || {}, b); delete q.a;
      const event = pick(q, ['event', 'type', 'call_status', 'status']).toLowerCase();
      const dirIn = /in/.test(pick(q, ['direction', 'accountcode', 'call_type']).toLowerCase());
      const phone = normPhone(pick(q, ['caller', 'caller_number', 'caller_id_number', 'from', 'src', 'phone', 'client_phone']));
      const ext = pick(q, ['callee', 'user', 'destination_number', 'to', 'dst', 'ext']);
      await putDoc('config', 'pbx_last', { at: new Date().toISOString(), event, keys: Object.keys(q).slice(0, 40) }).catch(() => {});
      // Всплывающая карточка: «Дозвон до пользователя» (call_user_start) приходит отдельно для каждого менеджера,
      // которому звонит АТС, и в callee стоит его внутренний номер. call_start идёт на номер группы, его пропускаем.
      if (phone && dirIn && event === 'call_user_start') {
        await putDoc('config', 'pbx_ring', { at: new Date().toISOString(), phone, ext: /^\d{1,6}$/.test(ext) ? ext : '', uuid: pick(q, ['uuid', 'call_uuid', 'call_id']) });
      }
      if (/end|hangup|finish|complete|missed/.test(event)) {
        // Плашка «Идёт звонок» в «Брокс» гаснет по этому событию; у исходящего caller — внутренний номер, клиент в callee.
        await putDoc('config', 'pbx_end', { at: new Date().toISOString(), uuid: pick(q, ['uuid', 'call_uuid', 'call_id']),
          phone: phone || normPhone(pick(q, ['callee', 'destination_number', 'to'])) }).catch(() => {});
      }
      if (/end|hangup|finish|complete|missed/.test(event) || !event) await sync(true).catch(() => {});
      return res.status(200).json({ ok: true });
    }

    if (a === 'sync') {
      if (!KEY) return res.json({ ok: false, off: true });
      const r = await sync(false); return res.json({ ok: true, added: r.added || 0, seen: r.seen || 0, skipped: !!r.skipped });
    }

    const user = await caller(req);
    if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
    const me = await getDoc('members', user.id);
    if (!me || me.blocked) return res.status(403).json({ error: 'Нет доступа.' });

    if (a === 'dial') {
      // Звонок из браузера: запоминаем, из какой сделки звонят, чтобы запись легла в неё.
      const b = body(req); const row = await dealAs(token, b.deal); const to = normPhone(b.phone);
      if (!row || !to) return res.status(400).json({ error: 'Нет сделки или номера.' });
      await rememberDial(to, row.id, user.id);
      return res.json({ ok: true });
    }

    if (a === 'call') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Нужен POST-запрос.' });
      const b = body(req);
      const ext = String(me.ext || '').trim(), mob = normPhone(me.mob);
      if (!ext && !mob) return res.status(400).json({ error: 'Вам не указан ни мобильный для звонков, ни внутренний номер onlinePBX. Администратор задаёт их в «Настройки → Пользователи».' });
      // Сделка необязательна: с трубки ☎ можно набрать любой номер
      const row = b.deal ? await dealAs(token, b.deal) : null;
      if (b.deal && !row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const contact = row && row.data.contact ? await getDoc('contacts', row.data.contact) : null;
      const to = normPhone(b.phone) || normPhone(contact && (contact.phoneNorm || contact.phone));
      if (!to) return res.status(400).json({ error: 'У контакта нет телефона. Впишите его в поле «Телефон контакта» и сохраните.' });
      const j = await pbx('call/now.json', mob ? { from: mob, to, from_orig_number: to, from_orig_name: 'Брокс: клиент' } : { from: ext, to });
      if (String(j.status) !== '1') {
        // onlinePBX иногда присылает причину только текстом, например «There is no registered user and no push token».
        const offline = /no registered user|not registered|push token/i.test(String(j.comment || ''));
        const msg = CALL_ERRORS[j.errorCode] || (offline && !mob ? 'Ваш внутренний номер ' + ext + ' сейчас не в сети. Включите телефон в браузере: слева внизу «Телефон» → «Подключить», и повторите звонок.' : '');
        return res.status(400).json({ error: msg || j.comment || 'onlinePBX не начал звонок' + (j.errorCode ? ' (' + j.errorCode + ')' : '') });
      }
      if (row) await rememberDial(to, row.id, user.id).catch(() => {});
      return res.json({ ok: true, ext, to, via: mob ? 'mobile' : 'ext', mob, uuid: j.data && j.data.uuid });
    }

    if (a === 'webrtc') {
      // Данные для телефона в браузере (Verto/WebRTC): onlinePBX отдаёт их в user/get.json, поле webrtc.
      // Сотрудник получает их только для своего внутреннего номера, который назначил администратор.
      const ext = String(me.ext || '').trim();
      if (!ext) return res.status(400).json({ error: 'Вам не назначен внутренний номер. Администратор задаёт его в «Настройки → Пользователи».' });
      // Поле webrtc onlinePBX отдаёт только по запросу fields=webrtc (ответ поддержки onlinePBX).
      const j = await pbx('user/get.json', { num: ext, fields: 'webrtc' });
      const list = Array.isArray(j.data) ? j.data : (j.data ? [j.data] : []);
      const u = list.find(x => x && String(x.num) === ext) || list[0];
      const w = u && u.webrtc;
      if (String(j.status) !== '1' || !w || !w.password) return res.status(404).json({ error: 'onlinePBX не выдал данные для звонков из браузера по номеру ' + ext + '.',
        diag: { status: j.status, comment: j.comment || '', errorCode: j.errorCode || '', type: Array.isArray(j.data) ? 'array' : typeof j.data, count: list.length,
          keys: u && typeof u === 'object' ? Object.keys(u) : String(u), webrtcKeys: w && typeof w === 'object' ? Object.keys(w) : null } });
      return res.json({ ok: true, ext, host: w.host || '', user: w.user || '', password: w.password, domain: await pbxDomain() });
    }

    if (a === 'rec') {
      const uuid = String((req.query && req.query.uuid) || '').replace(/[^A-Za-z0-9-]/g, '');
      // Запись доступна тому, кто видит сам звонок в ленте: проверяем правами сотрудника.
      const r = await fetch(URL_ + '/rest/v1/docs?col=eq.chat&select=id&id=eq.call_' + uuid, { headers: { apikey: ANON, Authorization: 'Bearer ' + token } });
      const rows = r.ok ? await r.json() : [];
      if (!uuid || !rows.length) return res.status(403).json({ error: 'Нет доступа к этому звонку.' });
      const j = await pbx('mongo_history/search.json', { uuid, download: 1 });
      if (String(j.status) !== '1' || typeof j.data !== 'string') return res.status(404).json({ error: 'Записи этого разговора нет. Проверьте, что запись звонков включена в onlinePBX.' });
      return res.json({ ok: true, url: j.data });
    }

    if (a === 'fill') {
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      return res.json(Object.assign({ ok: true }, await fill(req.query.hours, req.query.skip)));
    }

    if (a === 'status') {
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const domain = await pbxDomain();
      if (!KEY || !domain) return res.json({ ok: false, hasKey: !!KEY, domain });
      try { await pbxAuth(domain); } catch (e) { return res.json({ ok: false, hasKey: true, domain, error: e.message }); }
      let synced = null;
      try { synced = await sync(true, req.query && req.query.back); } catch (e) { return res.json({ ok: false, hasKey: true, domain, error: e.message }); }
      return res.json({ ok: true, hasKey: true, domain, synced });
    }

    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    console.error('pbx', a, e);
    return res.status(502).json({ error: e.message || 'onlinePBX не отвечает. Повторите позже.' });
  }
};
