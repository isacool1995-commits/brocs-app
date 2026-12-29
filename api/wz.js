// Wazzup (API v3, api.wazzup24.com): WhatsApp, Telegram, MAX и другие мессенджеры в сделках «Брокс».
// hook — вебхук Wazzup (сообщения и статусы), send — отправка из сделки, setup — каналы и адрес вебхука (администратор).
const crypto = require('crypto');
const { URL_, ANON, SRV, caller, getDoc, putDoc, body, configured, isAdmin, sb } = require('./_sb');
const { bumpUnread, normPhone, findContact, openDealFor, lastDealFor, closedDealFor, dealForClient, firstStage, newDealOwner, newId } = require('./_chat');
const { notifyDeal } = require('./_push');
const { distLead, distReassign } = require('./_dist');
const { applySource } = require('./_source');
const agent = require('./_agent');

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

// Сделка в Wazzup: выпадающий список «Сделки» в окне чата. Контакт сделки должен уже быть в Wazzup.
async function wzDealRow(dealId, d, cid) {
  const ms = await activeMembers();
  const who = ms.has(d.owner) ? d.owner : await newDealOwner();
  if (!who || !ms.has(who) || !cid) return null;
  return { id: String(dealId).slice(0, 100), responsibleUserId: 'broks-' + who, name: String(d.title || 'Сделка').slice(0, 200),
    uri: 'https://brocs-app.vercel.app/#deals?o=deal:' + encodeURIComponent(dealId), contacts: [String(cid).slice(0, 64)], closed: ['won', 'lost', 'cold'].includes(d.stage) };
}
async function wzDeals(rows) {
  rows = rows.filter(Boolean); let ok = 0, err = '';
  for (let i = 0; i < rows.length; i += 100) { const r = await wz('POST', 'deals', rows.slice(i, i + 100)); if (r.ok) ok += rows.slice(i, i + 100).length; else err = wzError(r); }
  return { ok, err };
}

// Новый ответственный сделки — в Wazzup (контакты сделки и сама сделка), чтобы уведомления шли ему
async function wzOwnerSync(dealId, d) {
  try { const crows = [], drows = [];
    for (const cid of [d.contact].concat(d.contacts || []).filter(Boolean)) { const c = await getDoc('contacts', cid); if (!c || c.group) continue;
      const row = await wzContactRow(cid, c, d.owner, dealId); if (row) { crows.push(row); if (cid === d.contact) drows.push(await wzDealRow(dealId, d, cid)); } }
    await wzContacts(crows); await wzDeals(drows); } catch (e) {}
}

async function settings() {
  const m = (await getDoc('config', 'messaging')) || {};
  const ch = (await getDoc('config', 'messaging_wz')) || {};
  return { paused: !!m.paused, use: Array.isArray(m.wzChannels) ? m.wzChannels : null, channels: ch.channels || [] };
}

// Первый ответ клиента в сделке, которую создало наше исходящее: распределяем, если ответственного никто не менял
// (стоит ответственный по умолчанию), сделка в «Brocs» и создана не раньше 3 дней назад. Меняет d; возвращает итог распределения или null.
async function distOnReply(d, m, st) {
  const at = d.distWait; delete d.distWait;
  if ((d.pipeline || 'main') !== 'main' || Date.now() - Date.parse(at) > 3 * 864e5) return null;
  const def = await newDealOwner();
  if (d.owner && d.owner !== def) return null;
  const dl = await distLead(m.text, 'main'); if (!dl) return null;
  if (dl.stage && d.stage === await firstStage()) d.stage = dl.stage;
  d.owner = dl.owner; d.dist = dl.dist; d.notes = (d.notes || []).concat([Object.assign({}, dl.note, { text: dl.note.text + ' — клиент ответил на приветствие' })]);
  const src = await applySource(d, { kind: 'wa', wa: (st.channels.find(c => c.id === m.channelId) || {}).phone }).catch(() => '');
  if (src) d.notes = d.notes.concat([{ sys: true, by: '', at: new Date().toISOString(), text: '«Источник»: ' + src + ' — автоматически' }]);
  return dl;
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
  // Открытая сделка — у этого контакта или у любого контакта с тем же номером (дубли); новую сделку создаём, только если номера в CRM нет вообще
  const fc = await dealForClient(contact.id, phone, channel, chatId);
  let deal = fc.deal;
  if (!deal && dir === 'out') deal = await lastDealFor(fc.other || contact.id); // написали клиенту без открытой сделки — в его последнюю, как в amoCRM
  if (!deal && dir === 'in') deal = await closedDealFor(fc.other || contact.id, NAMES[channel] || channel, now);
  let dist = null;
  const created = !deal;
  if (!deal) {
    dist = dir === 'in' ? await distLead(m.text, 'main') : null;
    const owner = dist ? dist.owner : await newDealOwner();
    deal = { id: newId(), data: {
      title: (NAMES[channel] || channel) + ': ' + cdata.name, budget: 0, pipeline: 'main', stage: (dist && dist.stage) || await firstStage(),
      owner, contact: contact.id, company: cdata.company || '', tags: [NAMES[channel] || channel], f: {}, createdAt: now, updatedAt: now,
      notes: [{ sys: true, by: '', at: now, text: 'Сделка создана из ' + (dir === 'in' ? 'входящего' : 'исходящего') + ' сообщения ' + (NAMES[channel] || channel) }].concat(dist ? [dist.note] : owner ? [{ sys: true, kind: 'owner', by: '', to: owner, at: now, text: 'Ответственный: назначен автоматически' }] : [])
    } };
    if (dist) deal.data.dist = dist.dist;
    // Сделку создало наше исходящее (автоприветствие WhatsApp на рекламу «Написать в WhatsApp» приходит раньше сообщения клиента):
    // распределяем её, когда клиент ответит
    if (dir === 'out') deal.data.distWait = now;
    if (dir === 'in') { const src = await applySource(deal.data, { kind: 'wa', wa: (st.channels.find(c => c.id === m.channelId) || {}).phone }); if (src) deal.data.notes = (deal.data.notes || []).concat([{ sys: true, by: '', at: new Date().toISOString(), text: '«Источник»: ' + src + ' — автоматически' }]); }
  }
  const ddata = Object.assign({}, deal.data, { updatedAt: new Date().toISOString(), lastMsgAt: now });
  const chInfo = st.channels.find(c => c.id === m.channelId) || {};
  // Новая заявка на номер ИИ (или первый ответ на автоприветствие) — сделку ведёт ИИ
  if (dir === 'in' && channel === 'whatsapp' && (created || ddata.distWait)) await agent.maybeStart(ddata, chInfo.phone).catch(() => false);
  if (dir === 'in' && !dist && ddata.distWait) dist = await distOnReply(ddata, m, st).catch(() => null);
  if (dir === 'in' && !dist) await distReassign(deal.id, ddata, m.text).catch(() => false);
  if (dir === 'in') bumpUnread(ddata);
  await putDoc('deals', deal.id, ddata);
  if (channel === 'whatsapp') await wzContacts([await wzContactRow(contact.id, cdata, ddata.owner, deal.id)]).then(() => wzDealRow(deal.id, ddata, contact.id)).then(x => wzDeals([x])).catch(() => {});
  const typeMap = { image: 'image', video: 'video', audio: 'voice', document: 'document' };
  await putDoc('chat', id, {
    deal: deal.id, contact: contact.id, owner: ddata.owner || '', channel, dir,
    text: String(m.text || '').slice(0, 8000) || (m.type === 'missing_call' ? '📞 Пропущенный звонок в ' + (NAMES[channel] || channel) : ''),
    type: typeMap[m.type] || (m.type === 'text' ? 'text' : m.type || 'text'), media_url: m.contentUri || '', file_name: '',
    from: chInfo.phone || '', chatId, name: ct.name || '', source: dir === 'in' ? '' : (m.sentFromApp ? 'phone' : m.authorName ? 'amo' : 'phone'),
    by: '', msgId: m.messageId, status: dir === 'in' ? '' : (m.status || 'sent'), provider: 'wazzup', at: now
  });
  if (dir === 'in') await autoOnMessage(deal.id, ddata, m.text).catch(() => {});
  if (dir === 'in') await agent.onIncoming(deal.id, ddata).catch(() => {});
  else if (m.sentFromApp || !m.authorName) await agent.onOutgoing(deal.id, ddata).catch(() => {}); // менеджер написал с телефона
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
  if (dir === 'in') bumpUnread(ddata);
  await putDoc('deals', deal.id, ddata);
  if (dir === 'in') await notifyDeal(deal.id, ddata, { kind: 'msg', title: '👥 ' + (((ddata.groupNames || {})[gid]) || gdata.name) + ' · WhatsApp', body: String(m.text || '').slice(0, 200) || '📎 Файл' }).catch(() => {});
  return 'группа';
}

// ── Цифровая воронка (триггеры этапов, как в amoCRM) ──
// Ночная копия в Google Диск: секретная ссылка для скрипта Google; «соль» в config/backup — сменить ссылку
const backupToken = salt => crypto.createHmac('sha256', SRV).update('broks-backup:' + (salt || '')).digest('hex').slice(0, 40);
async function backupOk(req) { const k = String((req.query && req.query.k) || ''), want = backupToken(((await getDoc('config', 'backup')) || {}).salt);
  return k.length === want.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want)); }
const pgq = v => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
// Часть копии: строки docs по порядку (col, id) после курсора «col|id», до ~12 МБ; ответ — gzip, курсор следующей части в X-Next
async function backupPart(after) {
  const zlib = require('zlib'), t0 = Date.now(), out = []; let size = 0, cur = null, done = false;
  if (after) { const i = String(after).indexOf('|'); cur = [String(after).slice(0, i), String(after).slice(i + 1)]; }
  // Двумя простыми запросами вместо одного с «или»: так база сразу идёт по ключу (col, id) с нужного места.
  // С «или» она каждый раз перебирала строки от начала таблицы, и к середине копии запрос не успевал (ошибка 500).
  const sel = '/rest/v1/docs?select=col,id,updated_at,data&limit=1000';
  const page = async () => {
    if (!cur) return sb(sel + '&order=col.asc,id.asc');
    const a = await sb(sel + '&col=eq.' + encodeURIComponent(cur[0]) + '&id=gt.' + encodeURIComponent(cur[1]) + '&order=id.asc');
    if (!Array.isArray(a.body) || a.body.length) return a;
    return sb(sel + '&col=gt.' + encodeURIComponent(cur[0]) + '&order=col.asc,id.asc');
  };
  while (size < 12e6 && Date.now() - t0 < 30000) {
    const r = await page();
    if (!Array.isArray(r.body)) throw new Error('База не ответила: ' + r.status);
    if (!r.body.length) { done = true; break; }
    for (const x of r.body) { const line = JSON.stringify(x); out.push(line); size += line.length; }
    const last = r.body[r.body.length - 1]; cur = [last.col, last.id];
  }
  return { gz: zlib.gzipSync(Buffer.from(out.join('\n'), 'utf8')), rows: out.length, next: done ? '' : cur[0] + '|' + cur[1] };
}
// Файлы из хранилища (вложения сообщений и шаблонов): список с открытыми ссылками
async function backupFiles() {
  const list = [];
  for (const bucket of ['outgoing', 'templates']) {
    const walk = async (prefix, depth) => { for (let off = 0; off < 20000; off += 1000) {
      const r = await sb('/storage/v1/object/list/' + bucket, { method: 'POST', body: JSON.stringify({ prefix, limit: 1000, offset: off, sortBy: { column: 'name', order: 'asc' } }) });
      const items = Array.isArray(r.body) ? r.body : [];
      for (const it of items) { const p = (prefix ? prefix + '/' : '') + it.name;
        if (!it.id) { if (depth < 3) await walk(p, depth + 1); }
        else list.push({ bucket, path: p, size: (it.metadata && it.metadata.size) || 0, url: URL_ + '/storage/v1/object/public/' + bucket + '/' + p.split('/').map(encodeURIComponent).join('/') }); }
      if (items.length < 1000) break; } };
    await walk('', 0);
  }
  return list;
}
const autoToken = () => crypto.createHmac('sha256', SRV).update('broks-auto').digest('hex').slice(0, 40);
const isoZ = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
// Сообщение клиенту сделки в WhatsApp от имени бота
async function autoSend(deal, d, text) {
  const st = await settings(), contact = d.contact ? await getDoc('contacts', d.contact) : null;
  if (!contact) return 'нет контакта';
  const chatId = contact.chat_whatsapp || normPhone(contact.phoneNorm || contact.phone);
  if (!chatId) return 'нет телефона';
  const usable = st.channels.filter(c => c.transport === 'whatsapp' && (!st.use || !st.use.length || st.use.includes(c.id))), live = usable.filter(c => c.state === 'active');
  const ch = live.find(c => c.id === contact.wzch_whatsapp) || live[0]; if (!ch) return 'нет канала WhatsApp';
  const name = String(contact.name || '').trim().split(/\s+/)[0] || '';
  const body = String(text || '').split('{имя}').join(name).split('{сделка}').join(d.title || '').trim().slice(0, 4000); if (!body) return 'пустое сообщение';
  const r = await wz('POST', 'message', { channelId: ch.id, chatType: 'whatsapp', chatId, text: body, crmMessageId: newId() });
  if (!r.ok) return 'Wazzup: ' + wzError(r);
  const msgId = (r.body && r.body.messageId) || newId(), now = new Date().toISOString();
  await putDoc('chat', 'wz_' + String(msgId).replace(/[^A-Za-z0-9_.~:@+-]/g, ''), { deal, contact: d.contact, owner: d.owner || '', channel: 'whatsapp', dir: 'out', text: body, type: 'text',
    from: ch.phone || '', chatId, source: 'bot', amoBy: 'Salesbot', by: '', msgId, status: 'sent', provider: 'wazzup', at: now });
  return '';
}
// ИИ-продавец в режиме «Отвечает сам»: сообщение (и файл) клиенту item.to с номера ИИ. Возвращает '' или причину ошибки.
async function aiSend(dealId, d, item, file) {
  const st = await settings(), cid = item.to || d.contact, contact = cid ? await getDoc('contacts', cid) : null;
  if (!contact) return 'нет контакта';
  const chatId = contact.chat_whatsapp || normPhone(contact.phoneNorm || contact.phone) || normPhone(item.toPhone);
  if (!chatId) return 'нет телефона';
  const live = st.channels.filter(c => c.transport === 'whatsapp' && c.state === 'active' && (!st.use || !st.use.length || st.use.includes(c.id)));
  const want = normPhone((d.ai && d.ai.phone) || '');
  const ch = (want && live.find(c => normPhone(c.phone) === want)) || live.find(c => c.id === contact.wzch_whatsapp) || live[0];
  if (!ch) return 'нет канала WhatsApp';
  const one = async extra => { const r = await wz('POST', 'message', Object.assign({ channelId: ch.id, chatType: 'whatsapp', chatId, crmMessageId: newId() }, extra)).catch(e => ({ ok: false, body: { description: e.message } }));
    return r.ok ? { id: (r.body && r.body.messageId) || newId() } : { err: 'Wazzup: ' + wzError(r) }; };
  const now = new Date().toISOString(), base = { deal: dealId, contact: cid, owner: d.owner || '', channel: 'whatsapp', dir: 'out', from: ch.phone || '', chatId, source: 'ai', ai: true, by: '', status: 'sent', provider: 'wazzup', at: now };
  const key = id => 'wz_' + String(id).replace(/[^A-Za-z0-9_.~:@+-]/g, '');
  const r = await one({ text: item.text }); if (r.err) return r.err;
  await putDoc('chat', key(r.id), Object.assign({}, base, { msgId: r.id, text: item.text, type: 'text' }));
  if (file && file.url) { const f = await one({ contentUri: file.url }); if (!f.err) await putDoc('chat', key(f.id), Object.assign({}, base, { msgId: f.id, text: '', type: 'document', media_url: file.url, file_name: String(file.name || 'Договор').slice(0, 200) })); }
  return '';
}
// Бот: блоки {id:{type,next,...}}; задание хранит текущий блок; «Прерыватель» ждёт ответа клиента или таймера
async function runBot(j, d, bot) {
  const jd = j.data, blocks = bot.blocks || {}; let id = jd.block || bot.start, guard = 0, sent = 0;
  const save = (extra) => putDoc('autojob', j.id, Object.assign({}, jd, extra));
  const ownerOf = o => o && o !== 'deal' ? o : d.owner || '';
  while (id && blocks[id] && guard++ < 25) {
    const b = blocks[id];
    if (b.type === 'msg') {
      const btns = (b.buttons || []).filter(x => String(x || '').trim());
      const text = String(b.text || '') + (btns.length ? '\n\n' + btns.map((x, i) => (i + 1) + '. ' + x).join('\n') : '') + (b.url ? '\n' + b.url : '');
      const err = await autoSend(jd.deal, d, text); if (err) return { status: 'error', why: 'блок ' + id + ': ' + err }; sent++;
      id = b.next;
    } else if (b.type === 'wait') {
      const conds = Array.isArray(b.conds) ? b.conds : [], timer = conds.find(c => c.t === 'timer');
      if (jd.waitAt === id && jd.resume === 'reply') {
        const txt = String(jd.replyText || '').trim().toLowerCase(), num = parseInt(txt, 10);
        const prevMsg = Object.values(blocks).find(x => x.type === 'msg' && x.next === id), btns = (prevMsg && prevMsg.buttons) || [];
        const pick = conds.find(c => c.t === 'text' && c.v && (txt.includes(String(c.v).toLowerCase()) || (num && btns[num - 1] && String(btns[num - 1]).toLowerCase() === String(c.v).toLowerCase())))
          || conds.find(c => c.t === 'reply');
        if (!pick) { await save({ status: 'wait', resume: '', replyText: '', runAt: jd.timerAt || isoZ(Date.now() + 30 * 864e5) }); return { status: 'keep' }; }
        jd.resume = ''; jd.waitAt = ''; id = pick.next;
      } else if (jd.waitAt === id) { // время вышло
        jd.resume = ''; jd.waitAt = ''; id = timer ? timer.next : '';
      } else { // встали на прерыватель — ждём
        const mins = timer ? Math.max(1, (Number(timer.h) || 0) * 60 + (Number(timer.m) || 0) + (Number(timer.d) || 0) * 1440) : 30 * 1440, runAt = isoZ(Date.now() + mins * 60000);
        await save({ status: 'wait', block: id, waitAt: id, waitReply: conds.some(c => c.t !== 'timer'), timerAt: runAt, runAt, resume: '', since: new Date().toISOString() });
        return { status: 'keep' };
      }
    } else if (b.type === 'task') {
      const add = Number(b.dueMin) || 0; let due = new Date(Date.now() + add * 60000);
      if (b.due === 'eod') { due = new Date(Date.now() + 5 * 3600000); due.setUTCHours(23, 59, 0, 0); due = new Date(due.getTime() - 5 * 3600000); }
      await putDoc('tasks', newId(), { text: String(b.text || '').slice(0, 2000), type: b.ttype || 'Связаться', due: due.toISOString(), owner: ownerOf(b.owner), deal: jd.deal, done: false, createdAt: new Date().toISOString(), by: '', auto: bot.id });
      await autoNote(jd.deal, d, 'Бот «' + (bot.name || '') + '» поставил задачу'); await putDoc('deals', jd.deal, d);
      id = b.next;
    } else if (b.type === 'stage') {
      const [np, ns] = String(b.to || '').split('|'); if (np && ns) { d.pipeline = np; d.stage = ns; if (ns === 'won' || ns === 'lost') d.closedAt = new Date().toISOString(); else delete d.closedAt;
        await autoNote(jd.deal, d, 'Бот «' + (bot.name || '') + '» сменил этап'); await putDoc('deals', jd.deal, d); }
      id = b.next;
    } else if (b.type === 'owner') {
      if (b.to && b.to !== d.owner) { d.owner = b.to; await autoNote(jd.deal, d, 'Бот «' + (bot.name || '') + '» сменил ответственного'); await putDoc('deals', jd.deal, d); await wzOwnerSync(jd.deal, d); }
      id = b.next;
    } else if (b.type === 'note') {
      await autoNote(jd.deal, d, String(b.text || '').slice(0, 2000)); await putDoc('deals', jd.deal, d); id = b.next;
    } else break;
  }
  return { status: 'done' };
}
async function autoNote(id, d, text) { const now = new Date().toISOString(); d.notes = (d.notes || []).concat([{ sys: true, by: '', at: now, text: '⚙ ' + text }]); d.updatedAt = now; }
async function autoRun() {
  const cfgDoc = (await getDoc('config', 'automations')) || {}, list = Array.isArray(cfgDoc.list) ? cfgDoc.list : [];
  const q = await sb('/rest/v1/docs?col=eq.autojob&select=id,data&data->>status=eq.wait&data->>runAt=lte.' + encodeURIComponent(isoZ(Date.now())) + '&order=updated_at.asc&limit=40');
  const jobs = Array.isArray(q.body) ? q.body : [], out = { jobs: jobs.length, done: 0, skip: 0, err: 0 };
  const t0 = Date.now();
  for (const j of jobs) {
    if (Date.now() - t0 > 45000) break;
    const jd = j.data, fin = async (status, extra) => { await putDoc('autojob', j.id, Object.assign({}, jd, { status, doneAt: new Date().toISOString() }, extra || {})); out[status === 'done' ? 'done' : status === 'skip' ? 'skip' : 'err']++; };
    // ИИ-продавец: ответ модели идёт до ~30 с, поэтому новое такое задание начинаем только в первые 15 с прогона
    if (jd.kind === 'ai' || jd.kind === 'ainudge') {
      if (Date.now() - t0 > 15000) continue;
      await putDoc('autojob', j.id, Object.assign({}, jd, { status: 'run' }));
      try { const r = await agent.runJob(j, { send: aiSend }); if (r.status === 'keep') out.done++; else await fin(r.status, r.why ? { why: r.why } : {}); }
      catch (e) { await fin('error', { why: 'ИИ: ' + String(e.message || e).slice(0, 200) }); }
      continue;
    }
    await putDoc('autojob', j.id, Object.assign({}, jd, { status: 'run' }));
    const t = jd.trig === 'manual' ? { type: 'bot', bot: jd.bot, id: 'manual' } : list.find(x => x.id === jd.trig);
    if (!t || (t.on === false && !jd.block)) { await fin('skip', { why: 'триггер выключен или удалён' }); continue; }
    const d = await getDoc('deals', jd.deal);
    if (!d) { await fin('skip', { why: 'сделки нет' }); continue; }
    // ушла с этапа — задание этого этапа не выполняем (как в amoCRM)
    if (jd.trig !== 'manual' && !jd.block && (d.stage !== jd.stage || (d.pipeline || 'main') !== jd.pipe)) { await fin('skip', { why: 'сделка уже на другом этапе' }); continue; }
    // условие триггера «Для всех сделок, у которых…»: тег
    if (!jd.block && t.condTag && !(d.tags || []).some(x => String(x).toLowerCase() === String(t.condTag).toLowerCase())) { await fin('skip', { why: 'не подходит под условие (тег)' }); continue; }
    try {
      if (t.type === 'bot' && t.bot) {
        const bots = ((await getDoc('config', 'bots')) || {}).list || [], bot = bots.find(x => x.id === t.bot);
        if (!bot) { await fin('skip', { why: 'бот удалён' }); continue; }
        if (!jd.block) { await autoNote(jd.deal, d, 'Запущен бот «' + (bot.name || 'бот') + '»'); await putDoc('deals', jd.deal, d); }
        const r = await runBot(j, d, bot);
        if (r.status === 'keep') { out.done++; continue; }
        if (r.status === 'error') { await fin('error', { why: r.why }); continue; }
      } else if (t.type === 'bot') {
        const steps = Array.isArray(t.steps) ? t.steps : []; let i = jd.step || 0, err = '';
        // клиент ответил после начала бота — останавливаемся
        if (t.stopOnReply && jd.since) { const rr = await sb('/rest/v1/docs?col=eq.chat&select=id&limit=1&data->>deal=eq.' + encodeURIComponent(jd.deal) + '&data->>dir=eq.in&data->>at=gt.' + encodeURIComponent(jd.since)); if (Array.isArray(rr.body) && rr.body.length) { await fin('skip', { why: 'клиент ответил — бот остановлен' }); continue; } }
        for (; i < steps.length; i++) {
          const st = steps[i] || {};
          if (st.t === 'wait') { const next = Object.assign({}, jd, { step: i + 1, status: 'wait', since: jd.since || new Date().toISOString(), runAt: isoZ(Date.now() + Math.max(1, Number(st.min) || 1) * 60000) });
            await putDoc('autojob', 'aj_' + crypto.randomBytes(12).toString('hex'), next); break; }
          if (st.t === 'msg') { err = await autoSend(jd.deal, d, st.text); if (err) break; }
        }
        if (err) { await fin('error', { why: err }); continue; }
        if (!jd.step) { await autoNote(jd.deal, d, 'Salesbot «' + (t.name || 'бот') + '» запущен'); await putDoc('deals', jd.deal, d); }
      } else if (t.type === 'task') {
        const now = Date.now(), add = Number(t.dueMin) || 0; let due = new Date(now + add * 60000);
        if (t.due === 'eod') { due = new Date(now + 5 * 3600000); due.setUTCHours(23, 59, 0, 0); due = new Date(due.getTime() - 5 * 3600000); }
        const owner = t.owner && t.owner !== 'deal' ? t.owner : d.owner || '';
        await putDoc('tasks', newId(), { text: String(t.text || '').slice(0, 2000), type: t.ttype || 'Связаться', due: due.toISOString(), owner, deal: jd.deal, done: false, createdAt: new Date().toISOString(), by: '', auto: t.id });
        await autoNote(jd.deal, d, 'Поставлена задача' + (t.text ? ': ' + String(t.text).slice(0, 80) : '')); await putDoc('deals', jd.deal, d);
      } else if (t.type === 'stage') {
        const [np, ns] = String(t.to || '').split('|'); if (!np || !ns) { await fin('error', { why: 'не выбран этап' }); continue; }
        d.pipeline = np; d.stage = ns; if (ns === 'won' || ns === 'lost') d.closedAt = new Date().toISOString(); else delete d.closedAt;
        await autoNote(jd.deal, d, 'Этап изменён автоматически' + (t.name ? ' (' + t.name + ')' : '')); await putDoc('deals', jd.deal, d);
      } else if (t.type === 'owner') {
        const pool = (Array.isArray(t.pool) ? t.pool : []).filter(Boolean); if (!pool.length) { await fin('error', { why: 'не выбран сотрудник' }); continue; }
        const stt = (await getDoc('config', 'autostate')) || {}, k = 'rr_' + t.id, idx = (Number(stt[k]) || 0) % pool.length; stt[k] = idx + 1; await putDoc('config', 'autostate', stt);
        const to = pool[idx]; if (to !== d.owner) { d.owner = to; await autoNote(jd.deal, d, 'Ответственный назначен автоматически'); await putDoc('deals', jd.deal, d); await wzOwnerSync(jd.deal, d); }
      } else if (t.type === 'webhook') {
        if (!/^https:\/\//.test(String(t.url || ''))) { await fin('error', { why: 'адрес webhook должен начинаться с https://' }); continue; }
        const r = await fetch(t.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: jd.event || 'stage', deal: Object.assign({ id: jd.deal }, d, { notes: undefined }) }), signal: AbortSignal.timeout(10000) }).catch(e => ({ ok: false, status: e.message }));
        if (!r.ok) { await fin('error', { why: 'webhook ответил ' + r.status }); continue; }
      }
      await fin('done');
    } catch (e) { await fin('error', { why: String(e.message || e).slice(0, 200) }); }
  }
  return out;
}
// Входящее сообщение по сделке — триггеры этапа «При входящем сообщении»
async function autoOnMessage(dealId, d, text) {
  const w = await sb('/rest/v1/docs?col=eq.autojob&select=id,data&data->>deal=eq.' + encodeURIComponent(dealId) + '&data->>status=eq.wait&data->>waitReply=eq.true&limit=10');
  for (const j of (Array.isArray(w.body) ? w.body : [])) await putDoc('autojob', j.id, Object.assign({}, j.data, { resume: 'reply', replyText: String(text || '').slice(0, 500), runAt: isoZ(Date.now()) }));
  const cfgDoc = (await getDoc('config', 'automations')) || {}, list = Array.isArray(cfgDoc.list) ? cfgDoc.list : [];
  const pid = d.pipeline || 'main', now = Date.now();
  for (const t of list.filter(x => x.on !== false && x.when === 'msg' && x.pipe === pid && x.stage === d.stage))
    await putDoc('autojob', 'aj_' + crypto.randomBytes(12).toString('hex'), { deal: dealId, trig: t.id, pipe: pid, stage: d.stage, step: 0, status: 'wait', event: 'msg', runAt: isoZ(now + (Number(t.delay) || 0) * 60000), at: isoZ(now) });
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

    if (a === 'autorun') {
      const k = String((req.query && req.query.k) || ''), want = autoToken();
      if (k.length !== want.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want))) return res.status(403).json({ error: 'Нет доступа.' });
      return res.json(Object.assign({ ok: true }, await autoRun()));
    }

    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (a === 'backup' || a === 'backup-files' || a === 'backup-done') {
      // Ночная копия: вызывает скрипт Google в аккаунте владельца по секретной ссылке
      if (!(await backupOk(req))) return res.status(403).json({ error: 'Нет доступа: ссылка неверная или её сменили в «Настройках».' });
      const q = req.query || {};
      if (a === 'backup-files') return res.json({ ok: true, files: await backupFiles() });
      if (a === 'backup-done') { await putDoc('config', 'backup_last', { at: new Date().toISOString(), day: String(q.day || '').slice(0, 10), parts: Number(q.parts) || 0, rows: Number(q.rows) || 0, mb: Number(q.mb) || 0, files: Number(q.files) || 0 }); return res.json({ ok: true }); }
      if (q.check) return res.json({ ok: true });
      const p = await backupPart(String(q.after || ''));
      res.setHeader('Content-Type', 'application/gzip'); res.setHeader('X-Next', encodeURIComponent(p.next)); res.setHeader('X-Rows', String(p.rows)); res.setHeader('Cache-Control', 'no-store');
      return res.status(200).end(p.gz);
    }
    const user = await caller(req);
    if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
    const me = await getDoc('members', user.id);
    if (!me || me.blocked) return res.status(403).json({ error: 'Нет доступа.' });
    if (a === 'backup-link') {
      // Ссылка для скрипта Google Диска (только администратор); new=1 — сменить ссылку, старая перестаёт работать
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      let cfg = (await getDoc('config', 'backup')) || {};
      if (req.query && req.query.new) { cfg = Object.assign({}, cfg, { salt: crypto.randomBytes(8).toString('hex') }); await putDoc('config', 'backup', cfg); }
      return res.json({ ok: true, url: 'https://' + req.headers.host + '/api/wz?k=' + backupToken(cfg.salt), last: (await getDoc('config', 'backup_last')) || null });
    }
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
      // черновик ИИ — тому, кто написал последним (его контакт может быть дублем, не записанным в сделку)
      const cid = b.to && (b.to === row.data.contact || (row.data.contacts || []).includes(b.to) || (row.data.groups || []).includes(b.to) || (b.ai && row.data.aiDraft && (row.data.aiDraft.to === b.to || (row.data.aiDraft.items || []).some(i => i.to === b.to)))) ? b.to : row.data.contact;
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
      // Ровно одна попытка: CRM никогда не отправляет сообщение повторно сама. Не вышло — в чате пометка «⚠ не доставлено»
      // с причиной, текст остаётся в поле, сотрудник решает сам, отправлять ли ещё раз. Сотрудника заводим в Wazzup заранее.
      await wz('POST', 'users', [{ id: wid, name: String(me.name || 'Сотрудник').slice(0, 150) }]).catch(() => null);
      const sendOne = async extra => { try { return await wz('POST', 'message', Object.assign({ channelId: ch.id, chatType, chatId, crmUserId: wid, crmMessageId: newId() }, extra)); }
        catch (e) { return { ok: false, status: 0, body: { description: 'Wazzup не ответил — проверьте в WhatsApp, дошло ли сообщение' } }; } };
      let r = text ? await sendOne({ text }) : null, fr = null;
      if ((!r || r.ok) && file) { fr = await sendOne({ contentUri: file.url }); if (!r) r = fr; }
      // Полный ответ Wazzup на последнюю отправку — для разбора, если снова откажет
      await putDoc('config', 'messaging_send', { provider: 'wazzup', ok: r.ok, status: r.status, body: r.ok ? null : r.body, channel: ch.id, at: new Date().toISOString() }).catch(() => {});
      const now = new Date().toISOString(), out = [];
      const why = rr => { const d = rr.body && Array.isArray(rr.body.data) && rr.body.data[0]; return (d && (d.description || d.code)) || wzError(rr); };
      // Неудачная отправка — запись в чате со статусом «не доставлено», без повтора
      const failed = async (rr, extra) => { const id = 'wzf_' + newId(); const doc = Object.assign({ deal: row.id, contact: cid, owner: row.data.owner || '', channel, dir: 'out', text: '', type: 'text', group: isGroup || undefined,
          from: ch.phone || '', chatId, source: 'crm', by: user.id, msgId: '', status: 'failed', error: String(why(rr)).slice(0, 300), provider: 'wazzup', at: now }, extra); await putDoc('chat', id, doc); out.push({ id, data: doc }); };
      if (!r.ok) {
        await failed(r, text ? { text } : { type: 'document', media_url: file.url, file_name: String(file.name || 'Файл').slice(0, 200) }).catch(() => {});
        return res.status(400).json({ error: 'Сообщение не дошло до клиента: ' + why(r) + '. Повторно не отправлялось — отправьте ещё раз, если нужно.', sent: out });
      }
      const save = async (resp, extra) => { const msgId = (resp.body && resp.body.messageId) || newId();
        const doc = Object.assign({ deal: row.id, contact: cid, owner: row.data.owner || '', channel, dir: 'out', text: '', type: 'text', group: isGroup || undefined,
          from: ch.phone || '', chatId, source: 'crm', by: user.id, msgId, status: 'sent', provider: 'wazzup', at: now }, extra);
        const id = 'wz_' + String(msgId).replace(/[^A-Za-z0-9_.~:@+-]/g, ''); await putDoc('chat', id, doc); out.push({ id, data: doc }); };
      if (text) await save(r, Object.assign({ text }, b.ai ? { ai: true, aiBy: user.id } : {}));
      if (fr && fr.ok) await save(fr, { type: /^image\//.test(file.type || '') ? 'image' : /^audio\//.test(file.type || '') ? 'voice' : /^video\//.test(file.type || '') ? 'video' : 'document', media_url: file.url, file_name: String(file.name || 'Файл').slice(0, 200) });
      if (file && fr && !fr.ok) { await failed(fr, { type: 'document', media_url: file.url, file_name: String(file.name || 'Файл').slice(0, 200) }).catch(() => {}); return res.status(400).json({ error: 'Текст отправлен, а файл не дошёл до клиента: ' + why(fr) + '. Повторно не отправлялся.', sent: out }); }
      // Сделка под ИИ: отправили черновик — выполняем его задачу/примечание; любое наше сообщение — ждём ответа и напоминаем
      if (!isGroup && agent.active(row.data)) { try {
        const full = await getDoc('deals', row.id); let wasNudge = false;
        if (b.ai && b.aiFinal !== false && full && full.aiDraft) { wasNudge = full.aiDraft.kind === 'nudge'; const its = full.aiDraft.items || []; await agent.applyDraft(row.id, full, user.id, String((its.length ? its[its.length - 1].text : full.aiDraft.text) || '').trim() !== text); await putDoc('deals', row.id, full); }
        if (full) await agent.onOutgoing(row.id, full, wasNudge);
      } catch (e) {} }
      return res.json(Object.assign({ ok: true, sent: out }, out[0] || {}));
    }

    if (a === 'ai-act') {
      // ИИ-продавец в сделке: off — забрать у ИИ, on — вернуть ИИ, regen — новый черновик, drop — удалить черновик, apply — выполнить черновик без отправки
      const b = body(req), row = await dealAs(token, b.deal);
      if (!row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const d = await getDoc('deals', row.id), now = new Date().toISOString(), act = String(b.act || '');
      if (!d) return res.status(404).json({ error: 'Сделка не найдена.' });
      if (act === 'off') { d.ai = Object.assign({}, d.ai || {}, { off: true, offAt: now, offBy: user.id, offWhy: 'забрал(а) ' + (me.name || 'сотрудник') }); delete d.aiDraft;
        d.notes = (d.notes || []).concat([{ sys: true, by: user.id, at: now, text: '🤖 Сделку забрали у ИИ' }]);
        const n = await getDoc('autojob', 'aj_ain_' + row.id); if (n && n.status === 'wait') await putDoc('autojob', 'aj_ain_' + row.id, Object.assign({}, n, { status: 'skip', why: 'забрали у ИИ' })); }
      else if (act === 'on' && !isAdmin(me)) return res.status(403).json({ error: 'Отдать или вернуть сделку ИИ может только руководитель.' });
      else if (act === 'on') { const was = !!d.ai; d.ai = { on: true, since: now, phone: (d.ai && d.ai.phone) || (await agent.config()).phones[0] || '' };
        d.notes = (d.notes || []).concat([{ sys: true, by: user.id, at: now, text: was ? '🤖 Сделку снова ведёт ИИ' : '🤖 Сделку отдали ИИ' }]);
        await putDoc('deals', row.id, d);
        // сразу черновик ответа по уже имеющейся переписке
        if (process.env.ANTHROPIC_API_KEY) { try { return res.json({ ok: true, draft: await agent.draft(row.id, 'reply') }); } catch (e) { return res.json({ ok: true, warn: 'ИИ не ответил: ' + String(e.message || e).slice(0, 200) }); } }
        return res.json({ ok: true }); }
      else if (act === 'drop') delete d.aiDraft;
      else if (act === 'apply') { if (!d.aiDraft) return res.status(400).json({ error: 'Черновика уже нет.' }); await agent.applyDraft(row.id, d, user.id, false); }
      else if (act === 'regen') {
        if (!agent.active(d)) return res.status(400).json({ error: 'Эту сделку не ведёт ИИ.' });
        if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'Нет ключа ANTHROPIC_API_KEY в Vercel.' });
        try { return res.json({ ok: true, draft: await agent.draft(row.id, 'reply') }); }
        catch (e) { return res.status(502).json({ error: 'ИИ не ответил: ' + String(e.message || e).slice(0, 200) }); }
      }
      else return res.status(400).json({ error: 'Неизвестное действие.' });
      await putDoc('deals', row.id, d);
      return res.json({ ok: true });
    }
    if (a === 'auto-cronsetup') {
      // Включить выполнение триггеров раз в минуту (только администратор)
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const url = 'https://' + req.headers.host + '/api/wz?a=autorun&k=' + autoToken();
      const r = await sb('/rest/v1/rpc/auto_cron_setup', { method: 'POST', body: JSON.stringify({ p_url: url }) });
      if (r.status >= 300) return res.status(500).json({ error: 'Не удалось включить расписание: ' + JSON.stringify(r.body).slice(0, 200) });
      return res.json({ ok: true });
    }
    if (a === 'bot-start') {
      // Запустить бота вручную из карточки сделки (кто может менять сделку)
      const b = body(req), row = await dealAs(token, b.deal);
      if (!row) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const bots = ((await getDoc('config', 'bots')) || {}).list || []; if (!bots.find(x => x.id === b.bot)) return res.status(404).json({ error: 'Бот не найден.' });
      await putDoc('autojob', 'aj_' + crypto.randomBytes(12).toString('hex'), { deal: row.id, trig: 'manual', bot: String(b.bot), pipe: row.data.pipeline || 'main', stage: row.data.stage, step: 0, status: 'wait', event: 'manual', by: user.id, runAt: isoZ(Date.now()), at: isoZ(Date.now()) });
      return res.json({ ok: true });
    }
    if (a === 'auto-apply') {
      // «Применить триггер ко всем сделкам в текущем этапе» (администратор, до 500 сделок)
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const b = body(req), list = (((await getDoc('config', 'automations')) || {}).list || []), t = list.find(x => x.id === b.trig);
      if (!t) return res.status(404).json({ error: 'Сначала сохраните триггер.' });
      const r = await sb('/rest/v1/docs?col=eq.deals&select=id&limit=500&data->>stage=eq.' + encodeURIComponent(t.stage) + (t.pipe === 'main' ? '' : '&data->>pipeline=eq.' + encodeURIComponent(t.pipe)));
      const ids = (Array.isArray(r.body) ? r.body : []).map(x => x.id), now = Date.now();
      for (const id of ids) await putDoc('autojob', 'aj_' + crypto.randomBytes(12).toString('hex'), { deal: id, trig: t.id, pipe: t.pipe, stage: t.stage, step: 0, status: 'wait', event: 'apply', runAt: isoZ(now + (Number(t.delay) || 0) * 60000), at: isoZ(now) });
      return res.json({ ok: true, n: ids.length });
    }
    if (a === 'auto-log') {
      // Последние срабатывания триггеров (для «Воронки»)
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const r = await sb('/rest/v1/docs?col=eq.autojob&select=id,data&order=updated_at.desc&limit=50');
      return res.json({ ok: true, list: (Array.isArray(r.body) ? r.body : []).map(x => x.data) });
    }
    if (a === 'groups') {
      // Группы WhatsApp, из которых приходили сообщения (новые сверху), и к какой сделке каждая привязана
      const g = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&data->>group=eq.true&order=updated_at.desc&limit=300');
      const list = (Array.isArray(g.body) ? g.body : []).map(x => ({ id: x.id, name: x.data.name || 'Группа WhatsApp', lastAt: x.data.lastAt || '', hidden: !!x.data.grpHidden }));
      const ids = list.map(x => x.id), linked = {};
      // одним запросом: все сделки, к которым привязаны группы (раньше — запрос на каждую группу)
      const want = new Set(ids), r = await sb('/rest/v1/docs?col=eq.deals&select=id,title:data->>title,groups:data->groups&limit=5000&data->>groups=like.*wg_*');
      (Array.isArray(r.body) ? r.body : []).forEach(d => (Array.isArray(d.groups) ? d.groups : []).forEach(gid => { if (want.has(gid) && !linked[gid]) linked[gid] = { id: d.id, title: d.title }; }));
      return res.json({ ok: true, list: list.map(x => Object.assign(x, { deal: linked[x.id] || null })) });
    }
    if (a === 'dump-new' || a === 'dump-get') {
      // Выгрузка сообщений Wazzup за период (сообщения, что не дошли в «Брокс», пока сайт не принимал вебхуки). Только администратор.
      // В документации она есть лишь в API v2 (tech.wazzup24.com); пробуем v2 и v3 и возвращаем ответ как есть, чтобы разобрать формат.
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const b = body(req), H = { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, out = [];
      const call = async (method, url, data) => { try { const r = await fetch(url, { method, headers: H, body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000) }); const t = await r.text(); return { url, status: r.status, body: t.slice(0, 2000) }; } catch (e) { return { url, error: e.message }; } };
      if (a === 'dump-new') {
        const data = { start_at: String(b.from || ''), end_at: String(b.to || '') }; if (b.channel) data.channel_id = String(b.channel);
        for (const u of ['https://tech.wazzup24.com/v2/messages/messages_dump', 'https://api.wazzup24.com/v3/messages/messages_dump', 'https://api.wazzup24.com/v2/messages/messages_dump']) {
          const r = await call('POST', u, data); out.push(r); if (r.status >= 200 && r.status < 300) break;
        }
        return res.json({ ok: true, tries: out });
      }
      const id = String(b.id || '').replace(/[^A-Za-z0-9-]/g, ''), host = /^https:\/\/(tech|api)\.wazzup24\.com\/v[23]\/$/.test(String(b.base || '')) ? b.base : 'https://tech.wazzup24.com/v2/';
      const st = await call('GET', host + 'messages/messages_dump/' + id);
      let file = null; try { const u = JSON.parse(st.body || '{}').data; if (u && u.url) { const f = await fetch(u.url, { signal: AbortSignal.timeout(30000) }); const t = await f.text(); file = { status: f.status, bytes: t.length, lines: t.split('\n').length, head: t.slice(0, 3000), text: b.full ? t.slice(0, 3000000) : undefined }; } } catch (e) { file = { error: e.message }; }
      return res.json({ ok: true, status: st, file });
    }
    if (a === 'group-hide') {
      // Группа не клиентская (внутренняя и т.п.): администратор убирает её из напоминания «Группы WhatsApp без сделки»; hide=false — вернуть
      if (!isAdmin(me)) return res.status(403).json({ error: 'Скрыть группу может только администратор.' });
      const b = body(req), gid = String(b.group || '');
      const c = /^wg_/.test(gid) ? await getDoc('contacts', gid) : null;
      if (!c || !c.group) return res.status(404).json({ error: 'Группа не найдена.' });
      const hide = b.hide !== false, next = Object.assign({}, c, { grpHidden: hide });
      if (hide) Object.assign(next, { grpHiddenBy: user.id, grpHiddenAt: new Date().toISOString() }); else { delete next.grpHiddenBy; delete next.grpHiddenAt; }
      await putDoc('contacts', gid, next);
      return res.json({ ok: true, hidden: hide });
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
      // Кому: выбранный контакт сделки (у сделки бывает несколько номеров), иначе основной
      const cids = [row.data.contact].concat(row.data.contacts || []).filter(Boolean), cid = cids.includes(b.to) ? b.to : row.data.contact;
      const contact = cid ? await getDoc('contacts', cid) : null;
      // Слева в окне Wazzup — чаты всех контактов сделки: телефон и чат WhatsApp каждого (наш же номер не берём)
      const ownNums = ((await settings()).channels || []).map(c => normPhone(c.phone)).filter(Boolean);
      const chatsOf = c => [normPhone(c.phoneNorm || c.phone), String(c.chat_whatsapp || '').replace(/\D/g, '')]
        .filter((x, i, a) => x && x.length >= 10 && !ownNums.includes(normPhone(x)) && a.indexOf(x) === i);
      const filter = [];
      for (const id of cids) { const c = id === cid ? contact : await getDoc('contacts', id); if (!c) continue;
        chatsOf(c).forEach(x => { if (!filter.some(f => f.chatId === x)) filter.push({ chatType: 'whatsapp', chatId: x, name: String(c.name || '').slice(0, 100) }) }); }
      const chatId = contact ? chatsOf(contact)[0] : '';
      if (!chatId) return res.status(400).json({ error: 'У контакта нет телефона.' });
      // Пользователь окна — сотрудник «Брокс» в интеграции Wazzup по API (сотрудники amoCRM живут в другой интеграции Wazzup).
      if (contact) await wzContacts([await wzContactRow(cid, contact, row.data.owner, b.deal)]).then(() => wzDealRow(b.deal, row.data, cid)).then(x => wzDeals([x])).catch(() => {});
      const wid = 'broks-' + user.id, name = String(me.name || 'Сотрудник').slice(0, 150);
      // Канал (наш номер) обязателен: без него Wazzup открывает «Просмотреть все диалоги», где писать нельзя
      const st = await settings(), usable = st.channels.filter(c => c.transport === 'whatsapp' && (!st.use || !st.use.length || st.use.includes(c.id))), live = usable.filter(c => c.state === 'active');
      const want = normPhone(b.from), ch = (want && live.find(c => normPhone(c.phone) === want)) || live.find(c => contact && c.id === contact.wzch_whatsapp) || live[0] || usable[0];
      const active = Object.assign({ chatType: 'whatsapp', chatId }, ch ? { channelId: ch.id } : {});
      const open = () => wz('POST', 'iframe', { user: { id: wid, name }, scope: 'card', filter, activeChat: active });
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

    if (a === 'sync-deal') {
      // Сменился ответственный в CRM — сразу сообщаем Wazzup (ответственный контакта и сделки), иначе уведомления о сообщениях
      // клиента продолжают приходить прежнему сотруднику до следующего сообщения. Ответственного берём из базы, не из запроса.
      const b = body(req), ids = [...new Set([].concat(b.deals || [], b.deal ? [b.deal] : []).map(String).filter(Boolean))].slice(0, 100);
      const crows = [], drows = [];
      for (const id of ids) { const d = await getDoc('deals', id); if (!d) continue;
        for (const cid of [d.contact].concat(d.contacts || []).filter(Boolean)) { const c = await getDoc('contacts', cid); if (!c || c.group) continue;
          const row = await wzContactRow(cid, c, d.owner, id); if (row) { crows.push(row); if (cid === d.contact) drows.push(await wzDealRow(id, d, cid)); } } }
      const out = await wzContacts(crows), outD = await wzDeals(drows);
      // Сделки, которых в CRM больше нет (объединили, удалили), — убираем из Wazzup: иначе чат клиента показывает их
      // со старыми ответственными, и уведомления о сообщениях идут им. Удаляем только то, чего действительно нет в базе.
      const drop = [...new Set([].concat(b.drop || []).map(String).filter(Boolean))].slice(0, 200); let dropped = 0, dropErr = '';
      for (const id of drop) { if (await getDoc('deals', id)) continue; const r = await wz('DELETE', 'deals/' + encodeURIComponent(id.slice(0, 100))); if (r.ok || r.status === 404) dropped++; else dropErr = wzError(r); }
      return res.json({ ok: true, contacts: out.ok, deals: outD.ok, dropped, error: out.err || outD.err || dropErr || '' });
    }
    if (a === 'sync-contacts') {
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const after = String((req.query && req.query.after) || ''), lim = Math.max(50, Math.min(1000, Number(req.query && req.query.limit) || 1000)), since = new Date(Date.now() - 180 * 864e5).toISOString();
      const r = await sb('/rest/v1/docs?col=eq.deals&select=id,owner:data->>owner,contact:data->>contact,stage:data->>stage,title:data->>title,upd:data->>updatedAt&order=id&limit=' + lim + (after ? '&id=gt.' + encodeURIComponent(after) : ''));
      const ds = Array.isArray(r.body) ? r.body : [];
      if (!r.ok) return res.status(500).json({ error: 'База не отдала сделки: ' + r.status });
      // по контакту — его самая свежая рабочая сделка
      const best = {};
      ds.forEach(d => { if (!d.contact) return; const open = !['won', 'lost', 'cold'].includes(d.stage); if (!open && (d.upd || '') < since) return;
        const p = best[d.contact]; if (!p || (open && !p.open) || (open === p.open && (d.upd || '') > (p.upd || ''))) best[d.contact] = { id: d.id, owner: d.owner, upd: d.upd, open, title: d.title, stage: d.stage }; });
      const ids = Object.keys(best), rows = [];
      for (let i = 0; i < ids.length; i += 150) {
        const q = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&id=in.(' + ids.slice(i, i + 150).map(encodeURIComponent).join(',') + ')');
        for (const c of (Array.isArray(q.body) ? q.body : [])) rows.push(await wzContactRow(c.id, c.data, best[c.id].owner, best[c.id].id));
      }
      const out = await wzContacts(rows);
      // сделки — только тех контактов, что попали в Wazzup
      const drows = [];
      for (const c of rows.filter(Boolean)) { const x = best[c.id]; if (x) drows.push(await wzDealRow(x.id, x, c.id)); }
      const outD = await wzDeals(drows);
      return res.json({ ok: true, deals: ds.length, wzDeals: outD.ok, dealsError: outD.err, last: ds.length ? ds[ds.length - 1].id : after, done: ds.length < lim, contacts: rows.filter(Boolean).length, pushed: out.ok, error: out.err });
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
