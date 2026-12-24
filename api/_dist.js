// Распределение новых заявок между менеджерами («Настройки → Мессенджеры → Распределение заявок»).
// config/leaddist: { on, stage, list: [{ id, kz, off, offDay, vFrom, vTo }] } — кто участвует, кто знает казахский,
// выходной (offDay — только в этот день; off — до снятия), отпуск vFrom..vTo (даты по Алматы, включительно).
// config/leaddist_state: { day, cnt: { id: n }, rr } — сколько заявок каждый получил сегодня (день по Алматы).
// Правило: казахская заявка — тому из знающих казахский, у кого сегодня меньше; русская (или язык неизвестен) — тому из всех,
// у кого меньше, при равенстве сначала тем, кто казахский не знает: казахоговорящие остаются под казахские заявки,
// а к концу дня у всех поровну.
const { sb, getDoc, putDoc } = require('./_sb');

const KZ_RE = /[әғқңөұүһі]|(^|[^а-яё])(сал[еа]м\S*|саламат\S*|салемет\S*|кайырлы|канша|керек|рахмет|ракмет|барма|бар ма|болама|бола ма|жок|калай|сиздер|сиз|иа)(?=[^а-яё]|$)/i;
const isKazakh = t => KZ_RE.test(String(t || ''));
const kzDay = (ms = Date.now()) => new Date(ms + 5 * 3600e3).toISOString().slice(0, 10);
const REASSIGN_MIN = 30;
// Почему менеджер сегодня без заявок: '' — работает
function away(x, day = kzDay()) {
  if (x.off === true || x.offDay === day) return 'выходной';
  if (x.vFrom && x.vTo && x.vFrom <= day && day <= x.vTo) return 'отпуск';
  return '';
}

async function settings() {
  const c = await getDoc('config', 'leaddist');
  return c && c.on && Array.isArray(c.list) && c.list.length ? c : null;
}
async function activeIds() {
  const r = await sb('/rest/v1/docs?col=eq.members&select=id,data->>blocked,data->>pending');
  return new Set((Array.isArray(r.body) ? r.body : []).filter(x => x.blocked !== 'true' && x.pending !== 'true').map(x => x.id));
}
async function state() {
  const s = (await getDoc('config', 'leaddist_state')) || {};
  return s.day === kzDay() ? s : { day: kzDay(), cnt: {}, rr: Number(s.rr) || 0 };
}

// Выбор ответственного. kz — заявка на казахском; except — кого пропустить (при передаче). null — распределение выключено.
async function pick(cfg, kz, except) {
  const act = await activeIds();
  const all = cfg.list.filter(x => x && x.id && away(x) === '' && act.has(x.id) && x.id !== except);
  if (!all.length) return null;
  const kzs = all.filter(x => x.kz);
  const pool = kz && kzs.length ? kzs : all;
  const st = await state(), n = id => Number(st.cnt[id]) || 0;
  const min = Math.min(...pool.map(x => n(x.id)));
  let c = pool.filter(x => n(x.id) === min);
  if (!kz) { const ru = c.filter(x => !x.kz); if (ru.length) c = ru; }
  const who = c[(Number(st.rr) || 0) % c.length].id;
  st.cnt[who] = n(who) + 1; st.rr = (Number(st.rr) || 0) + 1;
  await putDoc('config', 'leaddist_state', st);
  return { id: who, st };
}

// Новая заявка: { owner, stage, dist, note } или null, если распределение выключено (тогда работает прежний порядок).
async function distLead(text, pipeline) {
  if (pipeline && pipeline !== 'main') return null;
  const cfg = await settings(); if (!cfg) return null;
  const kz = isKazakh(text);
  const p = await pick(cfg, kz); if (!p) return null;
  const at = new Date().toISOString();
  return { owner: p.id, stage: cfg.stage || '', dist: { at, kz, day: p.st.day },
    note: { sys: true, kind: 'owner', by: '', to: p.id, at, text: 'Ответственный: распределён автоматически' + (kz ? ' (заявка на казахском)' : '') } };
}

// Этап для заявок в воронке «Brocs», когда распределение включено (иначе — прежний первый этап).
async function distStage() { const cfg = await settings(); return cfg && cfg.stage ? cfg.stage : ''; }

// Клиент перешёл на казахский в первые 30 минут, заявка у менеджера без казахского и тот ещё не ответил — передаём
// казахоговорящему. Меняет d (owner, dist, notes) и возвращает true; сделку сохраняет вызывающий.
async function distReassign(dealId, d, text) {
  const ds = d && d.dist;
  if (!ds || ds.kz || ds.moved || !isKazakh(text)) return false;
  if (Date.now() - Date.parse(ds.at) > REASSIGN_MIN * 60000) return false;
  const cfg = await settings(); if (!cfg) return false;
  const me = cfg.list.find(x => x.id === d.owner);
  if (!me || me.kz) return false;
  const out = await sb('/rest/v1/docs?col=eq.chat&select=id&data->>deal=eq.' + encodeURIComponent(dealId) + '&data->>dir=eq.out&limit=1');
  if (!out.ok || (Array.isArray(out.body) && out.body.length)) return false;
  const p = await pick(cfg, true, d.owner); if (!p) return false;
  if (ds.day === p.st.day && Number(p.st.cnt[d.owner]) > 0) { p.st.cnt[d.owner]--; await putDoc('config', 'leaddist_state', p.st); }
  const at = new Date().toISOString(), was = d.owner;
  d.owner = p.id; d.dist = Object.assign({}, ds, { kz: true, moved: at });
  d.notes = (d.notes || []).concat([{ sys: true, kind: 'owner', by: '', to: p.id, from: was, at, text: 'Ответственный: передан автоматически — клиент пишет на казахском' }]);
  return true;
}

module.exports = { away, isKazakh, kzDay, distLead, distStage, distReassign };
