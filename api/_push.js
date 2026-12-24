// Push-уведомления на телефоны и компьютеры (Web Push). Ключи VAPID выводятся из секретного ключа Supabase,
// поэтому их не нужно ни хранить, ни вписывать в настройки. Подписки устройств — записи col = 'push' (видны только администратору).
const crypto = require('crypto');
const webpush = require('web-push');
const { SRV, sb } = require('./_sb');

let keys = null;
function vapid() {
  if (keys) return keys;
  for (let n = 0; ; n++) {
    const priv = crypto.createHmac('sha256', SRV).update('broks-vapid-' + n).digest();
    try {
      const e = crypto.createECDH('prime256v1'); e.setPrivateKey(priv);
      keys = { publicKey: e.getPublicKey().toString('base64url'), privateKey: priv.toString('base64url') };
      return keys;
    } catch (err) { /* ключ вне допустимого диапазона — берём следующий */ }
  }
}
const subId = endpoint => 'p_' + crypto.createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 40);

// Отправить уведомление сотрудникам (id сотрудников = id входа). Мёртвые подписки удаляем.
// payload.kind — вид (msg, call, mail, task, deal, staff): кто в «Уведомлениях» выбрал другие виды, тому push не шлём
async function sendPush(uids, payload) {
  uids = [...new Set((uids || []).filter(Boolean))];
  if (!uids.length || !SRV) return 0;
  if (payload && payload.kind) {
    const pr = await sb('/rest/v1/docs?col=eq.pushpref&select=id,data&id=in.(' + uids.map(encodeURIComponent).join(',') + ')');
    const pref = {}; (Array.isArray(pr.body) ? pr.body : []).forEach(x => { pref[x.id] = (x.data && x.data.kinds) || []; });
    uids = uids.filter(u => !(pref[u] || []).length || pref[u].includes(payload.kind));
    if (!uids.length) return 0;
  }
  const r = await sb('/rest/v1/docs?col=eq.push&select=id,data&data->>uid=in.(' + uids.map(encodeURIComponent).join(',') + ')');
  const subs = Array.isArray(r.body) ? r.body : [];
  if (!subs.length) return 0;
  const k = vapid(), msg = JSON.stringify(payload);
  const res = await Promise.allSettled(subs.map(s => webpush.sendNotification(s.data.sub, msg, {
    vapidDetails: { subject: 'https://brocs-app.vercel.app', publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 3600, urgency: 'high', timeout: 8000
  }).catch(async e => {
    if (e && (e.statusCode === 404 || e.statusCode === 410)) await sb('/rest/v1/docs?col=eq.push&id=eq.' + encodeURIComponent(s.id), { method: 'DELETE' });
    throw e;
  })));
  return res.filter(x => x.status === 'fulfilled').length;
}

// О событии по сделке сообщаем ответственному и участникам сделки; ни того, ни других — без уведомления.
async function notifyDeal(dealId, deal, payload) {
  try {
    // Участник, который просто передал свою сделку другому (CRM оставила его участником, чтобы сделка не пропала из списка),
    // уведомлений о сообщениях клиента не получает — только новый ответственный. Добавили участником вручную — получает.
    const quiet = new Set();
    if (deal && Array.isArray(deal.parts) && deal.parts.length && Array.isArray(deal.notes)) {
      const ms = await sb('/rest/v1/docs?col=eq.members&select=id,data->>name');
      const byName = {}; (Array.isArray(ms.body) ? ms.body : []).forEach(m => { if (m.name) byName[m.name] = m.id; });
      for (const n of deal.notes.slice().sort((a, b) => String(a.at || '') < String(b.at || '') ? -1 : 1)) {
        const t = String((n && n.text) || '');
        if (/^Прежний ответственный остался участником/.test(t) && n.by) quiet.add(n.by);
        const m = t.match(/^Добавлен участник: (.+?)(?: \(поставлена задача\))?$/); if (m && byName[m[1]]) quiet.delete(byName[m[1]]);
      }
    }
    const to = [...new Set([deal && deal.owner].concat(deal && Array.isArray(deal.parts) ? deal.parts.filter(p => !quiet.has(p)) : []).filter(Boolean))];
    // Клиент написал или пропущенно позвонил в успешно реализованную сделку — сообщаем ещё и всему отделу ответственного:
    // ответственный за старую сделку может быть не на месте или без включённых уведомлений.
    if (deal && deal.stage === 'won' && deal.owner && payload && (payload.kind === 'msg' || payload.kind === 'call')) {
      const ow = await sb('/rest/v1/docs?col=eq.members&select=data->>dept&id=eq.' + encodeURIComponent(deal.owner));
      const dept = Array.isArray(ow.body) && ow.body[0] && ow.body[0].dept;
      if (dept) {
        const ms = await sb('/rest/v1/docs?col=eq.members&select=id,data->>blocked&data->>dept=eq.' + encodeURIComponent(dept));
        (Array.isArray(ms.body) ? ms.body : []).forEach(m => { if (m.blocked !== 'true' && !to.includes(m.id)) to.push(m.id); });
      }
    }
    if (!to.length) return 0;
    return await sendPush(to,Object.assign({ url: '/#deals?o=deal:' + dealId, tag: 'deal-' + dealId }, payload));
  } catch (e) { return 0; }
}

module.exports = { vapid, subId, sendPush, notifyDeal };
