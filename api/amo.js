// Перенос данных из amoCRM (REST API v4) в «Брокс». Только чтение amoCRM; запускает администратор.
// scan — разведка: воронки, пользователи, поля и количество записей, ничего не переносит.
const { caller, getDoc, putDoc, isAdmin, configured } = require('./_sb');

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
