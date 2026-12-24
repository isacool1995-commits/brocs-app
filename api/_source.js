// Источник новой заявки (поле сделки «Источник», f_source) по правилам из «Настройки → Мессенджеры → Источник заявок».
// config/leadsource: { off, rules: [{ by, key, val, src }] } — правила по порядку, срабатывает первое подходящее.
//   by: 'wa'   — номер WhatsApp, на который написал клиент (val — номер);
//       'utm'  — метка: key — utm_source / utm_term / utm_campaign / utm_medium / utm_content, val — часть значения;
//       'form' — название интеграции или формы (val — часть названия);
//       'site' — заявка с сайта без меток;   'call' — звонок с незнакомого номера.
// Пока руководитель не сохранил свои правила, действуют DEFAULT_RULES (собраны по заявкам декабря 2026).
const { getDoc } = require('./_sb');

const DEFAULT_RULES = [
  { by: 'wa', val: '77059525587', src: 'Чилл трафик' },
  { by: 'wa', val: '77779896654', src: 'Таргет - Мадияр' },
  { by: 'wa', val: '77075875134', src: 'Органика' },
  { by: 'form', val: 'чилл', src: 'Чилл трафик' },
  { by: 'utm', key: 'utm_campaign', val: 'chilltraffic', src: 'Чилл трафик' },
  { by: 'utm', key: 'utm_term', val: 'madiyar', src: 'Таргет - Мадияр' },
  { by: 'utm', key: 'utm_source', val: 'google', src: 'Google' },
  { by: 'utm', key: 'utm_source', val: 'fb', src: 'Таргет - Мадияр' },
  { by: 'form', val: 'тильда', src: 'Чилл трафик' },
  { by: 'site', src: 'Органика' },
  { by: 'call', src: 'Дозвонщик / обратный звонок' }
];

const digits = s => String(s || '').replace(/\D/g, '');
const low = s => String(s || '').toLowerCase();

// ctx: { kind: 'wa' | 'site' | 'form' | 'call', wa, form, utm }
function match(rules, ctx) {
  const utm = ctx.utm || {}, hasUtm = Object.values(utm).some(Boolean);
  for (const r of rules) {
    if (!r || !r.src) continue;
    if (r.by === 'wa' && ctx.kind === 'wa' && digits(r.val) && digits(ctx.wa) === digits(r.val)) return r.src;
    if (r.by === 'form' && ctx.form && r.val && low(ctx.form).includes(low(r.val))) return r.src;
    if (r.by === 'utm' && r.key && r.val && low(utm[r.key]).includes(low(r.val))) return r.src;
    if (r.by === 'site' && (ctx.kind === 'site' || ctx.kind === 'form') && !hasUtm) return r.src;
    if (r.by === 'call' && ctx.kind === 'call') return r.src;
  }
  return '';
}

async function rules() {
  const c = await getDoc('config', 'leadsource');
  if (c && c.off) return null;
  return c && Array.isArray(c.rules) ? c.rules : DEFAULT_RULES;
}

// Записывает источник в d.f.f_source, если поле пустое. Возвращает название источника или ''.
async function applySource(d, ctx) {
  try {
    const cur = d.f && d.f.f_source;
    if (Array.isArray(cur) ? cur.length : cur) return '';
    const rs = await rules(); if (!rs) return '';
    const src = match(rs, ctx); if (!src) return '';
    d.f = Object.assign({}, d.f || {}, { f_source: [src] });
    d.srcAuto = [src]; // сотрудник снять не может, только добавить свой (public/index.html: fieldInput lock, saveDeal)
    return src;
  } catch (e) { return ''; }
}

module.exports = { DEFAULT_RULES, match, applySource };
