// Перенос данных из amoCRM (REST API v4) в «Брокс». Только чтение amoCRM; запускает администратор.
// scan — разведка: воронки, пользователи, поля и количество записей, ничего не переносит.
const { caller, getDoc, putDoc, isAdmin, configured, sb } = require('./_sb');
const FOREVER = '876000h';

const TOKEN = process.env.AMO_TOKEN || '';
const DOMAIN = (process.env.AMO_DOMAIN || 'idpos.amocrm.ru').replace(/^https?:\/\//, '').replace(/\/.*$/, '');

async function amo(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch('https://' + DOMAIN + '/api/v4/' + path, { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1200)); continue; } // amoCRM: не больше 7 запросов в секунду
    if (r.status === 204) return null;
    const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { j = text; }
    if (r.status === 401) throw new Error('amoCRM не принял токен. Проверьте AMO_TOKEN в Vercel.');
    if (!r.ok) throw new Error('amoCRM ответил ' + r.status + (j && j.title ? ': ' + j.title : ''));
    return j;
  }
  throw new Error('amoCRM просит подождать: слишком много запросов.');
}

// Количество записей: amoCRM не отдаёт итог, поэтому ищем последнюю непустую страницу по 250 записей.
async function count(entity) {
  const has = async p => { const j = await amo(entity + '?limit=250&page=' + p); const list = j && j._embedded && Object.values(j._embedded)[0]; return Array.isArray(list) ? list.length : 0; };
  if (!(await has(1))) return 0;
  let lo = 1, hi = 2;
  while (await has(hi)) { lo = hi; hi *= 2; if (hi > 4096) break; }
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await has(mid)) lo = mid; else hi = mid; }
  return (lo - 1) * 250 + await has(lo);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const user = await caller(req);
  if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
  const me = await getDoc('members', user.id);
  if (!isAdmin(me)) return res.status(403).json({ error: 'Только для администратора.' });
  if (!TOKEN) return res.status(400).json({ error: 'Нет доступа к amoCRM: добавьте AMO_TOKEN в настройках Vercel.' });
  const a = String((req.query && req.query.a) || '');
  try {
    if (a === 'scan') {
      const acc = await amo('account');
      const pipes = await amo('leads/pipelines');
      const users = await amo('users?limit=250');
      const fields = {};
      for (const e of ['leads', 'contacts', 'companies']) {
        const f = await amo(e + '/custom_fields?limit=250');
        fields[e] = ((f && f._embedded && f._embedded.custom_fields) || []).map(x => ({ id: x.id, name: x.name, type: x.type, code: x.code || '', enums: (x.enums || []).map(v => v.value).slice(0, 30) }));
      }
      const scan = {
        at: new Date().toISOString(), domain: DOMAIN, account: acc && acc.name,
        pipelines: ((pipes && pipes._embedded && pipes._embedded.pipelines) || []).map(p => ({ id: p.id, name: p.name, main: !!p.is_main,
          statuses: ((p._embedded && p._embedded.statuses) || []).map(s => ({ id: s.id, name: s.name, color: s.color, type: s.type })) })),
        users: ((users && users._embedded && users._embedded.users) || []).map(u => ({ id: u.id, name: u.name, email: u.email, active: !(u.rights && u.rights.is_active === false) })),
        fields, counts: ((await getDoc('config', 'amo_scan')) || {}).counts || {}
      };
      await putDoc('config', 'amo_scan', scan);
      return res.json(Object.assign({ ok: true }, scan));
    }
    if (a === 'users') {
      // Сотрудники amoCRM с группами и предложение, с кем из «Брокс» их связать (по прежней связи или почте).
      const u = await amo('users?limit=250&with=group');
      const acc = await amo('account?with=users_groups');
      const groups = {}; ((acc && acc._embedded && acc._embedded.users_groups) || []).forEach(g => { groups[g.id] = g.name; });
      const list = ((u && u._embedded && u._embedded.users) || []).map(x => ({ id: String(x.id), name: x.name, email: String(x.email || '').toLowerCase(),
        active: !(x.rights && x.rights.is_active === false), admin: !!(x.rights && x.rights.is_admin), group: groups[x.rights && x.rights.group_id] || '' }));
      const mr = await sb('/rest/v1/docs?col=eq.members&select=id,data');
      const members = (Array.isArray(mr.body) ? mr.body : []).map(r => ({ id: r.id, name: r.data.name, email: String(r.data.email || '').toLowerCase(), amoId: r.data.amoId ? String(r.data.amoId) : '' }));
      const suggest = {};
      list.forEach(x => { const m = members.find(m => m.amoId === x.id) || members.find(m => m.email && m.email === x.email); if (m) suggest[x.id] = m.id; });
      return res.json({ ok: true, users: list, members, suggest });
    }

    if (a === 'make-users') {
      // Создаёт сотрудников «Брокс» как в amoCRM: то же имя, почта и отдел; без пароля — пароль задаёт администратор.
      // Отключённые в amoCRM получают закрытый доступ. Существующих сотрудников только связывает с amoCRM.
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const link = b.link || {}, ids = Object.keys(link).slice(0, 60);
      const u = await amo('users?limit=250&with=group');
      const acc = await amo('account?with=users_groups');
      const groups = {}; ((acc && acc._embedded && acc._embedded.users_groups) || []).forEach(g => { groups[g.id] = g.name; });
      const byId = {}; ((u && u._embedded && u._embedded.users) || []).forEach(x => { byId[String(x.id)] = x; });
      const dr = await sb('/rest/v1/docs?col=eq.depts&select=id,data');
      const depts = Array.isArray(dr.body) ? dr.body : [];
      const deptFor = async name => {
        if (!name) return '';
        const d = depts.find(x => String(x.data.name || '').toLowerCase() === name.toLowerCase());
        if (d) return d.id;
        const id = 'd_amo_' + depts.length; const data = { name: name.slice(0, 50), order: depts.length };
        await putDoc('depts', id, data); depts.push({ id, data }); return id;
      };
      const prevSt = (await getDoc('config', 'amo_users')) || {};
      const map = prevSt.map || {}, skip = new Set(prevSt.skip || []);
      const out = [];
      for (const amoId of ids) {
        if (skip.has(amoId) && String(link[amoId] || '') === 'new') { out.push({ amoId, skipped: true }); continue; }
        const x = byId[amoId]; if (!x) { out.push({ amoId, error: 'нет в amoCRM' }); continue; }
        const active = !(x.rights && x.rights.is_active === false);
        const dept = await deptFor(groups[x.rights && x.rights.group_id] || '');
        const target = String(link[amoId] || '');
        if (target && target !== 'new') {
          const m = await getDoc('members', target);
          if (!m) { out.push({ amoId, error: 'сотрудник «Брокс» не найден' }); continue; }
          await putDoc('members', target, Object.assign({}, m, { amoId, dept: m.dept || dept }));
          map[amoId] = target; out.push({ amoId, id: target, linked: true }); continue;
        }
        if (map[amoId] && await getDoc('members', map[amoId])) { out.push({ amoId, id: map[amoId], exists: true }); continue; }
        const email = String(x.email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { out.push({ amoId, error: 'нет почты в amoCRM' }); continue; }
        const r = await sb('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email, email_confirm: true, user_metadata: { name: x.name } }) });
        let id = r.ok && r.body && r.body.id;
        if (!id && /already|exists/i.test(JSON.stringify(r.body || ''))) {
          // Аккаунт с этой почтой уже есть (например, прошлый запуск оборвался до карточки): берём его, если карточки сотрудника нет.
          const all = await sb('/auth/v1/admin/users?page=1&per_page=1000');
          const found = ((all.body && all.body.users) || []).find(x => String(x.email || '').toLowerCase() === email);
          if (found && !(await getDoc('members', found.id))) id = found.id;
          else { out.push({ amoId, error: 'почта уже занята другим сотрудником «Брокс»' }); continue; }
        }
        if (!id) { out.push({ amoId, error: 'Supabase не создал аккаунт' }); continue; }
        if (!active) await sb('/auth/v1/admin/users/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ ban_duration: FOREVER }) });
        await putDoc('members', id, { name: String(x.name || '').slice(0, 80), email, dept, access: 'r_manager', role: 'Менеджер', amoId, noPass: true, blocked: !active, createdAt: new Date().toISOString() });
        map[amoId] = id; out.push({ amoId, id, created: true });
      }
      await putDoc('config', 'amo_users', { map, skip: [...skip], at: new Date().toISOString() });
      return res.json({ ok: true, result: out });
    }

    if (a === 'drop-inactive') {
      // Убирает из «Брокс» сотрудников, отключённых в amoCRM: аккаунт и карточку. В amoCRM они остаются.
      // Их amo-id запоминаем как «не переносить», чтобы повторное создание их не вернуло.
      const st = (await getDoc('config', 'amo_users')) || {}; const map = st.map || {}, skip = new Set(st.skip || []);
      const mr = await sb('/rest/v1/docs?col=eq.members&select=id,data');
      const out = [];
      for (const r of (Array.isArray(mr.body) ? mr.body : [])) {
        const m = r.data || {};
        if (!m.amoId || !m.blocked || r.id === user.id) continue;
        await sb('/auth/v1/admin/users/' + encodeURIComponent(r.id), { method: 'DELETE' });
        await sb('/rest/v1/docs?col=eq.members&id=eq.' + encodeURIComponent(r.id), { method: 'DELETE' });
        delete map[m.amoId]; skip.add(String(m.amoId)); out.push(m.name);
      }
      await putDoc('config', 'amo_users', { map, skip: [...skip], at: new Date().toISOString() });
      return res.json({ ok: true, removed: out });
    }

    if (a === 'count') {
      // Подсчёт одного вида записей: укладывается в лимит времени функции, итог дописывается в разведку.
      const e = String(req.query.e || '');
      if (!['leads', 'contacts', 'companies', 'tasks', 'leads/notes', 'contacts/notes', 'companies/notes', 'events'].includes(e)) return res.status(400).json({ error: 'Неизвестный вид записей.' });
      const n = await count(e);
      const scan = (await getDoc('config', 'amo_scan')) || {};
      scan.counts = Object.assign({}, scan.counts, { [e]: n });
      await putDoc('config', 'amo_scan', scan);
      return res.json({ ok: true, e, n });
    }
    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    console.error('amo', a, e);
    return res.status(502).json({ error: e.message || 'amoCRM не отвечает.' });
  }
};
