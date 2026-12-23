// Push-уведомления: ключ для браузера, подписка устройства, проверка и напоминания по расписанию (tick).
const crypto = require('crypto');
const { SRV, URL_, ANON, sb, caller, getDoc, putDoc, isAdmin, body, configured } = require('./_sb');
const { vapid, subId, sendPush } = require('./_push');

// Подпись вызова по расписанию (pg_cron в Supabase): знает только сервер
const tickToken = () => crypto.createHmac('sha256', SRV).update('broks-push-tick').digest('hex').slice(0, 40);

// Раз в 5 минут: задачи со сроком через 15 минут и наступившим сроком, новые задачи от коллег, переданные сделки.
async function tick() {
  const now = Date.now(), iso = t => new Date(t).toISOString();
  const log = (await getDoc('pushlog', 'sent')) || {}, sent = log.t || {}, out = [];
  const mark = k => { sent[k] = now; };
  const q = async path => { const r = await sb(path); return Array.isArray(r.body) ? r.body : []; };
  const enc = encodeURIComponent;
  // Срок задачи: за 15 минут и в момент срока
  const due = await q('/rest/v1/docs?col=eq.tasks&select=id,data&data->>due=gte.' + enc(iso(now - 6 * 60000)) + '&data->>due=lte.' + enc(iso(now + 16 * 60000)) + '&limit=500');
  for (const t of due) {
    const d = t.data; if (!d || d.done || !d.owner) continue;
    const ms = new Date(d.due).getTime() - now, k = (ms > 60000 ? 'soon:' : 'due:') + t.id + ':' + d.due;
    if (sent[k]) continue; mark(k);
    const mins = Math.max(1, Math.round(ms / 60000));
    out.push([[d.owner], { title: ms > 60000 ? '⏰ Через ' + mins + ' мин: ' + (d.type || 'задача') : '⏰ Срок задачи: ' + (d.type || 'задача'), kind: 'task', body: d.text || 'Задача',
      url: d.deal ? '/#deals?o=deal:' + d.deal : '/#tasks', tag: 'task-' + t.id }]);
  }
  // Новые задачи от коллег и переданные сделки — по записям, изменённым за 10 минут
  const since = enc(iso(now - 10 * 60000));
  const tasks = await q('/rest/v1/docs?col=eq.tasks&select=id,data&updated_at=gte.' + since + '&limit=300');
  for (const t of tasks) {
    const d = t.data; if (!d || d.done || !d.owner || !d.by || d.by === d.owner || d.auto) continue;
    if (now - new Date(d.createdAt || 0).getTime() > 15 * 60000) continue;
    const k = 'new:' + t.id; if (sent[k]) continue; mark(k);
    const m = await getDoc('members', d.by);
    out.push([[d.owner], { kind: 'task', title: '📋 Новая задача от ' + ((m && m.name) || 'коллеги'), body: (d.type ? d.type + ': ' : '') + (d.text || ''),
      url: d.deal ? '/#deals?o=deal:' + d.deal : '/#tasks', tag: 'task-' + t.id }]);
  }
  const deals = await q('/rest/v1/docs?col=eq.deals&select=id,data->>title,data->>owner,data->notes&updated_at=gte.' + since + '&limit=300');
  for (const x of deals) {
    const n = (Array.isArray(x.notes) ? x.notes : []).filter(n => n && n.kind === 'owner' && n.to && n.to === x.owner && n.by !== n.to && now - new Date(n.at || 0).getTime() < 15 * 60000).pop();
    if (!n) continue; const k = 'own:' + x.id + ':' + n.at; if (sent[k]) continue; mark(k);
    out.push([[x.owner], { kind: 'deal', title: '👤 Вам передали сделку', body: x.title || 'Сделка', url: '/#deals?o=deal:' + x.id, tag: 'deal-' + x.id }]);
  }
  let ok = 0;
  for (const [to, p] of out) ok += await sendPush(to, p).catch(() => 0);
  // «Сделка не двигается» — раз в день, после 10:00 по Алматы
  let stall = null; const kz = new Date(now + 5 * 3600e3), day = kz.toISOString().slice(0, 10);
  if (kz.getUTCHours() >= 10) { const st = (await getDoc('config', 'stall_run')) || {};
    if (st.day !== day) { await putDoc('config', 'stall_run', { day, at: iso(now) });
      try { stall = await require('./_stall').stallRun(sb, sendPush, putDoc, { now }); await putDoc('config', 'stall_run', { day, at: iso(now), result: stall }); }
      catch (e) { stall = { error: e.message }; await putDoc('config', 'stall_run', { day, at: iso(now), error: e.message }); } } }
  Object.keys(sent).forEach(k => { if (now - sent[k] > 2 * 864e5) delete sent[k]; });
  if (out.length) await putDoc('pushlog', 'sent', { t: sent, at: iso(now) });
  return { events: out.length, delivered: ok, stall };
}

module.exports = async (req, res) => {
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен.' });
  const a = (req.query && req.query.a) || '';
  try {
    if (a === 'key') return res.json({ key: vapid().publicKey });
    if (a === 'tick') {
      const k = String(req.query.k || ''), want = tickToken();
      if (k.length !== want.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want))) return res.status(403).json({ error: 'Нет доступа.' });
      return res.json(Object.assign({ ok: true }, await tick()));
    }
    const user = await caller(req);
    // Кому завтра придёт «Сделка не двигается» — проверка для руководителя, ничего не отправляет
    if (a === 'stall-check') { const me = user && await getDoc('members', user.id); if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const t = req.query.at ? Date.parse(req.query.at) : Date.now(); return res.json(await require('./_stall').stallRun(sb, sendPush, putDoc, { now: t, dry: true })); }
    if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
    const me = await getDoc('members', user.id);
    if (!me || me.blocked) return res.status(403).json({ error: 'Нет доступа.' });
    const b = req.method === 'POST' ? body(req) : {};
    if (a === 'sub') {
      const sub = b.sub || {};
      if (!sub.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res.status(400).json({ error: 'Неверная подписка.' });
      await putDoc('push', subId(sub.endpoint), { uid: user.id, sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, ua: String(b.ua || '').slice(0, 200), at: new Date().toISOString() });
      return res.json({ ok: true });
    }
    if (a === 'imsg') {
      // Сообщение коллеге по сделке: примечание «💬» в ленте сделки, запись col='imsg' для адресата (видят только он и автор) и push
      const file = b.file && /^https:\/\/jlundeidupshqltjjrva\.supabase\.co\/storage\/v1\/object\/public\/outgoing\//.test(String(b.file.url || '')) ? b.file : null;
      const text = String(b.text || '').trim().slice(0, 4000), dealId = String(b.deal || ''), to = [...new Set((Array.isArray(b.to) ? b.to : [b.to]).map(String))].filter(x => x && x !== user.id).slice(0, 20);
      if ((!text && !file) || !dealId || !to.length) return res.status(400).json({ error: 'Выберите сотрудника и напишите сообщение.' });
      // Писать можно только по сделке, которую сотрудник видит (проверяем его же правами в базе)
      const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
      const vr = await fetch(URL_ + '/rest/v1/docs?col=eq.deals&id=eq.' + encodeURIComponent(dealId) + '&select=id', { headers: { apikey: ANON, Authorization: 'Bearer ' + tok } }).then(r => r.json()).catch(() => []);
      if (!Array.isArray(vr) || !vr.length) return res.status(403).json({ error: 'Нет доступа к этой сделке.' });
      const deal = await getDoc('deals', dealId); if (!deal) return res.status(404).json({ error: 'Сделка не найдена.' });
      const ok = []; for (const id of to) { const m = await getDoc('members', id); if (m && !m.blocked && !m.pending) ok.push(id); }
      if (!ok.length) return res.status(400).json({ error: 'Сотрудник не найден или отключён.' });
      const at = new Date().toISOString(), rid = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const chatDoc = { deal: dealId, contact: deal.contact || '', owner: deal.owner || '', type: 'imsg', dir: 'int', by: user.id, to: ok, text, at, source: 'crm' };
      if (file) Object.assign(chatDoc, { media_url: String(file.url), file_name: String(file.name || 'Файл').slice(0, 200), media_type: String(file.type || '').slice(0, 100) });
      const w = await putDoc('chat', 'im_' + rid, chatDoc);
      if (w && w.ok === false) return res.status(500).json({ error: 'Не удалось сохранить сообщение.' });
      // Пишет ответственный (или участник) — адресат становится участником сделки
      let parts = null;
      if (deal.owner === user.id || (Array.isArray(deal.parts) && deal.parts.includes(user.id))) {
        const cur = await getDoc('deals', dealId) || deal, ps = Array.isArray(cur.parts) ? cur.parts.slice() : [], add = ok.filter(id => id !== cur.owner && !ps.includes(id));
        if (add.length) { parts = ps.concat(add);
          const added = []; for (const id of add) added.push({ sys: true, by: user.id, at, text: 'Добавлен участник: ' + (((await getDoc('members', id)) || {}).name || 'сотрудник') });
          const notes = (cur.notes || []).concat(added);
          await putDoc('deals', dealId, Object.assign({}, cur, { parts, notes })); }
      }
      for (const id of ok) await putDoc('imsg', rid + '-' + id, { by: user.id, to: id, deal: dealId, title: String(deal.title || '').slice(0, 200), text, at });
      const sentN = await sendPush(ok, { kind: 'staff', title: '💬 ' + (me.name || 'Коллега') + ' · ' + String(deal.title || 'Сделка').slice(0, 60), body: (text || '📎 ' + ((file && file.name) || 'Файл')).slice(0, 180), url: '/#deals?o=deal:' + dealId, tag: 'imsg-' + dealId }).catch(() => 0);
      return res.json({ ok: true, to: ok, push: sentN, parts, chat: { id: 'im_' + rid, data: chatDoc } });
    }
    if (a === 'taskdone') {
      // Задачу выполнил не её автор — автору уведомление в колокольчик (col='imsg', kind taskdone) и push
      const tid = String(b.task || ''), t = tid ? await getDoc('tasks', tid) : null;
      if (!t || !t.done || !t.by || t.by === user.id || (t.doneBy !== user.id && t.owner !== user.id)) return res.json({ ok: true, skip: true });
      const au = await getDoc('members', t.by); if (!au || au.blocked || au.pending) return res.json({ ok: true, skip: true });
      const deal = t.deal ? await getDoc('deals', t.deal) : null, at = new Date().toISOString(), text = String(t.text || 'Задача').slice(0, 1000);
      await putDoc('imsg', 'td-' + tid, { by: user.id, to: t.by, deal: deal ? t.deal : '', task: tid, kind: 'taskdone', title: String((deal && deal.title) || '').slice(0, 200), text, at });
      const sentN = await sendPush([t.by], { kind: 'task', title: '✅ ' + (me.name || 'Сотрудник') + ' выполнил(а) задачу', body: text.slice(0, 180), url: deal ? '/#deals?o=deal:' + t.deal : '/#tasks', tag: 'td-' + tid }).catch(() => 0);
      return res.json({ ok: true, push: sentN });
    }
    if (a === 'prefs') {
      // Какие виды уведомлений сотрудник выбрал в колокольчике (пусто — все)
      const ok = ['msg', 'call', 'mail', 'task', 'deal', 'staff'], kinds = (Array.isArray(b.kinds) ? b.kinds : []).map(String).filter(k => ok.includes(k));
      await putDoc('pushpref', user.id, { kinds: kinds.length >= ok.length ? [] : kinds, at: new Date().toISOString() });
      return res.json({ ok: true });
    }
    if (a === 'unsub') {
      if (b.endpoint) await sb('/rest/v1/docs?col=eq.push&id=eq.' + subId(b.endpoint) + '&data->>uid=eq.' + encodeURIComponent(user.id), { method: 'DELETE' });
      return res.json({ ok: true });
    }
    if (a === 'test') {
      const n = await sendPush([user.id], { title: 'Брокс', body: 'Уведомления работают ✅', url: '/#home', tag: 'test' });
      return res.json({ ok: true, delivered: n });
    }
    if (a === 'cronsetup') {
      // Расписание напоминаний в Supabase (pg_cron) — только администратору; адрес с подписью не уходит в браузер
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      const r = await sb('/rest/v1/rpc/push_cron_setup', { method: 'POST', body: JSON.stringify({ p_url: 'https://' + req.headers.host + '/api/push?a=tick&k=' + tickToken() }) });
      return res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true } : { error: 'Supabase не принял расписание: ' + JSON.stringify(r.body).slice(0, 200) });
    }
    if (a === 'tickurl') {
      // Адрес для расписания в Supabase — только администратору
      if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
      return res.json({ url: 'https://' + req.headers.host + '/api/push?a=tick&k=' + tickToken() });
    }
    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Ошибка сервера.' });
  }
};
