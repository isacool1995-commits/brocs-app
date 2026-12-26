// Приём заявок с сайтов и сервисов (Тильда, квизы, Zapier/Make) по ключу интеграции из «Настройки → Интеграции».
// Ключ показывается один раз при создании; в базе лежит только его хеш (config.integrations читают все сотрудники).
// Руководитель создаёт ключ: POST /api/lead?a=create {name}, новый ключ: ?a=rotate {id}.
// Заявка: POST /api/lead?key=<ключ> (или заголовок X-Api-Key), поля формы — JSON или как из HTML-формы.
// Сайт: POST /api/lead, Authorization: Bearer <LEAD_API_KEY из Vercel>, JSON с lead_id/utm/click_ids/quiz → siteLead, ответ {ok:true}.
const crypto = require('crypto');
const { sb, caller, getDoc, putDoc, isAdmin, body } = require('./_sb');
const { bumpUnread, normPhone, findContact, openDealFor, newDealOwner, newId } = require('./_chat');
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

const { distLead } = require('./_dist');
const { applySource } = require('./_source');
const agent = require('./_agent');
const { wzOwnerSync } = require('./_wzsync');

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
    const dist = await distLead('', integ.pipeline || 'main');
    const owner = dist ? dist.owner : integ.owner || await newDealOwner();
    deal = { id: newId(), data: {
      title: integ.name + ': ' + name, budget: 0, pipeline: integ.pipeline || 'main', stage: (dist && dist.stage) || await stageFor(integ), dist: dist ? dist.dist : undefined,
      owner, contact: contact.id, company: cdata.company || '', tags: [integ.name], f: {}, createdAt: now, updatedAt: now,
      utm: Object.keys(f.utm).length ? f.utm : undefined, source: integ.name,
      notes: [note].concat(dist ? [dist.note] : owner ? [{ sys: true, kind: 'owner', by: '', to: owner, at: now, text: 'Ответственный: назначен автоматически' }] : [])
    } };
    { const src = await applySource(deal.data, { kind: 'form', form: integ.name + ' ' + (f.form || ''), utm: f.utm }); if (src) deal.data.notes = (deal.data.notes || []).concat([{ sys: true, by: '', at: new Date().toISOString(), text: '«Источник»: ' + src + ' — автоматически' }]); }
  }
  const ddata = bumpUnread(Object.assign({}, deal.data, { updatedAt: now }));
  await putDoc('deals', deal.id, ddata);
  if (isNew && f.phone) await agent.startForm(deal.id, ddata).catch(() => false); // ИИ напишет клиенту первым
  await wzOwnerSync(deal.id, ddata); // ответственный — сразу в Wazzup: сообщения клиента пойдут ему
  const min = Number(integ.taskMin) || 0;
  if (isNew && min > 0 && ddata.owner) { // повторная заявка в открытую сделку — только примечание и уведомление
    await putDoc('tasks', 'ld_' + newId(), {
      text: 'Связаться: ' + name + (f.phone ? ' (+' + f.phone + ')' : '') + ', заявка из «' + integ.name + '»', type: 'Звонок',
      due: new Date(Date.now() + min * 60000).toISOString(), owner: ddata.owner, deal: deal.id, done: false, by: '', createdAt: now, auto: 'lead'
    });
  }
  if (f.tranid) await putDoc('leadlog', integ.id + ':' + f.tranid, { deal: deal.id, at: now });
  await notifyDeal(deal.id, ddata, { kind: 'deal', title: '🌐 ' + (isNew ? 'Новая заявка' : 'Повторная заявка') + ' · ' + integ.name, body: name + (f.phone ? ' · +' + f.phone : '') });
  return { deal: deal.id, isNew };
}

const ENV_KEY = process.env.LEAD_API_KEY || '';
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Первая воронка — как в списке воронок «Брокс»: по порядку, затем по дате создания; «main» есть всегда
async function firstPipeline() {
  const r = await sb('/rest/v1/docs?col=eq.pipelines&select=id,data');
  const ps = (Array.isArray(r.body) ? r.body : []).map(x => Object.assign({ id: x.id }, x.data || {}));
  if (!ps.some(p => p.id === 'main')) ps.push({ id: 'main', order: 0 });
  ps.sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return ps[0].id;
}

const str = (v, n) => (v == null ? '' : String(v)).trim().slice(0, n);
const bad = msg => Object.assign(new Error(msg), { status: 400 });

// Заявка с сайта в формате JSON: lead_id, created_at, name, phone, source, tags, page, utm{}, click_ids{}, quiz[{q,a}].
// Всегда новая сделка (кроме повтора lead_id), контакт — существующий с тем же телефоном.
async function siteLead(integ, b) {
  const leadId = str(b.lead_id, 120), phone = normPhone(b.phone), name = str(b.name, 120);
  if (!phone && !name) throw bad('Нужен телефон или имя.');
  const now = new Date().toISOString();
  const at = b.created_at && !isNaN(new Date(b.created_at)) ? new Date(b.created_at).toISOString() : now;
  // Повтор: lead_id занимаем до создания сделки, чтобы два одновременных запроса не создали две сделки
  const logId = 'lid:' + leadId;
  if (leadId) {
    const w = await sb('/rest/v1/docs?on_conflict=col,id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify({ col: 'leadlog', id: logId, data: { at: now } }) });
    if (!w.ok) throw new Error('Не удалось записать lead_id: ' + w.status);
    if (Array.isArray(w.body) && !w.body.length) return { duplicate: true };
  }
  try {
    let contact = phone ? await findContact('site', phone, '') : null;
    if (!contact) {
      contact = { id: newId(), data: { name: name || '+' + phone, phone: phone ? '+' + phone : '', phoneNorm: phone, email: '', company: '', owner: '', createdAt: now } };
      await putDoc('contacts', contact.id, contact.data);
    }
    const pick = (o, keys) => { const r = {}; if (o && typeof o === 'object') keys.forEach(k => { const v = str(o[k], 300); if (v) r[k] = v; }); return r; };
    const utm = pick(b.utm, UTM), clicks = pick(b.click_ids, ['gclid', 'fbclid', 'ttclid']);
    const quiz = (Array.isArray(b.quiz) ? b.quiz : []).slice(0, 50).map(x => ({ q: str(x && x.q, 300), a: str(x && (Array.isArray(x.a) ? x.a.join(', ') : x.a), 1000) })).filter(x => x.q || x.a);
    const source = str(b.source, 60), page = str(b.page, 500);
    const tags = [...new Set((Array.isArray(b.tags) ? b.tags : typeof b.tags === 'string' ? b.tags.split(',') : []).map(t => str(t, 40)).filter(Boolean).concat(source ? [source] : []))].slice(0, 20);
    const lead = { id: leadId, source, page, utm, click_ids: clicks, quiz, at };
    const lines = [name ? 'Имя: ' + name : '', phone ? 'Телефон: +' + phone : '', source ? 'Источник: ' + source : '', page ? 'Страница: ' + page : '']
      .concat(Object.entries(utm).map(([k, v]) => k + ': ' + v), Object.entries(clicks).map(([k, v]) => k + ': ' + v)).filter(Boolean)
      .concat(quiz.length ? ['', 'Ответы квиза:'].concat(quiz.map(x => '• ' + x.q + ' — ' + x.a)) : []);
    // У клиента уже есть сделка в работе (написал в WhatsApp, оставлял заявку раньше) — новую не создаём: заявка ложится примечанием
    // в его сделку, ответственный прежний и получает уведомление. Так клиент с заявкой с сайта и из WhatsApp — одна сделка.
    const open = contact.id ? await openDealFor(contact.id).catch(() => null) : null;
    if (open && open.data && !['won', 'lost', 'cold'].includes(open.data.stage)) {
      const od = bumpUnread(Object.assign({}, open.data, { updatedAt: now, notes: (open.data.notes || []).concat([{ sys: true, by: '', at: now, text: 'Повторная заявка с сайта' + (leadId ? ' №' + leadId : '') + ' — клиент уже в работе, новая сделка не создана\n' + lines.join('\n') }]) }));
      { const src = await applySource(od, { kind: 'site', form: (source || '') + ' ' + integ.name, utm }); if (src) od.notes = od.notes.concat([{ sys: true, by: '', at: now, text: '«Источник»: ' + src + ' — автоматически' }]); }
      await putDoc('deals', open.id, od);
      await wzOwnerSync(open.id, od);
      if (leadId) await putDoc('leadlog', logId, { deal: open.id, at: now, repeat: true });
      await notifyDeal(open.id, od, { kind: 'deal', title: '🌐 Повторная заявка с сайта', body: (name || 'Клиент') + (phone ? ' · +' + phone : '') + ' — уже в вашей сделке' });
      return { deal: open.id, repeat: true };
    }
    const pipeline = integ.pipeline || await firstPipeline();
    const dist = await distLead('', pipeline);
    const owner = dist ? dist.owner : integ.owner || await newDealOwner();
    const ddata = {
      title: (source || integ.name) + ': ' + (name || '+' + phone), budget: 0, pipeline, stage: (dist && dist.stage) || await stageFor(Object.assign({}, integ, { pipeline })), dist: dist ? dist.dist : undefined,
      owner, contact: contact.id, company: (contact.data && contact.data.company) || '', tags, f: {}, createdAt: at, updatedAt: now, unread: 1, leadId, lead,
      notes: [{ sys: true, by: '', at: now, text: 'Заявка с сайта' + (leadId ? ' №' + leadId : '') + '\n' + lines.join('\n') }]
        .concat(dist ? [dist.note] : owner ? [{ sys: true, kind: 'owner', by: '', to: owner, at: now, text: 'Ответственный: назначен автоматически' }] : [])
    };
    { const src = await applySource(ddata, { kind: 'site', form: (source || '') + ' ' + integ.name, utm }); if (src) ddata.notes = ddata.notes.concat([{ sys: true, by: '', at: now, text: '«Источник»: ' + src + ' — автоматически' }]); }
    const id = newId();
    await putDoc('deals', id, ddata);
    if (phone) await agent.startForm(id, ddata).catch(() => false); // ИИ напишет клиенту первым
    await wzOwnerSync(id, ddata);
    const min = Number(integ.taskMin) || 0;
    if (min > 0 && owner) await putDoc('tasks', 'ld_' + newId(), { text: 'Связаться: ' + (name || '') + (phone ? ' (+' + phone + ')' : '') + ', заявка с сайта', type: 'Звонок', due: new Date(Date.now() + min * 60000).toISOString(), owner, deal: id, done: false, by: '', createdAt: now, auto: 'lead' });
    if (leadId) await putDoc('leadlog', logId, { deal: id, at: now });
    await notifyDeal(id, ddata, { kind: 'deal', title: '🌐 Новая заявка с сайта', body: (name || 'Клиент') + (phone ? ' · +' + phone : '') });
    return { deal: id };
  } catch (e) {
    if (leadId) await sb('/rest/v1/docs?col=eq.leadlog&id=eq.' + encodeURIComponent(logId), { method: 'DELETE' }); // чтобы сайт мог прислать заявку снова
    throw e;
  }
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
  const bearer = (String(req.headers.authorization || '').match(/^Bearer\s+(\S+)/i) || [])[1] || '';
  const key = String(bearer || (req.query && req.query.key) || req.headers['x-api-key'] || raw.api_key || raw.apikey || raw.key || '').trim();
  if (!key) return res.status(401).json({ ok: false, error: 'Нет ключа.' });
  // Ключ сайта из переменной Vercel LEAD_API_KEY: заявки идут в первую воронку на первый этап
  const integ = ENV_KEY && same(key, ENV_KEY) ? { id: 'env', name: 'Сайт', pipeline: await firstPipeline(), stage: '', owner: '', taskMin: 0 }
    : (await integrations()).find(x => x.hash === hash(key));
  if (!integ) return res.status(401).json({ ok: false, error: 'Ключ не подходит.' });
  if (integ.off) return res.status(403).json({ ok: false, error: 'Интеграция выключена в «Брокс».' });
  if (raw.lead_id != null || raw.click_ids || Array.isArray(raw.quiz) || (raw.utm && typeof raw.utm === 'object')) {
    try {
      const r = await siteLead(integ, raw);
      if (!r.duplicate) await saveStat(integ.id, s => ({ count: (s.count || 0) + 1, lastAt: new Date().toISOString(), lastErr: '' }));
      return res.status(200).json(r.duplicate ? { ok: true, duplicate: true } : { ok: true });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
      try { await saveStat(integ.id, () => ({ lastErr: String(e.message || e).slice(0, 200), errAt: new Date().toISOString() })); } catch (e2) {}
      return res.status(500).json({ ok: false, error: 'Заявка не сохранилась, повторите.' });
    }
  }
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
