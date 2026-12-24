// Передача ответственного сделки в Wazzup из других функций (заявки с сайта и форм, звонки): Wazzup шлёт уведомления
// о сообщениях клиента тому, кто записан у него ответственным за контакт. Те же правила, что в wz.js (wzContactRow / wzDealRow).
const { getDoc, sb } = require('./_sb');
const { newDealOwner } = require('./_chat');

const API = 'https://api.wazzup24.com/v3/';
const KEY = process.env.WAZZUP_API_KEY || '';

async function wz(method, path, data) {
  const r = await fetch(API + path, { method, headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
  return { ok: r.ok, status: r.status };
}

async function wzOwnerSync(dealId, d) {
  if (!KEY || !d || !d.owner) return;
  try {
    const r = await sb('/rest/v1/docs?col=eq.members&select=id,data->>blocked,data->>pending');
    const ms = new Set((Array.isArray(r.body) ? r.body : []).filter(x => x.blocked !== 'true' && x.pending !== 'true').map(x => x.id));
    const who = ms.has(d.owner) ? d.owner : await newDealOwner();
    if (!who || !ms.has(who)) return;
    const contacts = [], deals = [];
    for (const cid of [d.contact].concat(d.contacts || []).filter(Boolean)) {
      const c = await getDoc('contacts', cid); if (!c || c.group) continue;
      const chatId = String(c.chat_whatsapp || c.phoneNorm || '').replace(/\D/g, '');
      if (chatId.length < 10) continue;
      contacts.push({ id: String(cid).slice(0, 64), responsibleUserId: 'broks-' + who, name: String(c.name || ('+' + chatId)).slice(0, 200),
        contactData: [{ chatType: 'whatsapp', chatId }], uri: 'https://brocs-app.vercel.app/#deals?o=deal:' + encodeURIComponent(dealId) });
      if (cid === d.contact) deals.push({ id: String(dealId).slice(0, 100), responsibleUserId: 'broks-' + who, name: String(d.title || 'Сделка').slice(0, 200),
        uri: 'https://brocs-app.vercel.app/#deals?o=deal:' + encodeURIComponent(dealId), contacts: [String(cid).slice(0, 64)], closed: ['won', 'lost', 'cold'].includes(d.stage) });
    }
    if (contacts.length) await wz('POST', 'contacts', contacts);
    if (deals.length) await wz('POST', 'deals', deals);
  } catch (e) {}
}

module.exports = { wzOwnerSync };
