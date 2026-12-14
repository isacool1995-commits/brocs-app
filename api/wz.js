// Wazzup (API v3, api.wazzup24.com): WhatsApp, Telegram, MAX и другие мессенджеры в сделках «Брокс».
// hook — вебхук Wazzup (сообщения и статусы), send — отправка из сделки, setup — каналы и адрес вебхука (администратор).
const crypto = require('crypto');
const { URL_, ANON, SRV, caller, getDoc, putDoc, body, configured, isAdmin, sb } = require('./_sb');
const { normPhone, findContact, openDealFor, lastDealFor, firstStage, newDealOwner, newId } = require('./_chat');
const { notifyDeal } = require('./_push');

const API = 'https://api.wazzup24.com/v3/';
const KEY = process.env.WAZZUP_API_KEY || '';
const RELAY = 'https://jlundeidupshqltjjrva.supabase.co/functions/v1/wa-relay?t=wz';
const NAMES = { whatsapp: 'WhatsApp', whatsgroup: 'WhatsApp', telegram: 'Telegram', telegroup: 'Telegram', max: 'MAX', instagram: 'Instagram', vk: 'ВКонтакте', avito: 'Авито', viber: 'Viber' };
// Канал в «Брокс»: WhatsApp, Telegram и MAX — как у Profit Bot, остальные под своим именем.
const chan = t => (t === 'whatsgroup' ? 'whatsapp' : t === 'telegroup' ? 'telegram' : t) || 'whatsapp';
// Секрет в адресе вебхука выводится из API-ключа: отдельную переменную заводить не нужно.
const hookToken = () => crypto.createHmac('sha256', KEY).update('broks-wazzup-hook').digest('hex').slice(0, 32);

async function wz(method, path, data) {
  const r = await fetch(API + path, { method, headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
  const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { j = text; }
  return { ok: r.ok, status: r.status, body: j };
}
const wzError = r => (r.body && (r.body.description || r.body.error)) || ('Wazzup ответил ' + r.status);

// Контакт в Wazzup с ответственным (пользователь Wazzup «broks-<id сотрудника>»). Без ответственного — тот, кто по умолчанию получает новых.
let members = null;
async function activeMembers() {
  if (members) return members;
  const r = await sb('/rest/v1/docs?col=eq.members&select=id,data->>blocked,data->>pending');
  members = new Set((Array.isArray(r.body) ? r.body : []).filter(x => x.blocked !== 'true' && x.pending !== 'true').map(x => x.id));
  return members;
}
async function wzContactRow(cid, c, owner, dealId) {
  const ms = await activeMembers();
  const who = ms.has(owner) ? owner : await newDealOwner();
  const chatId = String(c.chat_whatsapp || c.phoneNorm || '').replace(/\D/g, '');
  if (!who || !ms.has(who) || chatId.length < 10) return null;
  return { id: String(cid).slice(0, 64), responsibleUserId: 'broks-' + who, name: String(c.name || ('+' + chatId)).slice(0, 200),
    contactData: [{ chatType: 'whatsapp', chatId }], uri: 'https://brocs-app.vercel.app/#deals?o=deal:' + encodeURIComponent(dealId) };
}
async function wzContacts(rows) {
  rows = rows.filter(Boolean); let ok = 0, err = '';
  for (let i = 0; i < rows.length; i += 100) { const r = await wz('POST', 'contacts', rows.slice(i, i + 100)); if (r.ok) ok += rows.slice(i, i + 100).length; else err = wzError(r); }
  return { ok, err };
}

async function settings() {
  const m = (await getDoc('config', 'messaging')) || {};
  const ch = (await getDoc('config', 'messaging_wz')) || {};
  return { paused: !!m.paused, use: Array.isArray(m.wzChannels) ? m.wzChannels : null, channels: ch.channels || [] };
}

async function onMessage(m, st) {
  if (st.use && st.use.length && !st.use.includes(m.channelId)) return 'чужой канал';
  if (m.chatType === 'whatsgroup') return onGroupMessage(m, st);
  if (m.chatType === 'telegroup') return 'групповой чат';
  const id = 'wz_' + String(m.messageId).replace(/[^A-Za-z0-9_.~:@+-]/g, '');
  const prev = await getDoc('chat', id);
  if (prev) { if (m.status && m.status !== prev.status && m.status !== 'inbound') await putDoc('chat', id, Object.assign({}, prev, { status: m.status })); return 'повтор'; }
  const dir = m.status === 'inbound' ? 'in' : 'out';
  if (st.paused) return 'пауза';
  const channel = chan(m.chatType), now = m.dateTime ? new Date(m.dateTime).toISOString() : new Date().toISOString();
  const ct = m.contact || {};
  const phone = channel === 'whatsapp' ? normPhone(m.chatId) : normPhone(ct.phone);
  const chatId = String(m.chatId || '');
  let contact = await findContact(channel, phone, chatId);
  if (!contact) {
    const name = ct.name || (phone ? '+' + phone : 'Клиент ' + (NAMES[channel] || channel));
    contact = { id: newId(), data: { name, phone: phone ? '+' + phone : '', phoneNorm: phone, email: '', company: '', owner: '', createdAt: now } };
  }
  const cdata = Object.assign({}, contact.data, { ['chat_' + channel]: chatId, ['wzch_' + channel]: m.channelId });
  if (phone && !cdata.phoneNorm) cdata.phoneNorm = phone;
  await putDoc('contacts', contact.id, cdata);
  let deal = await openDealFor(contact.id);
  if (!deal && dir === 'out') deal = await lastDealFor(contact.id); // написали клиенту без открытой сделки — в его последнюю, как в amoCRM
  if (!deal) {
    const owner = await newDealOwner();
    deal = { id: newId(), data: {
      title: (NAMES[channel] || channel) + ': ' + cdata.name, budget: 0, pipeline: 'main', stage: await firstStage(),
      owner, contact: contact.id, company: cdata.company || '', tags: [NAMES[channel] || channel], f: {}, createdAt: now, updatedAt: now,
      notes: [{ sys: true, by: '', at: now, text: 'Сделка создана из ' + (dir === 'in' ? 'входящего' : 'исходящего') + ' сообщения ' + (NAMES[channel] || channel) }].concat(owner ? [{ sys: true, kind: 'owner', by: '', to: owner, at: now, text: 'Ответственный: назначен автоматически' }] : [])
    } };
  }
  const ddata = Object.assign({}, deal.data, { updatedAt: new Date().toISOString(), lastMsgAt: now });
  if (dir === 'in') ddata.unread = (Number(ddata.unread) || 0) + 1;
  await putDoc('deals', deal.id, ddata);
  if (channel === 'whatsapp') await wzContacts([await wzContactRow(contact.id, cdata, ddata.owner, deal.id)]).catch(() => {});
  const chInfo = st.channels.find(c => c.id === m.channelId) || {};
  const typeMap = { image: 'image', video: 'video', audio: 'voice', document: 'document' };
  await putDoc('chat', id, {
    deal: deal.id, contact: contact.id, owner: ddata.owner || '', channel, dir,
    text: String(m.text || '').slice(0, 8000) || (m.type === 'missing_call' ? '📞 Пропущенный звонок в ' + (NAMES[channel] || channel) : ''),
    type: typeMap[m.type] || (m.type === 'text' ? 'text' : m.type || 'text'), media_url: m.contentUri || '', file_name: '',
    from: chInfo.phone || '', chatId, name: ct.name || '', source: dir === 'in' ? '' : (m.sentFromApp ? 'phone' : m.authorName ? 'amo' : 'phone'),
    by: '', msgId: m.messageId, status: dir === 'in' ? '' : (m.status || 'sent'), provider: 'wazzup', at: now
  });
  if (dir === 'in') await notifyDeal(deal.id, ddata, { kind: m.type === 'missing_call' ? 'call' : 'msg', title: (ct.name || cdata.name || 'Клиент') + ' · ' + (NAMES[channel] || channel), body: String(m.text || '').slice(0, 200) || (m.type === 'missing_call' ? '📞 Пропущенный звонок' : '📎 Файл') });
  return 'ok';
}

// Группа WhatsApp: контакт-группа (wg_…); сообщения — в сделку, к которой группа привязана (deal.groups), иначе ждут привязки
const groupId = chatId => 'wg_' + String(chatId || '').replace(/[^A-Za-z0-9]/g, '').slice(-60);
async function onGroupMessage(m, st) {
  const id = 'wz_' + String(m.messageId).replace(/[^A-Za-z0-9_.~:@+-]/g, '');
  const prev = await getDoc('chat', id);
  if (prev) { if (m.status && m.status !== prev.status && m.status !== 'inbound') await putDoc('chat', id, Object.assign({}, prev, { status: m.status })); return 'повтор'; }
  if (st.paused) return 'пауза';
  const dir = m.status === 'inbound' ? 'in' : 'out', now = m.dateTime ? new Date(m.dateTime).toISOString() : new Date().toISOString();
  const ct = m.contact || {}, chatId = String(m.chatId || ''), gid = groupId(chatId);
  const g = await getDoc('contacts', gid);
  const gdata = Object.assign({ name: ct.name || 'Группа WhatsApp', phone: '', phoneNorm: '', email: '', company: '', owner: '', createdAt: now }, g || {},
    { group: true, chat_whatsgroup: chatId, wzch_whatsgroup: m.channelId, lastAt: now });
  await putDoc('contacts', gid, gdata);
  const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&limit=5&data->groups=cs.' + encodeURIComponent(JSON.stringify([gid])));
  const deals = Array.isArray(r.body) ? r.body : [], deal = deals.find(x => !['won', 'lost', 'cold'].includes(x.data.stage)) || deals[0] || null;
  const chInfo = st.channels.find(c => c.id === m.channelId) || {};
  const typeMap = { image: 'image', video: 'video', audio: 'voice', document: 'document' };
  await putDoc('chat', id, {
    deal: deal ? deal.id : '', contact: gid, group: true, owner: deal ? deal.data.owner || '' : '', channel: 'whatsapp', dir,
    text: String(m.text || '').slice(0, 8000), type: typeMap[m.type] || (m.type === 'text' ? 'text' : m.type || 'text'), media_url: m.contentUri || '', file_name: '',
    from: chInfo.phone || '', chatId, name: dir === 'in' ? (ct.name || '') : '', source: dir === 'in' ? '' : (m.sentFromApp ? 'phone' : m.authorName ? 'amo' : 'phone'),
    amoBy: dir === 'out' ? (m.authorName || '') : '', by: '', msgId: m.messageId, status: dir === 'in' ? '' : (m.status || 'sent'), provider: 'wazzup', at: now
  });
  if (!deal) return 'группа без сделки';
  const ddata = Object.assign({}, deal.data, { updatedAt: new Date().toISOString(), lastMsgAt: now });
  if (dir === 'in') ddata.unread = (Number(ddata.unread) || 0) + 1;
  await putDoc('deals', deal.id, ddata);
  if (dir === 'in') await notifyDeal(deal.id, ddata, { kind: 'msg', title: '👥 ' + (((ddata.groupNames || {})[gid]) || gdata.name) + ' · WhatsApp', body: String(m.text || '').slice(0, 200) || '📎 Файл' }).catch(() => {});
  return 'группа';
}

async function onStatus(s) {
  const r = await sb('/rest/v1/docs?col=eq.chat&select=id,data&limit=1&data->>msgId=eq.' + encodeURIComponent(s.messageId));
  const row = Array.isArray(r.body) && r.body[0];
  if (!row) return;
  const data = Object.assign({}, row.data, { status: s.status === 'error' ? 'failed' : s.status });
  if (s.error) data.error = s.error.description || s.error.error || String(s.error);
  await putDoc('chat', row.id, data);
}

async function dealAs(token, id) {
  const r = await fetch(URL_ + '/rest/v1/docs?col=eq.deals&select=id,data&id=eq.' + encodeURIComponent(String(id || '')), { headers: { apikey: ANON, Authorization: 'Bearer ' + token } });
  const rows = r.ok ? await r.json() : [];
  return rows[0] || null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const a = String((req.query && req.query.a) || '');
  try {
    if (a === 'hook') {
      if (!KEY || String((req.query && req.query.k) || '') !== hookToken()) return res.status(401).json({ error: 'Неверный адрес вебхука.' });
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (b.test) return res.status(200).json({ ok: true });
      const st = await settings();
      const res1 = [];
      for (const m of b.messages || []) res1.push(await onMessage(m, st));
      for (const s of b.statuses || []) await onStatus(s);
      await putDoc('config', 'messaging_last', { provider: 'wazzup', event: b.messages ? 'message' : b.statuses ? 'status' : Object.keys(b)[0] || 'event',
        at: new Date().toISOString(), paused: st.paused, result: res1.slice(0, 5) }).catch(() => {});
      return res.status(200).json({ ok: true });
    }

    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = await caller(req);
    if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
    const me = await getDoc('members', user.id);
    if (!me || me.blocked) return res.status(403).json({ error: 'Нет доступа.' });
    if (!KEY) return res.status(400).json({ error: 'Wazzup не подключён: добавьте WAZZUP_API_KEY в настройках Vercel.' });

    if (a === 'send') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Нужен POST-запрос.' });
      const b = body(req);
      const text = String(b.text || '').trim();
      // Файл из шаблона: только из хранилища шаблонов «Брокс» (открытая ссылка Supabase Storage)
      const file = b.file && /^https:\/\/jlundeidupshqltjjrva\.supabase\.co\/storage\/v1\/object\/public\/(templates|outgoing)\//.test(String(b.file.url || '')) ? b.file : null;
      if (!text && !file) return res.status(400).json({ error: 'Напишите сообщение.' });
      if (text.length > 4000) return res.status(400).json({ error: 'Сообщение длиннее 4000 символов.' });
      const channel = ['whatsapp', 'telegram', 'max', 'instagram'].includes(b.channel) ? b.channel : 'whatsapp';
      const row = await dealAs(token, b.deal);
      if (!row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const cid = b.to && (b.to === row.data.contact || (row.data.contacts || []).includes(b.to) || (row.data.groups || []).includes(b.to)) ? b.to : row.data.contact;
      const contact = cid ? await getDoc('contacts', cid) : null;
      if (!contact) return res.status(400).json({ error: 'У сделки нет контактного лица.' });
      const st = await settings();
      const usable = st.channels.filter(c => c.transport === channel && (!st.use || !st.use.length || st.use.includes(c.id)));
      const want = normPhone(b.from);
      // Сначала выбранный номер, потом номер, через который клиент уже писал, — но только если канал работает
      const live = usable.filter(c => c.state === 'active');
      const isGroup = !!contact.group && channel === 'whatsapp', chatType = isGroup ? 'whatsgroup' : channel;
      // в группу пишем только с того номера, который в ней состоит
      const ch = isGroup ? (live.find(c => c.id === contact.wzch_whatsgroup) || usable.find(c => c.id === contact.wzch_whatsgroup))
        : (want && live.find(c => normPhone(c.phone) === want)) || live.find(c => c.id === contact['wzch_' + channel]) || live[0] || usable[0];
      if (!ch) return res.status(400).json({ error: 'Нет подключённого канала ' + (NAMES[channel] || channel) + ' в Wazzup. Откройте «Настройки → Мессенджеры» и нажмите «Обновить каналы».' });
      const chatId = isGroup ? contact.chat_whatsgroup : contact['chat_' + channel] || (channel === 'whatsapp' ? normPhone(contact.phoneNorm || contact.phone) : '');
      if (!chatId) return res.status(400).json({ error: 'У контакта нет ' + (channel === 'whatsapp' ? 'телефона' : 'чата ' + NAMES[channel]) + '.' });
      const crmMessageId = newId();
      // Автор сообщения — сотрудник «Брокс» в Wazzup (broks-<id>). Нет такого пользователя — заводим и повторяем; не вышло — отправляем без автора.
      // Текст и файл в Wazzup — разные сообщения: сначала текст, затем файл
      const wid = 'broks-' + user.id;
      const sendOne = async extra => { const msg = Object.assign({ channelId: ch.id, chatType, chatId }, extra);
        let rr = await wz('POST', 'message', Object.assign({ crmUserId: wid, crmMessageId: newId() }, msg));
        if (!rr.ok) { await wz('POST', 'users', [{ id: wid, name: String(me.name || 'Сотрудник').slice(0, 150) }]); rr = await wz('POST', 'message', Object.assign({ crmUserId: wid, crmMessageId: newId() }, msg)); }
        if (!rr.ok) rr = await wz('POST', 'message', Object.assign({ crmMessageId: newId() }, msg));
        return rr; };
      let r = text ? await sendOne({ text }) : null, fr = null;
      if ((!r || r.ok) && file) { fr = await sendOne({ contentUri: file.url }); if (!r) r = fr; }
      // Полный ответ Wazzup на последнюю отправку — для разбора, если снова откажет
      await putDoc('config', 'messaging_send', { provider: 'wazzup', ok: r.ok, status: r.status, body: r.ok ? null : r.body, channel: ch.id, at: new Date().toISOString() }).catch(() => {});
      if (!r.ok) {
        const d = r.body && Array.isArray(r.body.data) && r.body.data[0];
        return res.status(400).json({ error: 'Wazzup не отправил сообщение: ' + ((d && (d.description || d.code)) || wzError(r)) });
      }
      const now = new Date().toISOString(), out = [];
      const save = async (resp, extra) => { const msgId = (resp.body && resp.body.messageId) || newId();
        const doc = Object.assign({ deal: row.id, contact: cid, owner: row.data.owner || '', channel, dir: 'out', text: '', type: 'text', group: isGroup || undefined,
          from: ch.phone || '', chatId, source: 'crm', by: user.id, msgId, status: 'sent', provider: 'wazzup', at: now }, extra);
        const id = 'wz_' + String(msgId).replace(/[^A-Za-z0-9_.~:@+-]/g, ''); await putDoc('chat', id, doc); out.push({ id, data: doc }); };
      if (text) await save(r, { text });
      if (fr && fr.ok) await save(fr, { type: /^image\//.test(file.type || '') ? 'image' : /^audio\//.test(file.type || '') ? 'voice' : /^video\//.test(file.type || '') ? 'video' : 'document', media_url: file.url, file_name: String(file.name || 'Файл').slice(0, 200) });
      if (file && fr && !fr.ok) return res.status(400).json({ error: 'Текст отправлен, файл — нет: ' + wzError(fr), sent: out });
      return res.json(Object.assign({ ok: true, sent: out }, out[0] || {}));
    }

    if (a === 'groups') {
      // Группы WhatsApp, из которых приходили сообщения (новые сверху), и к какой сделке каждая привязана
      const g = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&data->>group=eq.true&order=updated_at.desc&limit=300');
      const list = (Array.isArray(g.body) ? g.body : []).map(x => ({ id: x.id, name: x.data.name || 'Группа WhatsApp', lastAt: x.data.lastAt || '' }));
      const ids = list.map(x => x.id), linked = {};
      for (const gid of ids) { const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data->>title&limit=1&data->groups=cs.' + encodeURIComponent(JSON.stringify([gid]))); const d = Array.isArray(r.body) && r.body[0]; if (d) linked[gid] = { id: d.id, title: d.title }; }
      return res.json({ ok: true, list: list.map(x => Object.assign(x, { deal: linked[x.id] || null })) });
    }
    if (a === 'group-link') {
      // После привязки группы к сделке: её прежние сообщения без сделки переходят в эту сделку
      const b = body(req), gid = String(b.group || '');
      const row = await dealAs(token, b.deal);
      if (!row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      if (!(row.data.groups || []).includes(gid)) return res.status(400).json({ error: 'Группа не привязана к этой сделке.' });
      const q = await sb('/rest/v1/docs?col=eq.chat&select=id,data&limit=1000&data->>contact=eq.' + encodeURIComponent(gid));
      const rows = (Array.isArray(q.body) ? q.body : []).filter(x => !x.data.deal).map(x => ({ col: 'chat', id: x.id, data: Object.assign({}, x.data, { deal: row.id, owner: row.data.owner || '' }) }));
      for (const x of rows) await putDoc('chat', x.id, x.data);
      return res.json({ ok: true, moved: rows.length });
    }

    if (a === 'upload') {
      // Скриншот или голосовое из сделки: в открытое хранилище outgoing (ссылку забирает Wazzup), до 4 МБ
      const b = body(req), type = String(b.type || ''), data = String(b.data || '');
      if (!/^(image\/(png|jpeg|gif|webp)|audio\/(ogg|mp4|mpeg|webm))$/.test(type)) return res.status(400).json({ error: 'Такой файл отправить нельзя.' });
      const buf = Buffer.from(data, 'base64');
      if (!buf.length || buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: 'Файл больше 4 МБ.' });
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/webm': 'webm' }[type];
      const H = { apikey: SRV, Authorization: 'Bearer ' + SRV };
      await fetch(URL_ + '/storage/v1/bucket', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify({ id: 'outgoing', name: 'outgoing', public: true, file_size_limit: 10485760 }) }).catch(() => {});
      const path = user.id + '/' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex') + '.' + ext;
      const up = await fetch(URL_ + '/storage/v1/object/outgoing/' + path, { method: 'POST', headers: Object.assign({ 'Content-Type': type, 'x-upsert': 'false' }, H), body: buf });
      if (!up.ok) return res.status(500).json({ error: 'Файл не загрузился: ' + up.status });
      return res.json({ ok: true, url: URL_ + '/storage/v1/object/public/outgoing/' + path, type, name: (type.startsWith('audio') ? 'Голосовое' : 'Скриншот') + '.' + ext });
    }
    if (a === 'iframe') {
      // Окно чата Wazzup со всей перепиской клиента (история хранится в Wazzup). Пользователь Wazzup — сотрудник amoCRM,
      // поэтому берём его amoId (у перенесённых из amoCRM он есть), иначе id в «Брокс».
      const b = body(req);
      const row = await dealAs(token, b.deal);
      if (!row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const contact = row.data.contact ? await getDoc('contacts', row.data.contact) : null;
      const phone = contact && normPhone(contact.phoneNorm || contact.phone);
      const chatId = (contact && contact.chat_whatsapp) || phone;
      if (!chatId) return res.status(400).json({ error: 'У контакта нет телефона.' });
      // Пользователь окна — сотрудник «Брокс» в интеграции Wazzup по API (сотрудники amoCRM живут в другой интеграции Wazzup).
      if (contact) await wzContacts([await wzContactRow(row.data.contact, contact, row.data.owner, b.deal)]).catch(() => {});
      const wid = 'broks-' + user.id, name = String(me.name || 'Сотрудник').slice(0, 150);
      // Канал (наш номер) обязателен: без него Wazzup открывает «Просмотреть все диалоги», где писать нельзя
      const st = await settings(), usable = st.channels.filter(c => c.transport === 'whatsapp' && (!st.use || !st.use.length || st.use.includes(c.id))), live = usable.filter(c => c.state === 'active');
      const want = normPhone(b.from), ch = (want && live.find(c => normPhone(c.phone) === want)) || live.find(c => contact && c.id === contact.wzch_whatsapp) || live[0] || usable[0];
      const active = Object.assign({ chatType: 'whatsapp', chatId }, ch ? { channelId: ch.id } : {});
      const open = () => wz('POST', 'iframe', { user: { id: wid, name }, scope: 'card', filter: [{ chatType: 'whatsapp', chatId }], activeChat: active });
      let r = await open();
      if (!r.ok) { const u = await wz('POST', 'users', [{ id: wid, name }]); r = await open(); if (!r.ok) r.usersStatus = u.status; }
      if (!r.ok || !r.body || !r.body.url) return res.status(400).json({ error: 'Wazzup не открыл чат: ' + wzError(r), users: r.usersStatus });
      return res.json({ ok: true, url: r.body.url });
    }

    if (a === 'iframe-all') {
      // Все чаты сотрудника (пункт «Wazzup» в меню). Пользователь Wazzup тот же, что у окна чата из сделки.
      const wid = 'broks-' + user.id, name = String(me.name || 'Сотрудник').slice(0, 150);
      const open = () => wz('POST', 'iframe', { user: { id: wid, name }, scope: 'global' });
      let r = await open();
      if (!r.ok) { await wz('POST', 'users', [{ id: wid, name }]); r = await open(); }
      if (r.status === 403) return res.status(400).json({ error: 'Wazzup не разрешил открыть окно чатов по этому API-ключу (FORBIDDEN). Скорее всего, аккаунт Wazzup ещё подключён к amoCRM, а окно чатов Wazzup даёт только одной CRM. Нужно отключить интеграцию с amoCRM в кабинете Wazzup или спросить поддержку Wazzup, как включить окно чатов для интеграции по API.' });
      if (!r.ok || !r.body || !r.body.url) return res.status(400).json({ error: 'Wazzup не открыл чаты: ' + wzError(r) });
      return res.json({ ok: true, url: r.body.url });
    }

    if (a === 'sync-contacts') {
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const after = String((req.query && req.query.after) || ''), lim = 1000, since = new Date(Date.now() - 180 * 864e5).toISOString();
      const r = await sb('/rest/v1/docs?col=eq.deals&select=id,owner:data->>owner,contact:data->>contact,stage:data->>stage,upd:data->>updatedAt&order=id&limit=' + lim + (after ? '&id=gt.' + encodeURIComponent(after) : ''));
      const ds = Array.isArray(r.body) ? r.body : [];
      if (!r.ok) return res.status(500).json({ error: 'База не отдала сделки: ' + r.status });
      // по контакту — его самая свежая рабочая сделка
      const best = {};
      ds.forEach(d => { if (!d.contact) return; const open = !['won', 'lost', 'cold'].includes(d.stage); if (!open && (d.upd || '') < since) return;
        const p = best[d.contact]; if (!p || (open && !p.open) || (open === p.open && (d.upd || '') > (p.upd || ''))) best[d.contact] = { id: d.id, owner: d.owner, upd: d.upd, open }; });
      const ids = Object.keys(best), rows = [];
      for (let i = 0; i < ids.length; i += 150) {
        const q = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&id=in.(' + ids.slice(i, i + 150).map(encodeURIComponent).join(',') + ')');
        for (const c of (Array.isArray(q.body) ? q.body : [])) rows.push(await wzContactRow(c.id, c.data, best[c.id].owner, best[c.id].id));
      }
      const out = await wzContacts(rows);
      return res.json({ ok: true, deals: ds.length, last: ds.length ? ds[ds.length - 1].id : after, done: ds.length < lim, contacts: rows.filter(Boolean).length, pushed: out.ok, error: out.err });
    }
    if (a === 'probe') {
      // Проверка прав ключа на отправку: сообщение через удалённый (заблокированный) канал никуда не уходит.
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const st = await settings(); const dead = st.channels.find(c => c.transport === 'whatsapp' && c.state !== 'active');
      if (!dead) return res.json({ ok: false, error: 'Нет неактивного канала для безопасной проверки' });
      const r = await wz('POST', 'message', { channelId: dead.id, chatType: 'whatsapp', chatId: dead.phone || '70000000000', text: 'Проверка прав API' });
      return res.json({ ok: r.ok, status: r.status, body: r.body });
    }

    if (a === 'dump' || a === 'dump-status') {
      // Выгрузка старой переписки (Wazzup API v2, tech.wazzup24.com): задача за период -> статус -> ссылка на CSV.
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const b = body(req);
      const url = a === 'dump' ? 'https://tech.wazzup24.com/v2/messages/messages_dump' : 'https://tech.wazzup24.com/v2/messages/messages_dump/' + encodeURIComponent(String(b.id || ''));
      const r = await fetch(url, { method: a === 'dump' ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: a === 'dump' ? JSON.stringify(Object.assign({ start_at: b.start, end_at: b.end }, b.channel ? { channel_id: b.channel } : {})) : undefined });
      const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { j = text.slice(0, 300); }
      return res.status(r.ok ? 200 : 400).json({ ok: r.ok, status: r.status, data: j });
    }

    if (a === 'setup') {
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const c = await wz('GET', 'channels');
      if (!c.ok) return res.status(400).json({ error: c.status === 401 ? 'Wazzup не принял API-ключ. Проверьте WAZZUP_API_KEY в Vercel.' : wzError(c) });
      const channels = (Array.isArray(c.body) ? c.body : []).map(x => ({ id: x.channelId, transport: x.transport, phone: x.plainId || '', state: x.state || '', name: x.name || '' }));
      await putDoc('config', 'messaging_wz', { channels, at: new Date().toISOString() });
      // Все сотрудники — пользователи Wazzup: в кабинете Wazzup им выбирают роли, без роли окно чатов не пускает
      const mr = await sb('/rest/v1/docs?col=eq.members&select=id,data');
      const people = (Array.isArray(mr.body) ? mr.body : []).filter(x => x.data && !x.data.blocked && !x.data.pending)
        .map(x => ({ id: 'broks-' + x.id, name: String(x.data.name || x.data.email || 'Сотрудник').slice(0, 150) }));
      let users = null;
      for (let i = 0; i < people.length; i += 100) { const u = await wz('POST', 'users', people.slice(i, i + 100)); users = u.ok ? (users || 0) + people.slice(i, i + 100).length : wzError(u); if (!u.ok) break; }
      let hook = null;
      if (body(req).hook) {
        const w = await wz('PATCH', 'webhooks', { webhooksUri: RELAY + '&k=' + hookToken(), subscriptions: { messagesAndStatuses: true, contactsAndDealsCreation: false } });
        hook = w.ok ? 'ok' : wzError(w);
      }
      return res.json({ ok: true, channels, hook, users });
    }

    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    console.error('wz', a, e);
    return res.status(502).json({ error: e.message || 'Wazzup не отвечает. Повторите позже.' });
  }
};
