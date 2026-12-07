// Push-уведомления на телефоны и компьютеры (Web Push). Ключи VAPID выводятся из секретного ключа Supabase,
// поэтому их не нужно ни хранить, ни вписывать в настройки. Подписки устройств — записи col = 'push' (видны только администратору).
const crypto = require('crypto');
const webpush = require('web-push');
const { SRV, sb, isAdmin } = require('./_sb');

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
async function sendPush(uids, payload) {
  uids = [...new Set((uids || []).filter(Boolean))];
  if (!uids.length || !SRV) return 0;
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

// Кому сообщать о событии по сделке: ответственному, а если его нет — администраторам.
let adminsCache = null;
async function admins() {
  if (adminsCache) return adminsCache;
  const r = await sb('/rest/v1/docs?col=eq.members&select=id,data');
  adminsCache = (Array.isArray(r.body) ? r.body : []).filter(x => isAdmin(x.data)).map(x => x.id);
  return adminsCache;
}
async function notifyDeal(dealId, deal, payload) {
  try {
    const to = deal && deal.owner ? [deal.owner] : await admins();
    return await sendPush(to, Object.assign({ url: '/#deals?o=deal:' + dealId, tag: 'deal-' + dealId }, payload));
  } catch (e) { return 0; }
}

module.exports = { vapid, subId, sendPush, notifyDeal };
