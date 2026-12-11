// Приём заявок с сайтов и сервисов (Тильда, квизы, Zapier/Make) по ключу интеграции из «Настройки → Интеграции».
// Ключ показывается один раз при создании; в базе лежит только его хеш (config.integrations читают все сотрудники).
// Руководитель создаёт ключ: POST /api/lead?a=create {name}, новый ключ: ?a=rotate {id}.
// Заявка: POST /api/lead?key=<ключ> (или заголовок X-Api-Key), поля формы — JSON или как из HTML-формы.
const crypto = require('crypto');
const { sb, caller, getDoc, putDoc, isAdmin, body } = require('./_sb');
const { normPhone, findContact, openDealFor, newDealOwner, newId } = require('./_chat');
const { notifyDeal } = require('./_push');

const hash = k => crypto.createHash('sha256').update('broks-lead:' + k).digest('hex');
const KEY_FIELDS = ['key', 'api_key', 'apikey'];
const SKIP = ['tranid', 'formid', 'formname', 'cookies', 'test'];
const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

async function integrations() {
  const c = await getDoc('config', 'integrations');
  return Array.isArray(c && c.list) ? c.list : [];
}

// Поля заявки: JSON, форма или строка запроса; названия полей у каждого сайта свои, поэтому узнаём их по смыслу
function fields(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = Object.fromEntries(new URLSearchParams(b)); } }
  const all = Object.assign({}, req.query || {}, b && typeof b === 'object' ? b : {});
  const out = { name: '', phone: '', email: '', utm: {}, other: [] };
  for (const [k0, v0] of Object.entries(all)) {
    const k = String(k0).trim(), lk = k.toLowerCase();
    const v = (Array.isArray(v0) ? v0.join(', ') : typeof v0 === 'object' && v0 ? JSON.stringify(v0) : String(v0 == null ? '' : v0)).trim().slice(0, 2000);
    if (!v || KEY_FIELDS.includes(lk) || SKIP.includes(lk) || lk === 'a') continue;
    if (UTM.includes(lk)) { out.utm[lk] = v.slice(0, 200); continue; }
    if (!out.phone && /phone|tel|телефон|номер/.test(lk) && normPhone(v)) { out.phone = normPhone(v); continue; }
    if (!out.email && /mail|почта/.test(lk) && /@/.test(v)) { out.email = v.toLowerCase().slice(0, 120); continue; }
    if (!out.name && /^(name|fio|fullname|client|имя|фио|ваше имя)$/.test(lk)) { out.name = v.slice(0, 120); continue; }
    out.other.push([k, v]);
  }
  out.tranid = String(all.tranid || all.lead_id || '').slice(0, 100);
  out.form = String(all.formname || all.formid || '').slice(0, 100);
  out.test = String(all.test || '') === 'test';
  return out;
}

async function contactByEmail(email) {
  const r = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&limit=1&data->>email=eq.' + encodeURIComponent(email));
  if (!r.ok) throw new Error('Поиск контакта не удался: ' + r.status);
  return Array.isArray(r.body) && r.body[0] ? { id: r.body[0].id, data: r.body[0].data } : null;
}

async function stageFor(integ) {
  const p = await getDoc('pipelines', integ.pipeline || 'main');
  const st = p && Array.isArray(p.stages) ? p.stages : [];
  if (integ.stage && st.some(s => s.id === integ.stage)) return integ.stage;
  return st[0] ? st[0].id : 's_new';
}

async function saveStat(id, patch) {
  const s = (await getDoc('config', 'integ_stats')) || {};
  s[id] = Object.assign({}, s[id] || {}, patch(s[id] || {}));
  await putDoc('config', 'integ_stats', s);
}

async function takeLead(integ, f) {
  const now = new Date().toISOString();
  if (f.tranid && await getDoc('leadlog', integ.id + ':' + f.tranid)) return { repeat: true };
  let contact = f.phone ? await findContact('site', f.phone, '') : null;
  if (!contact && f.email) contact = await contactByEmail(f.email);
  const name = f.name || (f.phone ? '+' + f.phone : f.email) || 'Клиент с сайта';
  if (!contact) contact = { id: newId(), data: { name, phone: f.phone ? '+' + f.phone : '', phoneNorm: f.phone, email: f.email, company: '', owner: '', createdAt: now } };
  const cdata = Object.assign({}, contact.data);
  if (f.phone && !cdata.phone) { cdata.phone = '+' + f.phone; cdata.phoneNorm = f.phone; }
  if (f.email && !cdata.email) cdata.email = f.email;
  await putDoc('contacts', contact.id, cdata);

  const lines = [(f.name ? 'Имя: ' + f.name : ''), (f.phone ? 'Телефон: +' + f.phone : ''), (f.email ? 'Почта: ' + f.email : '')]
    .concat(f.other.map(([k, v]) => k + ': ' + v)).concat(Object.entries(f.utm).map(([k, v]) => k + ': ' + v)).filter(Boolean);
  const head = 'Заявка из «' + integ.name + '»' + (f.form ? ', форма «' + f.form + '»' : '');
  const note = { sys: true, by: '', at: now, text: head + (lines.length ? '\n' + lines.join('\n') : '') };

  let deal = await openDealFor(contact.id), isNew = false;
  if (deal) {
    deal.data = Object.assign({}, deal.data, { notes: [note].concat(deal.data.notes || []) });
  } else {
    isNew = true;
    const owner = integ.owner || await newDealOwner();
    deal = { id: newId(), data: {
      title: integ.name + ': ' + name, budget: 0, pipeline: integ.pipeline || 'main', stage: await stageFor(integ),
      owner, contact: contact.id, company: cdata.company || '', tags: [integ.name], f: {}, createdAt: now, updatedAt: now,
      utm: Object.keys(f.utm).length ? f.utm : undefined, source: integ.name,
      notes: [note].concat(owner ? [{ sys: true, kind: 'owner', by: '', to: owner, at: now, text: 'Ответственный: назначен автоматически' }] : [])
    } };
  }
  const ddata = Object.assign({}, deal.data, { updatedAt: now, unread: (Number(deal.data.unread) || 0) + 1 });
  await putDoc('deals', deal.id, ddata);
  const min = Number(integ.taskMin) || 0;
  if (isNew && min > 0 && ddata.owner) { // повторная заявка в открытую сделку — только примечание и уведомление
    await putDoc('tasks', 'ld_' + newId(), {
      text: 'Связаться: ' + name + (f.phone ? ' (+' + f.phone + ')' : '') + ', заявка из «' + integ.name + '»', type: 'Звонок',
      due: new Date(Date.now() + min * 60000).toISOString(), owner: ddata.owner, deal: deal.id, done: false, by: '', createdAt: now, auto: 'lead'
    });
  }
  if (f.tranid) await putDoc('leadlog', integ.id + ':' + f.tranid, { deal: deal.id, at: now });
  await notifyDeal(deal.id, ddata, { title: '🌐 ' + (isNew ? 'Новая заявка' : 'Повторная заявка') + ' · ' + integ.name, body: name + (f.phone ? ' · +' + f.phone : '') });
  return { deal: deal.id, isNew };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const a = String((req.query && req.query.a) || '');

  // Ключи создаёт только администратор, из «Настройки → Интеграции»
  if (a === 'create' || a === 'rotate') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Нужен POST.' });
    const user = await caller(req);
    if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
    if (!isAdmin(await getDoc('members', user.id))) return res.status(403).json({ error: 'Интеграции настраивает только администратор.' });
    const b = body(req), list = await integrations();
    const key = 'brx_' + crypto.randomBytes(24).toString('hex');
    let item;
    if (a === 'create') {
      const name = String(b.name || '').trim().slice(0, 60);
      if (!name) return res.status(400).json({ error: 'Укажите название, например «Тильда».' });
      item = { id: 'i_' + newId(), name, hash: hash(key), tail: key.slice(-4), pipeline: 'main', stage: '', owner: '', taskMin: 15, off: false, createdAt: new Date().toISOString(), by: user.id };
      list.push(item);
    } else {
      item = list.find(x => x.id === b.id);
      if (!item) return res.status(404).json({ error: 'Интеграция не найдена.' });
      Object.assign(item, { hash: hash(key), tail: key.slice(-4), keyAt: new Date().toISOString() });
    }
    const doc = Object.assign({}, (await getDoc('config', 'integrations')) || {}, { list });
    const w = await putDoc('config', 'integrations', doc);
    if (!w.ok) return res.status(500).json({ error: 'Не удалось сохранить. Повторите.' });
    return res.json({ id: item.id, key, doc });
  }

  // Заявка
  if (req.method === 'GET' && !req.query.key) return res.status(200).send('Брокс: адрес для заявок. Отправляйте POST с ключом интеграции.');
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Нужен POST.' });
  let raw = req.body && typeof req.body === 'object' ? req.body : {};
  const key = String((req.query && req.query.key) || req.headers['x-api-key'] || raw.api_key || raw.apikey || raw.key || '').trim();
  if (!key) return res.status(401).json({ error: 'Нет ключа интеграции.' });
  const integ = (await integrations()).find(x => x.hash === hash(key));
  if (!integ) return res.status(401).json({ error: 'Ключ не подходит.' });
  if (integ.off) return res.status(403).json({ error: 'Интеграция выключена в «Брокс».' });
  const f = fields(req);
  if (f.test) { await saveStat(integ.id, () => ({ testAt: new Date().toISOString() })); return res.status(200).send('ok'); }
  if (!f.phone && !f.email && !f.name && !f.other.length) return res.status(400).json({ error: 'В заявке нет полей.' });
  try {
    const r = await takeLead(integ, f);
    await saveStat(integ.id, s => r.repeat ? {} : { count: (s.count || 0) + 1, lastAt: new Date().toISOString(), lastErr: '' });
    return res.status(200).send('ok');
  } catch (e) {
    try { await saveStat(integ.id, () => ({ lastErr: String(e.message || e).slice(0, 200), errAt: new Date().toISOString() })); } catch (e2) {}
    return res.status(500).json({ error: 'Заявка не сохранилась, повторите.' });
  }
};
