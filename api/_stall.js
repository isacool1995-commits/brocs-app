// Напоминание «Сделка не двигается»: раз в день (10:00 по Алматы) менеджеру отдела продаж — по его открытой сделке
// воронки «Brocs», где за последние 3 дня было общение с клиентом, этап не меняли 8 дней и больше, нет открытой задачи
// и клиент не отложил. Отсчёт дней — не раньше START: по старым сделкам первые напоминания придут только через 8 дней.
const START = '2026-12-23T19:00:00.000Z'; // 24.12.2026 00:00 по Алматы
const DAYS = 8, ACT_DAYS = 3, REPEAT_DAYS = 7, HOME = 'main', DAY = 864e5;
// Даты по Алматы (UTC+5) и нерабочие дни из «Настройки → Общие → Нерабочие дни»: они не считаются и в них не напоминаем
const kzDay = t => new Date(new Date(t).getTime() + 5 * 3600e3).toISOString().slice(0, 10);
const isOff = (day, hol) => hol.some(h => h && h.from && day >= h.from && day <= (h.to || h.from));
function workDays(fromIso, now, hol) { let n = 0; const end = kzDay(now); let t = new Date(kzDay(fromIso) + 'T00:00:00Z').getTime() + DAY;
  for (let i = 0; i < 400; i++, t += DAY) { const d = new Date(t).toISOString().slice(0, 10); if (d > end) break; if (!isOff(d, hol)) n++; } return n; }
const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

async function stallScan(sb, { now = Date.now() } = {}) {
  const get = async path => { const r = await sb(path); if (!r.ok) throw new Error('база ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 100)); return Array.isArray(r.body) ? r.body : []; };
  const enc = encodeURIComponent, iso = t => new Date(t).toISOString();
  const hr = await sb('/rest/v1/docs?col=eq.config&id=eq.holidays&select=data'); const hol = (hr.ok && hr.body && hr.body[0] && hr.body[0].data && hr.body[0].data.list) || [];
  if (isOff(kzDay(now), hol)) return [];
  // отдел продаж и этапы воронки
  const depts = await get('/rest/v1/docs?col=eq.depts&select=id,name:data->>name');
  const sd = (depts.find(d => /продаж/i.test(d.name || '')) || {}).id;
  const members = await get('/rest/v1/docs?col=eq.members&select=id,data');
  const sales = new Set(members.filter(m => m.data && !m.data.blocked && (!sd || m.data.dept === sd)).map(m => m.id));
  const pipe = (await get('/rest/v1/docs?col=eq.pipelines&id=eq.' + HOME + '&select=data'))[0];
  const stName = {}; ((pipe && pipe.data && pipe.data.stages) || []).forEach(s => { stName[s.id] = s.name; });
  // сделки, где за 3 дня было общение (сообщение в любую сторону или разговор)
  const act = {};
  for (let off = 0; off < 60000; off += 1000) {
    const b = await get('/rest/v1/docs?col=eq.chat&select=d:data->>deal,ty:data->>type,dir:data->>dir,at:data->>at,talk:data->call->>talk&data->>at=gte.' + enc(iso(now - ACT_DAYS * DAY)) + '&order=data->>at.asc&limit=1000&offset=' + off);
    b.forEach(c => { if (!c.d || (c.ty === 'call' && !(Number(c.talk) > 0) && c.dir !== 'out')) return; if (!act[c.d] || c.at > act[c.d]) act[c.d] = c.at; });
    if (b.length < 1000) break;
  }
  const ids = Object.keys(act), found = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const deals = await get('/rest/v1/docs?col=eq.deals&select=id,data&order=id&id=in.(' + part.map(enc).join(',') + ')');
    const open = deals.filter(x => { const d = x.data || {};
      if ((d.pipeline || 'main') !== HOME || ['won', 'lost', 'cold'].includes(d.stage) || !sales.has(d.owner)) return false;
      if (/^отложил/.test(norm(stName[d.stage])) ) { const u = d.postpone && d.postpone.until; if (!u || u > iso(now).slice(0, 10)) return false; }
      else if (d.postpone && d.postpone.until && d.postpone.until > iso(now).slice(0, 10)) return false;
      return true; });
    if (!open.length) continue;
    const tasks = await get('/rest/v1/docs?col=eq.tasks&select=d:data->>deal,done:data->>done&data->>deal=in.(' + open.map(x => enc(x.id)).join(',') + ')&order=data->>deal.asc');
    const busy = new Set(tasks.filter(t => t.done !== 'true').map(t => t.d));
    for (const x of open) {
      if (busy.has(x.id)) continue;
      const d = x.data, notes = Array.isArray(d.notes) ? d.notes : [];
      let last = d.createdAt || '';
      notes.forEach(n => { if (n && n.sys && n.at && /^(Этап: |Воронка: |Сделка создана на этапе)/.test(String(n.text)) && n.at > last) last = n.at; });
      const from = last > START ? last : START, days = workDays(from, now, hol);
      if (days < DAYS) continue;
      // уже напоминали по этой остановке — повторяем не чаще раза в неделю
      const prev = notes.filter(n => n && n.kind === 'stall' && n.at > from).pop();
      if (prev && now - new Date(prev.at).getTime() < REPEAT_DAYS * DAY) continue;
      found.push({ id: x.id, title: d.title || 'Сделка', owner: d.owner, stage: stName[d.stage] || d.stage, since: from, days, act: act[x.id] });
    }
  }
  return found;
}

// Отправить напоминания: push менеджеру и запись в историю сделки (её видит колокольчик)
async function stallRun(sb, sendPush, putDocs, { now = Date.now(), dry = false } = {}) {
  const list = await stallScan(sb, { now });
  if (dry) return { dry: true, n: list.length, list };
  let sent = 0;
  for (const s of list) {
    const r = await sb('/rest/v1/docs?col=eq.deals&id=eq.' + encodeURIComponent(s.id) + '&select=data'); const d = r.ok && r.body && r.body[0] && r.body[0].data; if (!d) continue;
    const text = 'Сделка не двигается ' + s.days + ' дн.: с клиентом идёт общение, а этап «' + s.stage + '» не меняли. Переведите на нужный этап или поставьте задачу';
    d.notes = (Array.isArray(d.notes) ? d.notes : []).concat([{ sys: true, by: '', at: new Date(now).toISOString(), kind: 'stall', to: s.owner, text }]);
    await putDocs('deals', s.id, d);
    sent += await sendPush([s.owner], { kind: 'deal', title: '⏳ Сделка не двигается: ' + s.title, body: 'С клиентом идёт общение, а сделка ' + s.days + ' дн. на этапе «' + s.stage + '». Переведите на нужный этап или поставьте задачу.', url: '/#deals?o=deal:' + s.id, tag: 'stall-' + s.id }).catch(() => 0);
  }
  return { n: list.length, delivered: sent };
}

module.exports = { stallScan, stallRun, workDays, START, DAYS };
