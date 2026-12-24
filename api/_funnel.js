// Аналитика воронки продаж по заявкам периода: до какого шага дошёл каждый клиент, звонки и переписки,
// причины отказа, отложенные, зависшие, источники. Шаг берётся из истории сделки (примечания «Этап: … → …»,
// «Воронка: … → …», в том числе перенесённые из amoCRM) и из её текущего этапа; оплата — перенос в «Рег Отдел»
// или «Создаем логотип» / «Успешно реализовано». Сервер отдаёт по строке на сделку, итоги считает страница.
const STEPS = ['Заявка', 'Дозвонились', 'Диалог', 'Тёплый', 'Горячий', 'Оплата'];
const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
// Этапы воронки «Brocs» → шаг аналитики (по названию: так же они записаны в истории)
const STEP_OF = {
  'неразобранное': 0, 'заявка': 0, 'дозвонщик': 0, 'первичный контакт': 0,
  'вторичный контакт': 1,
  'придумать название': 2, 'ожидаю (ответ) название': 2,
  'название проверено': 3,
  'подписание договора': 4, 'заключительная проверка': 4, 'жду оплату': 4,
  'создаем логотип': 5, 'успешно реализовано': 5
};
const POSTPONE = 'отложил (архив)', KASPI = 'kaspi у мирлана';
const PAID_PIPE = 'рег отдел';
const DAY = 864e5;
const ACT_TALK = 180, ACT_MSGS = 5; // порог «Диалога по активности»: секунд разговора в сумме / сообщений с каждой стороны

// Одна сторона записи «Этап: …»: в записях из amoCRM при смене воронки рядом стоит её название — «Жду оплату («Brocs»)»
function side(s) { const m = String(s || '').trim().match(/^(.*?)\s*\(«(.+)»\)$/); return m ? { st: norm(m[1]), pipe: norm(m[2]) } : { st: norm(s), pipe: '' }; }

// Путь одной сделки. pipes: id → {name, stages:{id: name}}; home — id воронки отчёта
function dealPath(id, d, chat, pipes, home, now, byName) {
  const homeName = norm((pipes[home] || {}).name), curPipe = d.pipeline || 'main';
  const homeSt = new Set(Object.values((pipes[home] || {}).stages || {}).map(norm));
  const paidSt = new Set(Object.values((Object.values(pipes).find(p => norm(p.name) === PAID_PIPE) || {}).stages || {}).map(norm).filter(x => !homeSt.has(x)));
  const notes = (Array.isArray(d.notes) ? d.notes : []).filter(n => n && n.sys && n.text && n.at).slice().sort((a, b) => String(a.at) < String(b.at) ? -1 : 1);
  // Откуда сделка: первая смена воронки показывает, где она была сначала
  let orig = '';
  for (const n of notes) {
    let m = String(n.text).match(/^Сделка создана на этапе «(.+)»/);
    if (m && paidSt.has(norm(m[1]))) { orig = PAID_PIPE; break; }
    m = String(n.text).match(/^Воронка: (.+?) → (.+)$/);
    if (m) { orig = norm(m[1]); break; }
    m = String(n.text).match(/^Этап: (.+?) → (.+?)(?: \(причина была.*)?$/);
    if (m) { const a = side(m[1]), b = side(m[2]); if (a.pipe && b.pipe && a.pipe !== b.pipe) { orig = a.pipe; break; } }
  }
  // Нет записи о переносе, а сделка уже в «Рег Отделе» — считаем её оплаченной заявкой этой воронки
  const origId = orig ? (Object.keys(pipes).find(k => norm(pipes[k].name) === orig) || '') : (norm((pipes[curPipe] || {}).name) === PAID_PIPE ? home : curPipe);
  if (origId !== home) return null;

  // Ошибочный перевод: сделку вернули из «Рег Отдела» в воронку в течение 7 дней — тот перевод оплатой не считаем.
  // Возврат позже — это повторная покупка, прежняя оплата в силе. Кнопка «Ошибочный перевод — вернуть без оплаты»
  // (запись «Возврат в «…» без новой оплаты») восстанавливает прежнюю оплату.
  // «Перевод в «…» без оплаты» (кнопка у сделки, которая в «Рег Отделе» не была) — этот перевод и время в «Рег Отделе» не оплата.
  const voids = []; let inAt = '', openV = null;
  for (const n of notes) {
    const t = String(n.text), m = t.match(/^Воронка: (.+?) → (.+)$/);
    if (m && norm(m[2]) === PAID_PIPE) inAt = n.at;
    else if (m && norm(m[1]) === PAID_PIPE) { if (openV) { openV[1] = n.at; openV = null; } else if (norm(m[2]) === homeName && inAt && Date.parse(n.at) - Date.parse(inAt) <= 7 * 864e5) voids.push([inAt, n.at]); inAt = ''; }
    else if (/^Возврат в «.+» без новой оплаты/.test(t)) voids.pop();
    else if (/^Перевод в «.+» без оплаты/.test(t)) { openV = [inAt || n.at, '\uffff']; voids.push(openV); }
  }
  const voided = when => when ? voids.some(([a, b]) => when >= a && when <= b) : voids.length > 0;
  const at = Array(STEPS.length).fill(null), created = d.createdAt || '';
  at[0] = created;
  const reach = (s, when) => { if (s == null || s < 0) return; for (let i = 1; i <= s; i++) if (!at[i] || (when && when < at[i])) at[i] = when || at[i] || created; };
  let pipeCtx = homeName, postponed = null, kaspi = false;
  const stageHit = (name, pipe, when) => {
    const p = pipe || pipeCtx;
    if (p === PAID_PIPE) return voided(when) ? null : reach(5, when);
    if (p !== homeName) return;
    if (name === POSTPONE) { postponed = postponed || when; return; }
    if (name === KASPI) { kaspi = true; return; }
    reach(STEP_OF[name], when);
  };
  for (const n of notes) {
    const t = String(n.text);
    let m = t.match(/^Сделка создана на этапе «(.+)»/);
    if (m) { stageHit(norm(m[1]), '', n.at); continue; }
    m = t.match(/^Воронка: (.+?) → (.+)$/);
    if (m) { pipeCtx = norm(m[2]); if (pipeCtx === PAID_PIPE && !voided(n.at)) reach(5, n.at); continue; }
    m = t.match(/^Этап: (.+?) → (.+?)(?: \(причина была.*)?$/);
    if (m) { const a = side(m[1]), b = side(m[2]);
      // перенос из карточки сделки пишет только «Этап: Жду оплату → готовим документы»: оплата — только переход из этапа «Brocs» в этап «Рег Отдела»
      if (!a.pipe && !b.pipe && pipeCtx === homeName) {
        if (paidSt.has(b.st) && !paidSt.has(a.st)) { pipeCtx = PAID_PIPE; if (!voided(n.at)) reach(5, n.at); continue; }
        if (paidSt.has(a.st)) { pipeCtx = PAID_PIPE; reach(5, ''); continue; } // уже в «Рег Отделе», когда перешла — неизвестно
      }
      if (b.pipe) pipeCtx = b.pipe; else if (a.pipe) pipeCtx = a.pipe; stageHit(a.st, a.pipe, ''); stageHit(b.st, b.pipe, n.at); }
  }
  // Точная дата оплаты известна только из истории (перенос, этап) или по дате закрытия «Успешно реализовано»
  let paidAt = at[5] && at[5] !== created ? at[5] : '';
  // Текущее положение сделки
  const curName = norm(((pipes[curPipe] || {}).stages || {})[d.stage] || '');
  if (curPipe !== home && norm((pipes[curPipe] || {}).name) === PAID_PIPE) { if (!openV) reach(5, at[5] || d.updatedAt || created); } // переведена «без оплаты» — не продажа
  else if (curPipe === home) {
    if (d.stage === 'won') { reach(5, d.closedAt || d.updatedAt); if (!paidAt && d.closedAt) paidAt = d.closedAt; }
    else if (curName === POSTPONE) postponed = postponed || d.updatedAt || created;
    else if (curName === KASPI) kaspi = true;
    else if (STEP_OF[curName] != null) reach(STEP_OF[curName], '');
  }
  if (d.postpone && d.postpone.at) postponed = postponed || d.postpone.at;
  // Записи о продажах («Клиент оплатил?» при переводе в «Рег Отдел») — самый точный источник: дата и продавец
  const pays = (Array.isArray(d.payments) ? d.payments : []).filter(p => p && p.at && !p.void).sort((a, b) => a.at < b.at ? -1 : 1);
  if (pays.length) { reach(5, pays[0].at); paidAt = pays[0].at; }

  // Звонки и переписка: разговор или ответ клиента на наше сообщение — дозвонились
  let calls = 0, msgs = 0, first = '', lastOut = '', firstOut = '';
  // Только то, что было после заявки: старая переписка с давним клиентом — не дозвон по этой заявке
  chat = (chat || []).filter(c => c && c.at && !(c.sys === 'true' || c.sys === true) && (!created || c.at >= created));
  for (const c of chat) {
    const call = c.ty === 'call', talk = Number(c.talk) || 0;
    if (call) { calls++; if (talk > 0) { reach(1, c.at); if (!first || c.at < first) first = c.at; } }
    if (c.dir === 'out') {
      if (!call) msgs++;
      if (!first || c.at < first) first = c.at;
      if (!firstOut || c.at < firstOut) firstOut = c.at;
      if (!lastOut || c.at > lastOut) lastOut = c.at;
    }
  }
  if (firstOut) for (const c of chat) if (c && c.dir === 'in' && c.ty !== 'call' && c.at > firstOut) { reach(1, c.at); break; }
  // «Диалог» по активности: с клиентом реально общались (разговоры от 3 минут в сумме или по 5 сообщений с каждой стороны),
  // даже если менеджер не перевёл сделку на этап
  const byAt = chat.slice().sort((a, b) => a.at < b.at ? -1 : 1);
  let talkSum = 0, nIn = 0, nOut = 0, actAt = '', lastAct = '';
  for (const c of byAt) {
    if (c.ty === 'call') talkSum += Number(c.talk) || 0; else if (c.dir === 'in') nIn++; else if (c.dir === 'out') nOut++;
    if (!actAt && (talkSum >= ACT_TALK || (nIn >= ACT_MSGS && nOut >= ACT_MSGS))) actAt = c.at;
    if (c.ty !== 'call' || (Number(c.talk) || 0) > 0 || c.dir === 'out') lastAct = c.at;
  }
  const stageDialog = !!at[2];
  if (actAt) reach(2, actAt);
  // когда последний раз меняли этап или воронку
  let lastStage = created;
  for (const n of notes) if (/^(Этап: |Воронка: |Сделка создана на этапе)/.test(String(n.text)) && n.at > lastStage) lastStage = n.at;

  let step = 0; for (let i = STEPS.length - 1; i > 0; i--) if (at[i]) { step = i; break; }
  // После оплаты сделку передают в «Рег Отдел» другому сотруднику — оплату считаем тому, кто вёл её до передачи
  let seller = d.owner || '';
  if (pays.length) seller = pays[0].seller || seller;
  else if (step >= 5 && at[5]) {
    const lim = new Date(new Date(at[5]).getTime() - 6 * 3600e3).toISOString();
    const ch = notes.find(n => n.at >= lim && /^Ответственный: .+ → .+$/.test(String(n.text)));
    if (ch) { const nm = norm(String(ch.text).replace(/^Ответственный: /, '').split(' → ')[0]); if (byName[nm]) seller = byName[nm]; }
  }
  const closed = d.stage === 'lost' || d.stage === 'cold';
  const f = d.f || {}, rs = closed ? String(f.f_lost || f.f_cold || '').trim() : '';
  const reason = closed ? (rs && norm(rs) !== 'пусто' ? rs : (d.stage === 'cold' ? 'Холодная' : 'Не указана')) : '';
  const open = !closed && d.stage !== 'won' && curPipe === home && step < 5;
  const pp = d.postpone || null, waitUntil = pp && pp.until && pp.until > new Date(now).toISOString().slice(0, 10);
  const touch = lastOut || created;
  const stuck = open && !kaspi && !waitUntil && curName !== POSTPONE && now - new Date(touch).getTime() > 3 * DAY;
  // Общается, но не двигает: переписка или звонки за 3 дня, а этап не меняли 8 дней и больше
  const still = open && !kaspi && !waitUntil && curName !== POSTPONE && !!lastAct && now - new Date(lastAct).getTime() <= 3 * DAY && now - new Date(lastStage).getTime() >= 8 * DAY;
  return {
    id, t: String(d.title || '').slice(0, 80), o: seller, c: created, s: step, a: at,
    lost: closed ? reason : null, post: postponed ? { r: (pp && pp.reason) || 'Не указана', u: (pp && pp.until) || '', at: postponed } : null,
    k: kaspi, src: String(d.source || (Array.isArray(d.tags) && d.tags[0]) || (d.utm && d.utm.utm_source) || 'Не указан').slice(0, 40),
    calls, msgs, fr: first && created ? Math.max(0, Math.round((new Date(first) - new Date(created)) / 60000)) : null,
    stuck, still, ad: !!actAt && !stageDialog, ls: lastStage, la: lastAct, last: lastOut || '', pa: paidAt, pays: pays.map(p => ({ at: p.at, o: p.seller || d.owner || '', b: Number(p.amount) || 0 })), b: Number(d.budget) || 0, st: d.stage || '', open
  };
}

// src: { deals(fromIso, toIso) → [{id, data}], chat(ids) → {dealId: [{ty,dir,at,talk,sys}]}, pipes() → [{id, data}] }
async function funnel(src, { from, to, home = 'main', owner = '', lite = false, paid = false, now = Date.now() }) {
  const pl = await src.pipes(), pipes = {};
  pl.forEach(p => { const st = {}; ((p.data && p.data.stages) || []).forEach(s => { st[s.id] = s.name; }); st.won = 'Успешно реализовано'; st.lost = 'Закрыто и не реализовано'; st.cold = 'Холодная'; pipes[p.id] = { name: (p.data && p.data.name) || p.id, stages: st }; });
  const byName = {}; ((await src.members()) || []).forEach(m => { const n = norm(m.data && m.data.name); if (n && !byName[n]) byName[n] = m.id; });
  // paid — оплаты, пришедшие за период, по дате оплаты (заявка могла быть когда угодно)
  const paidStages = Object.entries((pipes[home] || {}).stages || {}).filter(([, n]) => STEP_OF[norm(n)] === 5).map(([id]) => id);
  const deals = (paid ? await src.paidDeals(from, to, paidStages) : await src.deals(from, to)).filter(x => x && x.data);
  if (paid) lite = true;
  const chat = lite ? {} : await src.chat(deals.map(x => x.id));
  // имя и телефон клиента — для проверки цифр по списку сделок
  const cids = [...new Set(deals.map(x => x.data.contact).filter(Boolean))], ct = (lite && !paid) || !src.contacts ? {} : await src.contacts(cids);
  const rows = [];
  for (const x of deals) { const r = dealPath(x.id, x.data, chat[x.id], pipes, home, now, byName);
    if (r && paid) {
      // оплаты за период: по записям о продажах (повторная покупка — отдельная продажа), иначе по дате перевода
      const inP = r.pays.filter(p => p.at >= from && p.at < to);
      const list = inP.length ? inP.map((p, i) => Object.assign({}, r, { pa: p.at, o: p.o, b: p.b || r.b, n: r.pays.indexOf(p) + 1 })) : (!r.pays.length && r.pa && r.pa >= from && r.pa < to ? [r] : []);
      const c = ct[x.data.contact];
      list.forEach(q => { if (owner && q.o !== owner) return; if (c) { q.cn = String(c.name || '').slice(0, 60); q.ph = String(c.phone || '').slice(0, 30); } rows.push(q); });
      continue;
    }
    if (r && (!owner || r.o === owner)) { const c = ct[x.data.contact]; if (c) { r.cn = String(c.name || '').slice(0, 60); r.ph = String(c.phone || '').slice(0, 30); } rows.push(r); } }
  return { ok: true, steps: STEPS, from, to, home, lite: !!lite, paid: !!paid, rows };
}

// Источник данных на сервере: запросы к базе с секретным ключом
function serverSrc(sb) {
  const get = async (what, path) => { const r = await sb(path); if (!r.ok) throw new Error(what + ': база ответила ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 120)); return Array.isArray(r.body) ? r.body : []; };
  // по id (первичный ключ) — постранично по id
  const byId = async (what, base) => { const out = []; let after = '';
    for (let i = 0; i < 40; i++) { const b = await get(what, base + '&order=id&limit=1000' + (after ? '&id=gt.' + encodeURIComponent(after) : '')); out.push(...b); if (b.length < 1000) break; after = b[b.length - 1].id; }
    return out; };
  // по выражению (дата заявки, сделка у сообщения) — без сортировки по id, иначе база перебирает всю таблицу по ключу
  const byOffset = async (what, base, order) => { const out = [];
    for (let off = 0; off < 40000; off += 1000) { const b = await get(what, base + '&order=' + order + '&limit=1000&offset=' + off); out.push(...b); if (b.length < 1000) break; }
    return out; };
  return {
    pipes: () => byId('Воронки', '/rest/v1/docs?col=eq.pipelines&select=id,data'),
    members: () => byId('Сотрудники', '/rest/v1/docs?col=eq.members&select=id,data'),
    contacts: async ids => { const out = {}; for (let i = 0; i < ids.length; i += 150) { const rows = await byId('Контакты', '/rest/v1/docs?col=eq.contacts&select=id,name:data->>name,phone:data->>phone&id=in.(' + ids.slice(i, i + 150).map(encodeURIComponent).join(',') + ')'); rows.forEach(r => { out[r.id] = r; }); } return out; },
    paidDeals: (f, t, st) => byId('Оплаты месяца', '/rest/v1/docs?col=eq.deals&select=id,data&updated_at=gte.' + encodeURIComponent(f) + '&or=(data->>pipeline.eq.p_reg,data->>stage.in.(' + ['won'].concat(st || []).map(encodeURIComponent).join(',') + '))'),
    deals: (f, t) => byOffset('Сделки месяца', '/rest/v1/docs?col=eq.deals&select=id,data&data->>createdAt=gte.' + encodeURIComponent(f) + '&data->>createdAt=lt.' + encodeURIComponent(t), 'data->>createdAt.asc'),
    chat: async ids => { const out = {}, parts = []; for (let i = 0; i < ids.length; i += 20) parts.push(ids.slice(i, i + 20));
      let k = 0; const worker = async () => { while (k < parts.length) { const p = parts[k++];
        const rows = await byOffset('Переписка', '/rest/v1/docs?col=eq.chat&select=id,d:data->>deal,ty:data->>type,dir:data->>dir,at:data->>at,talk:data->call->>talk,sys:data->>sys&data->>deal=in.(' + p.map(encodeURIComponent).join(',') + ')', 'data->>deal.asc');
        rows.forEach(r => { (out[r.d] = out[r.d] || []).push(r); }); } };
      await Promise.all(Array.from({ length: 6 }, worker)); return out; }
  };
}

module.exports = { STEPS, STEP_OF, dealPath, funnel, serverSrc };
