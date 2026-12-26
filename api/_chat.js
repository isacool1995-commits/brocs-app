// Общее для мессенджеров (Profit Bot): телефоны, поиск контакта и сделки, запись сообщений.
const { sb, getDoc, putDoc } = require('./_sb');

const CHANNELS = { whatsapp: 'WhatsApp', telegram: 'Telegram', max: 'MAX' };
const digits = s => String(s || '').replace(/\D/g, '');
function normPhone(p) {
  let d = digits(p);
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return d.length >= 10 ? d : '';
}

async function findContact(channel, phone, chatId) {
  const ors = [];
  if (phone) ors.push('data->>phoneNorm.eq.' + phone, 'data->>phone.eq.' + phone, 'data->>phone.eq.%2B' + phone);
  if (chatId) ors.push('data->>chat_' + channel + '.eq.' + encodeURIComponent('"' + chatId + '"'));
  if (!ors.length) return null;
  // До 50 контактов с этим номером: при 10 нужный (с открытой сделкой) мог не попасть в выборку, и сообщение уходило в чужую закрытую сделку
  const r = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&limit=50&or=(' + ors.join(',') + ')');
  // Ошибка базы — не «контакта нет»: иначе создался бы дубль. Вебхук ответит ошибкой, и сервис пришлёт событие ещё раз.
  if (!r.ok || !Array.isArray(r.body)) throw new Error('Поиск контакта не удался: ' + r.status);
  // Второй, третий номер клиента (из amoCRM у контакта бывает несколько телефонов): справочник col='phone', id — номер
  if (phone) {
    const idx = await getDoc('phone', phone), more = (idx && Array.isArray(idx.contacts) ? idx.contacts : []).filter(id => id && !r.body.some(x => x.id === id));
    if (more.length) {
      const r2 = await sb('/rest/v1/docs?col=eq.contacts&select=id,data&id=in.(' + more.slice(0, 10).map(encodeURIComponent).join(',') + ')');
      if (r2.ok && Array.isArray(r2.body)) r.body = r.body.concat(r2.body);
    }
  }
  if (r.body.length < 2) return r.body[0] ? { id: r.body[0].id, data: r.body[0].data } : null;
  // Несколько контактов с одним номером (дубли из amoCRM, ручные «Другие контакты»): берём тот, у кого есть открытая сделка,
  // самая свежая; если открытых нет ни у кого — тот, у кого есть хоть какая-то сделка (закрытая), самая свежая.
  // Контакт без сделок берём последним: иначе клиенту с закрытой сделкой заводилась новая — дубль.
  // Среди равных — тот, чей номер совпадает с телефоном (чат WhatsApp мог попасть в контакт с другим номером), потом самый старый.
  const rank = async c => {
    const open = await openDealFor(c.id); if (open) return '3' + String(open.data.updatedAt || '');
    const any = await lastDealFor(c.id); if (any) return '2' + String(any.data.updatedAt || '');
    return '1';
  };
  const own = c => phone && normPhone(c.data.phoneNorm || c.data.phone) === phone ? 1 : 0;
  let best = null, bestKey = null;
  for (const c of r.body) {
    const k = [await rank(c), own(c)];
    const better = !best || k[0] > bestKey[0] || (k[0] === bestKey[0] && (k[1] > bestKey[1] || (k[1] === bestKey[1] && String(c.data.createdAt || '') < String(best.data.createdAt || ''))));
    if (better) { best = c; bestKey = k; }
  }
  return { id: best.id, data: best.data };
}

async function openDealFor(contactId) {
  const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->>contact=eq.' + encodeURIComponent(contactId));
  if (!r.ok) throw new Error('Поиск сделки не удался: ' + r.status);
  let all = Array.isArray(r.body) ? r.body : [];
  // Контакт может быть дополнительным в сделке (несколько контактов, как в amoCRM)
  if (!all.some(x => x.data && x.data.stage !== 'won' && x.data.stage !== 'lost')) {
    const r2 = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->contacts=cs.' + encodeURIComponent(JSON.stringify([contactId])));
    if (r2.ok && Array.isArray(r2.body)) all = all.concat(r2.body);
  }
  const rows = all.filter(x => x.data && x.data.stage !== 'won' && x.data.stage !== 'lost');
  rows.sort((a, b) => String(b.data.updatedAt || '').localeCompare(String(a.data.updatedAt || '')));
  return rows[0] ? { id: rows[0].id, data: rows[0].data } : null;
}

// Последняя сделка клиента в любом этапе (в том числе закрытая): туда ложатся исходящие, как в amoCRM
async function lastDealFor(contactId, except) {
  const r = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->>contact=eq.' + encodeURIComponent(contactId));
  if (!r.ok) throw new Error('Поиск сделки не удался: ' + r.status);
  let all = Array.isArray(r.body) ? r.body : [];
  // Контакт может быть дополнительным (например, WhatsApp-контакт без номера, объединённый с настоящей сделкой клиента)
  if (!all.length) { const r2 = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->contacts=cs.' + encodeURIComponent(JSON.stringify([contactId]))); if (r2.ok && Array.isArray(r2.body)) all = r2.body; }
  const rows = all.filter(x => x.data && x.id !== except);
  rows.sort((a, b) => String(b.data.updatedAt || '').localeCompare(String(a.data.updatedAt || '')));
  return rows[0] ? { id: rows[0].id, data: rows[0].data } : null;
}

// Сделки по номеру телефона среди ВСЕХ контактов с этим номером (дубли из amoCRM, ручные, «Телефонный звонок от …»):
// у найденного контакта сделки может не быть, а у его дубля — есть. Возвращает { open, contact }:
// open — самая свежая открытая сделка; contact — контакт с самой свежей сделкой (для закрытых и «последней»).
async function phoneDeals(phone, channel, chatId) {
  const ors = [];
  if (phone) ors.push('data->>phoneNorm.eq.' + phone, 'data->>phone.eq.' + phone, 'data->>phone.eq.%2B' + phone, 'data->>phone.eq.8' + phone.slice(1));
  if (chatId && channel) ors.push('data->>chat_' + channel + '.eq.' + encodeURIComponent('"' + chatId + '"'));
  if (!ors.length) return null;
  const r = await sb('/rest/v1/docs?col=eq.contacts&select=id&limit=300&or=(' + ors.join(',') + ')');
  let ids = Array.isArray(r.body) ? r.body.map(x => x.id) : [];
  if (phone) { const idx = await getDoc('phone', phone); if (idx && Array.isArray(idx.contacts)) ids = ids.concat(idx.contacts); }
  ids = [...new Set(ids.filter(Boolean))];
  if (!ids.length) return null;
  const rows = [];
  for (let i = 0; i < ids.length; i += 40) {
    const d = await sb('/rest/v1/docs?col=eq.deals&select=id,data&data->>contact=in.(' + ids.slice(i, i + 40).map(encodeURIComponent).join(',') + ')');
    if (Array.isArray(d.body)) rows.push(...d.body.filter(x => x.data));
  }
  rows.sort((a, b) => String(b.data.updatedAt || '').localeCompare(String(a.data.updatedAt || '')));
  const open = rows.find(x => x.data.stage !== 'won' && x.data.stage !== 'lost');
  return { open: open ? { id: open.id, data: open.data } : null, contact: rows[0] ? rows[0].data.contact : '' };
}
// Открытая сделка клиента: сначала у этого контакта, потом у любого контакта с тем же номером. Без сделок у контакта —
// other: контакт-дубль с самой свежей сделкой, чтобы сообщение легло в его закрытую сделку, а не в новую.
async function dealForClient(contactId, phone, channel, chatId) {
  const own = await openDealFor(contactId);
  if (own) return { deal: own, other: '' };
  const p = await phoneDeals(phone, channel, chatId).catch(() => null);
  if (p && p.open) return { deal: p.open, other: '' };
  const mine = await lastDealFor(contactId).catch(() => null);
  return { deal: null, other: !mine && p && p.contact && p.contact !== contactId ? p.contact : '' };
}

// Клиент написал или позвонил, а открытой сделки нет — новую не создаём, берём его последнюю сделку:
// успешно реализованная и нереализованная остаются где были (сообщение и уведомление — её ответственному),
// «Холодная» возвращается в первый этап своей воронки с прежним ответственным.
// how — как клиент вышел на связь (для записи в ленте), по умолчанию «написал в <канал>».
async function closedDealFor(contactId, chName, at, how) {
  const deal = await lastDealFor(contactId);
  if (deal && (deal.data.stage === 'won' || deal.data.stage === 'lost')) return deal;
  if (!deal || deal.data.stage !== 'cold') return null;
  const was = 'Холодная';
  const p = await getDoc('pipelines', deal.data.pipeline || 'main') || await getDoc('pipelines', 'main');
  // В «Brocs» при включённом распределении заявок — в этап заявок («Заявка»), иначе в первый этап воронки
  const ds = (deal.data.pipeline || 'main') === 'main' ? await require('./_dist').distStage() : '';
  const first = p && Array.isArray(p.stages) && (p.stages.find(s => ds && s.id === ds) || p.stages[0]);
  if (!first) return null;
  const data = Object.assign({}, deal.data, { stage: first.id });
  delete data.closedAt;
  // причину отказа стираем, чтобы при новом закрытии CRM спросила её заново (прежняя — в записи ниже)
  const rk = deal.data.stage === 'cold' ? 'f_cold' : 'f_lost', reason = (data.f || {})[rk];
  if (reason) { data.f = Object.assign({}, data.f); delete data.f[rk]; }
  data.notes = (data.notes || []).concat([{ sys: true, by: '', at, text: 'Клиент снова ' + (how || 'написал в ' + chName) + ' — сделка возвращена в работу' + (reason ? ' (причина была: ' + reason + ')' : '') + '. Этап: ' + was + ' → ' + (first.name || 'первый этап') }]);
  return { id: deal.id, data };
}

// Ответственный за новые сделки из мессенджеров («Настройки → Мессенджеры»)
async function newDealOwner() {
  const m = await getDoc('config', 'messaging');
  return (m && m.newOwner) || '';
}
async function firstStage() {
  const p = await getDoc('pipelines', 'main');
  return p && Array.isArray(p.stages) && p.stages[0] ? p.stages[0].id : 's_new';
}

// Новое входящее: общий счётчик сделки (unread) и свой у ответственного и каждого участника (un_<id>).
// Каждый сотрудник обнуляет только свой, открыв сделку; у остальных уведомление остаётся.
function bumpUnread(d) {
  d.unread = (Number(d.unread) || 0) + 1;
  [d.owner].concat(Array.isArray(d.parts) ? d.parts : []).filter(Boolean).forEach(u => { d['un_' + u] = (Number(d['un_' + u]) || 0) + 1; });
  return d;
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Номера Profit Bot, с которыми работает «Брокс». Берём из «Настройки → Мессенджеры», иначе из переменной Vercel.
// Остальные номера аккаунта (например, подключённые к amoCRM) пропускаем.
async function ourNumbers() {
  const cfg = await getDoc('config', 'messaging');
  const src = (cfg && cfg.numbers) || process.env.PROFITBOT_NUMBERS || process.env.PROFITBOT_FROM || '';
  return String(src).split(/[,;\s]+/).map(normPhone).filter(Boolean);
}
const isOur = (list, phone) => !list.length || list.includes(normPhone(phone));

module.exports = { bumpUnread, CHANNELS, ourNumbers, isOur, digits, normPhone, findContact, openDealFor, lastDealFor, closedDealFor, phoneDeals, dealForClient, firstStage, newDealOwner, newId, sb, getDoc, putDoc };
