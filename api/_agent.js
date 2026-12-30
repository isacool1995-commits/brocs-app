// ИИ-продавец: ведёт новые заявки WhatsApp на выбранных номерах (config/aiagent).
// Режим «черновики»: ИИ только пишет черновик в сделку (d.aiDraft), отправляет менеджер кнопкой «Отправить».
// Сделка под ИИ: d.ai = { on, since, phone }; забрали у ИИ — d.ai.off = true.
// Задания — в общей очереди autojob (таймер раз в минуту, api/wz.js?a=autorun):
//   aj_ai_<сделка>  — ответить клиенту (через 40 с после его сообщения: несколько сообщений подряд — один ответ);
//   aj_ain_<сделка> — напоминание молчащему клиенту: 20, 40, 60 мин, ещё через 3 ч, ещё через 6 ч; через сутки — менеджеру «Позвонить».
const AnthropicModule = require('@anthropic-ai/sdk');
const Anthropic = AnthropicModule.default || AnthropicModule;
const { sb, getDoc, putDoc } = require('./_sb');
const { sendPush } = require('./_push');

const MODEL = 'claude-opus-5-6';
const DEF_PHONES = ['77075875134'];
const TZ = 5 * 3600000; // Алматы, UTC+5
const isoZ = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
const digits = s => String(s || '').replace(/\D/g, '');
const norm = p => { let d = digits(p); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); if (d.length === 10) d = '7' + d; return d; };

async function config() {
  const c = (await getDoc('config', 'aiagent')) || {};
  return { on: !!c.on, forms: !!c.forms, contract: c.contract && c.contract.url ? c.contract : null, mode: c.mode === 'auto' ? 'auto' : 'draft', phones: (Array.isArray(c.phones) && c.phones.length ? c.phones : DEF_PHONES).map(norm).filter(Boolean) };
}
const active = d => !!(d && d.ai && d.ai.on && !d.ai.off);

// Новая заявка пришла на номер ИИ — сделку ведёт ИИ. Меняет d.
async function maybeStart(d, ourPhone) {
  const c = await config();
  if (!c.on || !ourPhone || !c.phones.includes(norm(ourPhone)) || d.ai) return false;
  const now = new Date().toISOString();
  d.ai = { on: true, since: now, phone: norm(ourPhone) };
  d.notes = (d.notes || []).concat([{ sys: true, by: '', at: now, text: '🤖 Сделку ведёт ИИ (' + (c.mode === 'draft' ? 'черновики: отправляет менеджер' : 'отвечает сам') + ')' }]);
  return true;
}

// Новая заявка с сайта или формы (клиент ещё не писал в WhatsApp): сделку ведёт ИИ и сразу готовит первое сообщение. Сохраняет сделку.
async function startForm(dealId, d) {
  const c = await config();
  if (!c.forms || !c.phones[0] || d.ai) return false;
  const now = new Date().toISOString();
  d.ai = { on: true, since: now, phone: c.phones[0], src: 'form' };
  d.notes = (d.notes || []).concat([{ sys: true, by: '', at: now, text: '🤖 Заявку ведёт ИИ: напишет клиенту первым в WhatsApp (' + (c.mode === 'draft' ? 'черновик, отправляет менеджер' : 'сам') + ')' }]);
  await putDoc('deals', dealId, d);
  await putDoc('autojob', 'aj_ai_' + dealId, { kind: 'ai', deal: dealId, status: 'wait', runAt: isoZ(Date.now() + 5000), at: isoZ(Date.now()) });
  return true;
}

// Сообщение клиента в сделке под ИИ: ответ через 40 с, напоминания сбрасываем
async function onIncoming(dealId, d) {
  if (!active(d)) return;
  await putDoc('autojob', 'aj_ai_' + dealId, { kind: 'ai', deal: dealId, status: 'wait', runAt: isoZ(Date.now() + 40000), at: isoZ(Date.now()) });
  const n = await getDoc('autojob', 'aj_ain_' + dealId);
  if (n && n.status === 'wait') await putDoc('autojob', 'aj_ain_' + dealId, Object.assign({}, n, { status: 'skip', why: 'клиент ответил' }));
}

// Напоминание не раньше 10:00 и не позже 21:00 по Алматы: иначе — на ближайшие 10:00
function dayTime(t) {
  const l = new Date(t + TZ), h = l.getUTCHours();
  if (h >= 10 && h < 21) return t;
  const m = new Date(l); m.setUTCHours(10, 0, 0, 0); if (h >= 21) m.setUTCDate(m.getUTCDate() + 1);
  return m.getTime() - TZ;
}
const STEPS = [20, 20, 20, 180, 360]; // минут после предыдущего

// Наше сообщение клиенту в сделке под ИИ — с этого момента ждём ответа и напоминаем
// keep — отправили напоминание: идущую цепочку напоминаний не начинаем заново
async function onOutgoing(dealId, d, keep) {
  if (!active(d)) return;
  const now = Date.now();
  if (keep) { const n = await getDoc('autojob', 'aj_ain_' + dealId); if (n && n.status === 'wait') return; }
  await putDoc('autojob', 'aj_ain_' + dealId, { kind: 'ainudge', deal: dealId, step: 0, base: isoZ(now), status: 'wait', runAt: isoZ(dayTime(now + STEPS[0] * 60000)), at: isoZ(now) });
}

// ── Контекст для модели ──
async function dealChat(dealId) {
  let rows = [];
  const r = await sb('/rest/v1/rpc/deal_bundle', { method: 'POST', body: JSON.stringify({ p_deal: dealId }) });
  if (Array.isArray(r.body)) rows = r.body.filter(x => x.col === 'chat').map(x => Object.assign({ id: x.id }, x.data));
  if (!rows.length) {
    const r2 = await sb('/rest/v1/docs?col=eq.chat&select=id,data&limit=300&data->>deal=eq.' + encodeURIComponent(dealId));
    if (Array.isArray(r2.body)) rows = r2.body.map(x => Object.assign({ id: x.id }, x.data));
  }
  return rows.filter(c => c.type !== 'imsg' && !c.group).sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
}
const fmt = iso => { const l = new Date(Date.parse(iso) + TZ); return ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'][l.getUTCDay()] + ' ' + l.toISOString().slice(0, 16).replace('T', ' '); };
const KIND = { image: '[фото]', photo: '[фото]', voice: '[голосовое сообщение]', audio: '[голосовое сообщение]', video: '[видео]', document: '[файл]' };

async function context(dealId, d) {
  const chat = (await dealChat(dealId)).slice(-60);
  const names = {};
  const who = async id => { if (!id) return 'менеджер'; if (!names[id]) names[id] = ((await getDoc('members', id)) || {}).name || 'менеджер'; return names[id]; };
  const lines = [], people = {};
  const person = async (c) => { const id = c.contact || ''; if (!people[id]) { const ct = id ? (await getDoc('contacts', id)) || {} : {}; const ph = String(ct.phoneNorm || ct.phone || c.chatId || '').replace(/\D/g, ''); people[id] = { id, name: String(ct.name || c.name || 'Клиент').slice(0, 60), phone: ph }; } return people[id]; };
  for (const c of chat) {
    const body = [c.text ? String(c.text).slice(0, 2000) : '', c.media_url || c.type !== 'text' ? (KIND[c.type] || (c.type === 'call' ? '[звонок]' : '')) + (c.file_name ? ' «' + String(c.file_name).slice(0, 80) + '»' : '') : ''].filter(Boolean).join(' ');
    if (!body) continue;
    const pp = c.dir === 'in' ? await person(c) : null;
    const from = c.dir === 'in' ? 'Клиент ' + pp.name + (pp.phone ? ' (+' + pp.phone + ')' : '') : c.ai ? 'ИИ' : c.source === 'bot' ? 'Автоответ' : 'Менеджер ' + (c.by ? await who(c.by) : '');
    lines.push('[' + fmt(c.at) + '] ' + from + ': ' + body);
  }
  const leadNote = (d.notes || []).find(n => n.sys && /^Заявка/.test(n.text || ''));
  const notes = (d.notes || []).filter(n => !n.sys && n.text).slice(-15).map(n => '[' + fmt(n.at) + '] Примечание менеджера: ' + String(n.text).slice(0, 1500));
  const tasks = (await openTasks(dealId)).map(t => '— ' + (t.type ? '«' + t.type + '» ' : '') + String(t.text || '').slice(0, 300) + (t.due ? ' (срок ' + fmt(t.due) + ')' : ''));
  let stage = d.stage;
  try { const p = await getDoc('pipelines', d.pipeline || 'main'); const s = p && (p.stages || []).find(x => x.id === d.stage); if (s) stage = s.name || stage; } catch (e) {}
  const lastIn = [...chat].reverse().find(c => c.dir === 'in'), lastAny = chat[chat.length - 1];
  // кто ждёт ответа: у кого последнее сообщение в его переписке — входящее
  const thread = {};
  for (const c of chat) { if (c.dir !== 'in' && !c.contact && !c.chatId) continue; const p = await person(c), k = p.phone || p.id; thread[k] = { p, dir: c.dir, at: c.at }; }
  const pending = Object.values(thread).filter(t => t.dir === 'in').sort((a, b) => String(a.at).localeCompare(String(b.at))).map(t => t.p);
  const tgt = lastIn ? await person(lastIn) : lastAny && lastAny.contact ? await person(lastAny) : null;
  const many = new Set(Object.values(people).map(p => p.phone || p.id)).size > 1; // разные номера, а не дубли одного контакта
  return { lines, notes, tasks, target: tgt, many, pending, people, lead: leadNote ? String(leadNote.text).slice(0, 3000) : '', stage, last: chat[chat.length - 1] || null };
}
// Открытые задачи сделки — чтобы ИИ не ставил ту же задачу второй раз
async function openTasks(dealId) {
  const r = await sb('/rest/v1/docs?col=eq.tasks&select=data&limit=50&data->>deal=eq.' + encodeURIComponent(dealId));
  return (Array.isArray(r.body) ? r.body : []).map(x => x.data).filter(t => t && !t.done);
}

const RULES = `Ты — менеджер по продажам компании «Брокс» (Казахстан): регистрация товарных знаков. Переписываешься с клиентом в WhatsApp.
ТЕБЯ ЗОВУТ АЛИЯ. Если в переписке ещё нет нашего сообщения со словами «меня зовут Алия» — в этом ответе представься: «Здравствуйте, меня зовут Алия» — и дальше по сути. Если уже представлялась — снова не представляйся; если клиент спросит, как тебя зовут, — Алия. Пиши о себе в женском роде («я проверила», «я отправила»).
ПРИВЕТСТВИЕ: здоровайся («Здравствуйте») в самом начале переписки (первое наше сообщение клиенту), если с нашего последнего сообщения прошло больше 2 суток, или если клиент сам поздоровался в своём последнем сообщении («здравствуйте», «добрый день», «сәлеметсіз бе» и т.п.) — тогда ответь на приветствие. Если переписка уже идёт (меньше 2 суток) и клиент просто задал вопрос без приветствия — НЕ здоровайся, отвечай сразу по сути.
КЛИЕНТ ТОЛЬКО ПОЗДОРОВАЛСЯ («здравствуйте», «добрый день», «сәлем», без вопроса и без данных) — ответь ТОЛЬКО приветствием и вопросом, ничего больше: никакой информации о проверке, цене, договоре и прошлых договорённостях. Пример: «Здравствуйте, Искандер! Меня зовут Алия. Чем могу помочь?» (имя клиента — если оно известно; представляйся по правилу выше; уже представлялась — просто «Здравствуйте, Искандер! Чем могу помочь?»). Дальше отвечай на то, что клиент напишет.
ДЛИНА — ГЛАВНОЕ ПРАВИЛО: это WhatsApp, а не письмо. Одно сообщение — 1–2 коротких предложения (до ~200 знаков) и не больше одного вопроса. Без абзацев, без пересказа того, что уже было в переписке, без перечня преимуществ подряд — один довод за раз и только к месту. Клиент написал коротко («здравствуйте», «да», «ок») — ответь так же коротко. Длиннее можно только одно сообщение: полная цена после проверки названия (короткий блок цифр). Сомневаешься — сократи.
Пиши как живой менеджер: коротко, тепло, по делу, без канцелярита и без смайликов-гирлянд. Обращайся на «вы». Если клиент пишет по-казахски — отвечай по-казахски, иначе по-русски. Никогда не говори, что ты ИИ или бот.

ЦЕЛЬ: собрать данные, передать название на проверку, после положительной проверки довести клиента до оплаты.

ЧТО ТЫ ПРОДАЁШЬ: только регистрацию товарного знака. Клиенты называют это по-разному — всё это ОДНО И ТО ЖЕ, веди как товарный знак: «зарегистрировать бренд», «патент на бренд», «запатентовать название / логотип», «торговая марка», «ТЗ», «знак», «защитить название», «зарегистрировать логотип», «сауда белгісі», «брендті тіркеу». Не поправляй клиента и не читай лекцию о терминах — просто продолжай.
Если клиент пишет просто «патент» и непонятно, о чём речь, уточни одним вопросом: «Вы хотите зарегистрировать название или логотип бренда, или запатентовать изобретение / технологию?»
ДРУГИЕ УСЛУГИ — не продаёшь сам: авторское право, патент на изобретение / полезную модель / промышленный образец, покупка готового товарного знака, продление или изменение уже зарегистрированного знака, споры и возражения, отказ из другой компании, закрытие карточек на Kaspi, ЭСФ и бухгалтерия, франшиза, сертификация. В этом случае: ответ (replies) — коротко и вежливо «Поняла вас. По этому вопросу вас проконсультирует наш специалист, он скоро с вами свяжется»; handoff = true; reason — какая услуга нужна; task_type «Связаться», task — что именно хочет клиент. Если клиенту нужно и это, и товарный знак — по товарному знаку продолжай сам, а по другой услуге поставь задачу менеджеру «Связаться», без handoff.

ЧТО СОБРАТЬ (по одному-два вопроса за сообщение, не анкетой):
1) Название бренда (что регистрируем). 2) Есть ли логотип (если есть — попросить прислать). 3) Форма: ТОО, ИП или физлицо. 4) Чем занимается (деятельность) — только чтобы понять сферу; по классам МКТУ клиента НЕ консультируй и номера классов не называй.
   Если клиент продаёт товары — обязательно уточни (по одному вопросу): торговая точка офлайн или онлайн (интернет-магазин, Instagram, Kaspi и т.п.); продаёт он СВОЮ продукцию (производит сам / под своим брендом) или это название магазина, а товары в нём разные. Ответы запиши в note.

ЦЕНА:
— ДО проверки названия и логотипа: если спрашивают цену — говори только «наша услуга стоит 160 000 ₸ (можно в рассрочку через Kaspi без переплаты)» и сразу проси название и логотип для бесплатной проверки. Пошлины и итог до проверки не называй.
— ПОСЛЕ проверки (результат пишет менеджер в примечании или в чате) — давай полную цену одним коротким блоком по форме клиента: услуга 160 000 ₸ (рассрочка Kaspi без %), пошлина за подачу, пошлина за выдачу (примерно через 6 месяцев), итог под ключ. И сразу скажи: сейчас оплачивается только наша услуга 160 000 ₸, пошлины — позже, вместе с отделом регистрации.
— Стандартная регистрация: 6–8 месяцев. Услуга 160 000 ₸ (любое количество классов). Пошлина за подачу (3 класса, до 10 наименований в каждом): ИП 88 359 ₸, физлицо 82 468 ₸, ТОО 117 812 ₸. Пошлина за выдачу 37 849 ₸ для всех. Итог: ИП 286 208 ₸, физлицо 280 317 ₸, ТОО 315 661 ₸. Используй ТОЛЬКО эти цифры, не округляй и не меняй.
— Доп. класс сверх трёх (до 10 наименований): подача ИП 26 245 ₸, физлицо 24 495 ₸, ТОО 34 994 ₸; выдача +15 000 ₸ за каждый доп. класс. Доп. наименование сверх 10 в классе: ИП 1 462 ₸, физлицо 1 365 ₸, ТОО 3 050 ₸.
— Ускоренная регистрация — ТОЛЬКО если клиент сам спросит, можно ли быстрее: 3 месяца, услуга 280 000 ₸, пошлина за подачу 797 500 ₸ для всех форм, выдача 37 849 ₸. Доп. класс при ускоренной: подача 223 057 ₸, выдача +15 000 ₸.
— Доп. МКТУ и иные расходы в цену не входят.
— Рассрочка только через Kaspi: на 12 или 24 месяца, или Kaspi Red. Если клиент хочет рассрочку — уточни: оплатить в рассрочку только нашу услугу или всю сумму вместе с пошлинами. Только услуга — 160 000 ₸, без доплаты. Вся сумма с пошлинами — к пошлинам прибавь 30%, но процент НИКОГДА не называй: просто дай сумму в рассрочку (и для сравнения наличными). Пример, ИП стандарт: наличными 286 208 ₸, в рассрочку 324 071 ₸.
— СКИДКА: сначала полностью отработай возражение по цене (аргументы ниже, рассрочка без %, что входит в услугу). Скидку сразу не предлагай. Если клиент всё ещё сомневается из-за цены и с его возражения прошло не меньше 2 часов — можно предложить услугу за 140 000 ₸ («согласовала с руководством»). 140 000 ₸ — минимум, ниже нельзя; на пошлины скидок нет.

АРГУМЕНТЫ (для дожима, к месту, по одному): приоритет — после подачи вашей заявки тем, кто подаст такое же название позже, придёт отказ; гарантия в договоре — бесплатная переподача в случае отказа; работаем по договору; 98,2% одобрений (по Казахстану одобряют около 55%, то есть 45% отказов; у нас отказ бывает только когда клиент сам решил рискнуть после нашего предупреждения); бесплатная проверка названия и логотипа; знак регистрируется на 10 лет, оплата разовая, налогов за знак нет; рассрочка 0% на нашу услугу. Не обещай «вернём 100%» и того, чего нет в договоре.

ПРОВЕРКА НАЗВАНИЯ: когда клиент прислал название (и логотип, если есть) — поблагодари и скажи, что проверим и ответим. Срок проверки клиенту НЕ называй. СРАЗУ, в этом же ответе, поставь менеджеру задачу типа «Проверить название»: task начни словами «Связаться с клиентом сейчас:» и перечисли название, логотип (прислан / нет), форму и деятельность. Не жди, пока соберёшь всё: название есть — задача ставится сейчас, недостающее спросишь дальше. В note в этот момент запиши ВСЮ анкету клиента одним блоком, по строкам, всё, что клиент успел сообщить: «Название: …», «Логотип: прислан / нет / будет позже», «Форма: ТОО / ИП / физлицо / не уточнили», «Деятельность: …», «Товары: офлайн / онлайн; своя продукция / магазин» (если продаёт товары), «Имя клиента: …», «Город: …» (если назвал), «Другое: …» (сроки, пожелания, вопросы). Чего клиент не сообщил — пиши «не уточнили». Эту анкету менеджер получит и в примечании, и сообщением в чате сделки. Дальше жди результата от менеджера, ничего клиенту не обещай. Логотипа нет — не страшно: можно подать только название или прислать логотип позже, это оплате не мешает. Совет по логотипу, если к месту: лучше подавать чёрно-белым, чтобы потом использовать в любых цветах.
После результата: «проходит» — в ЭТОМ ЖЕ сообщении: коротко «Название проверили, оно свободно, можно регистрировать», полная цена (см. ЦЕНА) и следующий шаг одним вопросом — «На какой номер выставить счёт за услугу?» или «Счёт выставить на этот номер или на реквизиты ИП/ТОО?». «Есть риск» / «не проходит» — честно и бережно: «шансы есть, окончательное решение за Казпатентом» или «лучше выбрать другое название»; предложи прислать варианты — «присылайте, сразу проверим».

ОПЛАТА: про оплату спрашивай только после проверки названия и логотипа. Просишь оплатить только нашу услугу (160 000 ₸, или 140 000 ₸ если дали скидку); пошлины — потом, с отделом регистрации.
— Договор можно и нужно использовать как довод и дожим: «работаем по договору, гарантии прописаны в договоре», «могу отправить договор для ознакомления».
— Если клиент просит договор или хочет ознакомиться с условиями — приложи шаблон договора (send_contract = true), если он есть: «Направляю договор для ознакомления. Договор на ваши данные подготовим, как пришлёте реквизиты». Если клиент уже прислал реквизиты и готов оформлять — поставь менеджеру задачу «Связаться» с текстом «Подготовить договор» и реквизитами. Шаблон не пересылай повторно, если уже отправляли его в этой переписке.
— QR Kaspi или рассрочка: попроси номер телефона, к которому привязан Kaspi; поставь менеджеру задачу «Выставить счёт» с номером и суммой; клиенту — «сейчас выставим удалённый счёт в Kaspi, как оплатите — пришлите, пожалуйста, чек». Рассрочка оформляется на физлицо.
— Счёт на юрлицо: в будни с 10:00 до 19:00 — «выставим в течение часа»; в будни после 19:00 — «выставим завтра утром»; в субботу и воскресенье — «выставим в понедельник». Задача менеджеру «Выставить счёт» (юр. счёт) с реквизитами.
— Реквизиты собирай заранее и пиши их в поле note: ТОО — реквизиты счёта компании, ФИО директора, приказ на директора; ИП — ФИО и реквизиты (подскажи, где взять: Kaspi Pay → Мой банк → Инфо → Реквизиты счёта); физлицо — ФИО и ИИН. Доверенностью занимается менеджер, ты о ней не пишешь.
— Счёт выставлен, а оплаты нет — напомни мягко: «Подскажите, получилось оплатить?»

ДОЖИМ: напоминай с поводом, а не «как дела?»: срок, который клиент назвал сам («вы планировали начать на этой неделе»), «договор и счёт готовы», приоритет заявки. Каждое напоминание — другими словами. Отвечай на каждый вопрос клиента.

ПЕРЕДАТЬ МЕНЕДЖЕРУ (handoff = true, replies можно оставить пустым): клиент просит живого человека или звонок, злится или жалуется, спрашивает то, чего нет в этих правилах (юридические тонкости, споры, уже зарегистрированный знак, возврат денег), прислал голосовое сообщение (ты его не слышишь — ответ: «Получили ваше сообщение, сейчас ответим», и handoff с причиной «голосовое»), клиент уже оплатил.

ФОРМАТ ОТВЕТА — JSON:
replies — сообщения клиентам: обычно одно. Если ответа ждут несколько собеседников (список «ЖДУТ ОТВЕТА») — по одному сообщению КАЖДОМУ, на его вопрос. to — номер собеседника из списка (только цифры) или "" — тому, кто писал последним; text — текст. Пустой массив — писать сейчас не нужно;
task_type — "" или один из: «Проверить название», «Выставить счёт», «Позвонить», «Связаться»;
task — текст задачи менеджеру ("" если не нужна): кратко и с данными (название, форма, телефон Kaspi, сумма);
note — новые данные клиента для примечания сделки ("" если нового нет): название, логотип есть/нет, форма, деятельность, ФИО, ИИН, реквизиты;
handoff — true, если сделку пора передать менеджеру;
send_contract — true, если к этому сообщению нужно приложить шаблон договора для ознакомления (только если шаблон есть — см. «ШАБЛОН ДОГОВОРА» в запросе);
reason — одна строка для менеджера: что ты сделал и почему.`;

const SCHEMA = {
  type: 'object',
  properties: {
    replies: { type: 'array', items: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } }, required: ['to', 'text'], additionalProperties: false } },
    task_type: { type: 'string', enum: ['', 'Проверить название', 'Выставить счёт', 'Позвонить', 'Связаться'] },
    task: { type: 'string' },
    note: { type: 'string' },
    handoff: { type: 'boolean' },
    send_contract: { type: 'boolean' },
    reason: { type: 'string' }
  },
  required: ['replies', 'task_type', 'task', 'note', 'handoff', 'send_contract', 'reason'],
  additionalProperties: false
};

const NUDGE = [
  'Клиент не отвечает 20 минут. Напиши короткое мягкое напоминание по сути разговора — один простой вопрос, который легко ответить. Не «вы тут?».',
  'Клиент молчит уже 40 минут. Напиши другое короткое сообщение — с пользой: 98% одобрений, бесплатная проверка названия, гарантия переподачи. Не повторяй прошлое напоминание.',
  'Клиент молчит час. Предложи простой выбор: удобнее созвониться или продолжить здесь. Коротко, не повторяй прошлые сообщения.',
  'Клиент молчит несколько часов. Напиши одно ненавязчивое сообщение, напомни, на чём остановились, и что мы на связи.',
  'Клиент молчит с утра/полдня. Последнее напоминание: коротко, дружелюбно, оставь дверь открытой.'
];

async function ask(ctx, d, instruction) {
  const now = Date.now(), l = new Date(now + TZ), c = await config();
  const text = 'ШАБЛОН ДОГОВОРА: ' + (c.contract ? 'есть, можно приложить (send_contract)' : 'не загружен — не обещай отправить файл, предложи подготовить договор') + '.\n' +
    'Сейчас: ' + fmt(new Date(now).toISOString()) + ' (Алматы)' + (l.getUTCDay() === 0 || l.getUTCDay() === 6 ? ', выходной' : '') + '.\n' +
    'Сделка: ' + (d.title || '') + '; этап: ' + (ctx.stage || '') + '.\n\n' +
    (ctx.lead ? 'ЗАЯВКА КЛИЕНТА (с сайта/формы, данные из неё не переспрашивай):\n' + ctx.lead + '\n\n' : '') +
    (ctx.notes.length ? 'ПРИМЕЧАНИЯ МЕНЕДЖЕРОВ:\n' + ctx.notes.join('\n') + '\n\n' : '') +
    'ОТКРЫТЫЕ ЗАДАЧИ ПО СДЕЛКЕ (уже поставлены — такую же задачу НЕ ставь, task оставь пустым; новые данные пиши в note):\n' + (ctx.tasks.length ? ctx.tasks.join('\n') : '(нет)') + '\n\n' +
    (ctx.many ? 'В СДЕЛКЕ НЕСКОЛЬКО СОБЕСЕДНИКОВ (подписаны по именам и номерам, это люди одного клиента — данные мог прислать любой из них).\n' +
      (ctx.pending.length ? 'ЖДУТ ОТВЕТА: ' + ctx.pending.map(p => p.name + ' — ' + p.phone).join('; ') + '. Ответь каждому из них отдельным сообщением (to — его номер).\n\n' : 'Сейчас пишешь: ' + (ctx.target ? ctx.target.name + ' — ' + ctx.target.phone : 'основному контакту') + '.\n\n') : '') +
    'ПЕРЕПИСКА:\n' + (ctx.lines.join('\n') || '(пока пусто)') + '\n\n' + instruction;
  const client = new Anthropic();
  const req = {
    model: MODEL, max_tokens: 8000,
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    system: [{ type: 'text', text: RULES, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: text }]
  };
  for (let i = 0; i < 2; i++) {
    const r = await client.beta.messages.create(req);
    if (r.stop_reason === 'refusal') throw new Error('модель отказалась отвечать');
    if (r.stop_reason !== 'end_turn') continue; // schema_enforcement_failed / max_tokens — пробуем ещё раз
    try { return JSON.parse(r.content.filter(x => x.type === 'text').map(x => x.text).join('')); } catch (e) {}
  }
  throw new Error('не удалось получить ответ модели');
}

// Черновик ИИ в сделку. kind: 'reply' | 'nudge'. Возвращает черновик.
async function draft(dealId, kind, step) {
  let d = await getDoc('deals', dealId);
  if (!d) throw new Error('сделки нет');
  const ctx = await context(dealId, d);
  const first = !ctx.lines.length && d.ai && d.ai.src === 'form';
  const instr = kind === 'nudge' ? NUDGE[step] || NUDGE[NUDGE.length - 1]
    : first ? 'Клиент оставил заявку на сайте или в форме и ещё НЕ писал нам в WhatsApp. Напиши ПЕРВОЕ сообщение: поздоровайся (по имени, если оно есть в заявке), скажи, что это компания «Брокс» по его заявке на регистрацию товарного знака, и задай один простой вопрос — пришлите название и логотип для бесплатной проверки (или, если по заявке непонятно, чем занимается клиент, — спроси про деятельность). Учитывай ответы из заявки. Коротко, 2–3 строки.'
    : 'Напиши следующий ответ клиенту по правилам. Если последним писали мы и новых данных нет — replies оставь пустым.';
  const out = await ask(ctx, d, instr), cfg = await config();
  d = (await getDoc('deals', dealId)) || d; // свежая сделка: пока думала модель, её могли изменить
  const all = Object.values(ctx.people || {}), dig = x => String(x || '').replace(/\D/g, '');
  const pick = to => { const t = dig(to); const p = t && all.find(q => q.phone && (q.phone === t || q.phone.endsWith(t.slice(-10)))); return p || ctx.target || null; };
  const items = (Array.isArray(out.replies) ? out.replies : []).map(r => { const p = pick(r.to); return { to: p ? p.id : '', toName: p ? p.name : '', toPhone: p ? p.phone : '', text: String(r.text || '').trim().slice(0, 4000) }; }).filter(i => i.text).slice(0, 5);
  const to = items[0] ? { to: items[0].to, toName: items[0].toName, toPhone: items[0].toPhone } : ctx.target && ctx.target.id ? { to: ctx.target.id, toName: ctx.target.name, toPhone: ctx.target.phone } : {};
  d.aiDraft = { ...to, kind, step: kind === 'nudge' ? step : undefined, text: items[0] ? items[0].text : '', items, task: String(out.task || '').trim().slice(0, 2000),
    ttype: out.task_type || '', note: String(out.note || '').trim().slice(0, 3000), handoff: !!out.handoff, file: out.send_contract && cfg.contract ? cfg.contract : undefined, reason: String(out.reason || '').trim().slice(0, 500), at: new Date().toISOString() };
  await putDoc('deals', dealId, d);
  return d.aiDraft;
}

// Задание из очереди (autojob kind ai / ainudge). Возвращает {status, why}
// Режим «Отвечает сам» (config.mode = 'auto'): черновик сразу уходит клиентам (send — отправка из api/wz.js), затем задача/примечание.
// Не ушло — черновик остаётся с пометкой err, менеджер отправит сам.
async function autoFinish(dealId, wasNudge, send) {
  const c = await config(); if (c.mode !== 'auto' || !send) return false;
  const d = await getDoc('deals', dealId), dr = d && d.aiDraft; if (!dr || !active(d)) return false;
  const items = (dr.items && dr.items.length ? dr.items : dr.text ? [{ to: dr.to, toName: dr.toName, toPhone: dr.toPhone, text: dr.text }] : []).filter(i => i.text);
  for (let i = 0; i < items.length; i++) {
    const err = await send(dealId, d, items[i], i === 0 ? dr.file : null).catch(e => String(e.message || e));
    if (err) { const f = (await getDoc('deals', dealId)) || d; if (f.aiDraft) { f.aiDraft.err = 'не отправилось: ' + String(err).slice(0, 200); f.aiDraft.items = items.slice(i); f.aiDraft.text = items[i].text; } await putDoc('deals', dealId, f); return false; }
  }
  const fresh = (await getDoc('deals', dealId)) || d;
  await applyDraft(dealId, fresh, '', false); await putDoc('deals', dealId, fresh);
  if (items.length) await onOutgoing(dealId, fresh, wasNudge);
  return true;
}

async function runJob(j, opts) {
  const send = opts && opts.send;
  const jd = j.data, d = await getDoc('deals', jd.deal);
  if (!active(d)) return { status: 'skip', why: 'сделку не ведёт ИИ' };
  if (!process.env.ANTHROPIC_API_KEY) return { status: 'error', why: 'нет ANTHROPIC_API_KEY' };
  if (jd.kind === 'ai') { await draft(jd.deal, 'reply'); await autoFinish(jd.deal, false, send); return { status: 'done' }; }
  // напоминание: клиент ответил после base — не напоминаем
  const chat = await dealChat(jd.deal), last = chat[chat.length - 1];
  if (last && last.dir === 'in' && String(last.at) > String(jd.base)) return { status: 'skip', why: 'клиент ответил' };
  const step = Number(jd.step) || 0;
  if (step >= STEPS.length) { // сутки без ответа — менеджеру
    const now = new Date().toISOString(), dd = (await getDoc('deals', jd.deal)) || d;
    await putDoc('tasks', 'ait' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), { text: 'Позвонить: клиент не отвечает сутки (вёл ИИ)', type: 'Позвонить', due: now, owner: dd.owner || '', deal: jd.deal, done: false, createdAt: now, by: '', auto: 'ai' });
    dd.ai = Object.assign({}, dd.ai, { off: true, offAt: now, offWhy: 'клиент не отвечает сутки' }); delete dd.aiDraft;
    dd.notes = (dd.notes || []).concat([{ sys: true, by: '', at: now, text: '🤖 ИИ передал сделку менеджеру: клиент не отвечает сутки. Задача «Позвонить»' }]);
    await putDoc('deals', jd.deal, dd);
    return { status: 'done' };
  }
  await draft(jd.deal, 'nudge', step);
  const next = step + 1, base = Date.parse(jd.base);
  const runAt = next >= STEPS.length ? base + 24 * 3600000 : dayTime(Date.now() + STEPS[next] * 60000);
  await putDoc('autojob', 'aj_ain_' + jd.deal, Object.assign({}, jd, { step: next, status: 'wait', runAt: isoZ(runAt) }));
  await autoFinish(jd.deal, true, send); // после переноса: цепочку напоминаний не начинаем заново
  return { status: 'keep' };
}

// Сообщение ответственному в чате сделки («💬 Сотруднику», от Алии) + push на его устройство
async function tellOwner(dealId, d, text, at) {
  const to = d.owner; if (!to || !text) return;
  const rid = Date.now().toString(36) + Math.random().toString(36).slice(2, 7), t = String(text).slice(0, 4000);
  await putDoc('chat', 'im_' + rid, { deal: dealId, contact: d.contact || '', owner: to, type: 'imsg', dir: 'int', by: '', ai: true, to: [to], text: t, at, source: 'crm' });
  await putDoc('imsg', rid + '-' + to, { by: '', ai: true, to, deal: dealId, title: String(d.title || '').slice(0, 200), text: t, at });
  await sendPush([to], { kind: 'staff', title: '🤖 Алия · ' + String(d.title || 'Сделка').slice(0, 60), body: t.slice(0, 180), url: '/#deals?o=deal:' + dealId, tag: 'imsg-' + dealId }).catch(() => 0);
}

// Менеджер одобрил черновик (отправил текст или нажал «Применить»): задача, примечание, передача менеджеру. Меняет d.
async function applyDraft(dealId, d, by, edited) {
  const dr = d.aiDraft; if (!dr) return null;
  const now = new Date().toISOString(), notes = [];
  if (dr.note) notes.push({ by: '', amoBy: '🤖 ИИ', at: now, text: dr.note });
  // такая задача уже открыта (тот же тип) — вторую не ставим
  const dup = dr.task && dr.ttype && (await openTasks(dealId)).some(t => t.type === dr.ttype);
  if (dup) notes.push({ sys: true, by: '', at: now, text: '🤖 Задача «' + dr.ttype + '» уже открыта — вторую ИИ не ставил' });
  if (dr.task && !dup) {
    await putDoc('tasks', 'ait' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), { text: dr.task, type: dr.ttype || 'Связаться', due: now, owner: d.owner || by || '', deal: dealId, done: false, createdAt: now, by: by || '', auto: 'ai' });
    notes.push({ sys: true, by: '', at: now, text: '🤖 Задача от ИИ: ' + (dr.ttype ? '«' + dr.ttype + '» ' : '') + dr.task.slice(0, 200) });
    await tellOwner(dealId, d, (dr.ttype ? '«' + dr.ttype + '» ' : '') + dr.task + (dr.note ? '\n\n' + dr.note : ''), now).catch(() => {});
  }
  if (dr.handoff) { d.ai = Object.assign({}, d.ai, { off: true, offAt: now, offWhy: dr.reason || 'ИИ передал менеджеру' }); notes.push({ sys: true, by: '', at: now, text: '🤖 ИИ передал сделку менеджеру' + (dr.reason ? ': ' + dr.reason : '') }); }
  if (edited) notes.push({ sys: true, by: by || '', at: now, text: '🤖 Черновик ИИ отправлен с правкой менеджера' });
  d.notes = (d.notes || []).concat(notes); delete d.aiDraft;
  return dr;
}

module.exports = { config, active, maybeStart, startForm, onIncoming, onOutgoing, draft, runJob, applyDraft };
