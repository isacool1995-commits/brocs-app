// ИИ-помощник «Брокс»: отвечает только по базе знаний, которую загрузил руководитель (тексты, ссылки, файлы).
// В интернет не ходит: у модели нет инструментов поиска, а в запрос попадают только материалы из базы.
// Материалы лежат в docs (col = 'kb') и читаются только здесь, секретным ключом.
const AnthropicModule = require('@anthropic-ai/sdk');
const Anthropic = AnthropicModule.default || AnthropicModule;
const { caller, getDoc, putDoc, isAdmin, configured, sb, body } = require('./_sb');

const MODEL = 'claude-opus-5-5';
const MAX_ITEM = 300000;   // символов в одном материале
const MAX_TOTAL = 900000;  // символов во всей базе — чтобы запрос помещался в контекст модели
const MAX_PDF = 3 * 1024 * 1024;

const newId = () => 'kb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// Текст страницы по ссылке: убираем скрипты, стили и теги.
async function fetchUrl(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Ссылка должна начинаться с http:// или https://');
  let r;
  try { r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'BroksCRM-KB/1.0' } }); }
  catch (e) { throw new Error('Сайт не ответил: ' + url); }
  if (!r.ok) throw new Error('Сайт ответил ' + r.status + ': ' + url);
  const type = r.headers.get('content-type') || '';
  let t = await r.text();
  if (/html/i.test(type) || /<html/i.test(t.slice(0, 500))) {
    const title = (t.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    t = t.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section|article)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
    return { title: title.trim().slice(0, 120), text: t };
  }
  return { title: '', text: t.trim() };
}

async function listKb(withBody) {
  const r = await sb('/rest/v1/docs?col=eq.kb&select=id,data&order=id.asc&limit=500');
  return (Array.isArray(r.body) ? r.body : []).map(x => withBody ? Object.assign({ id: x.id }, x.data)
    : { id: x.id, title: x.data.title, kind: x.data.kind, url: x.data.url || '', name: x.data.name || '', size: x.data.kind === 'pdf' ? x.data.bytes : (x.data.text || '').length, at: x.data.at, err: x.data.err || '' });
}

// Системная часть запроса: правила + все материалы. Она одинакова для всех вопросов, поэтому кэшируется.
function systemBlocks(items) {
  const rules = 'Ты — помощник сотрудников CRM «Брокс». Отвечай ТОЛЬКО на основе материалов из базы знаний, приложенных ниже. ' +
    'Не используй общие знания, не додумывай и не ссылайся на интернет. Если в материалах нет ответа, ответь: «В базе знаний нет ответа на этот вопрос. Уточните у руководителя.» ' +
    'В конце ответа укажи, из какого материала (название) взят ответ. Отвечай по-русски, коротко и по делу; списки — маркерами.';
  const texts = items.filter(x => x.kind !== 'pdf').map(x => '<material title="' + String(x.title || '').replace(/"/g, "'") + '"' + (x.url ? ' source="' + x.url + '"' : '') + '>\n' + x.text + '\n</material>').join('\n\n');
  return [
    { type: 'text', text: rules },
    { type: 'text', text: '<knowledge_base>\n' + (texts || '(пусто)') + '\n</knowledge_base>', cache_control: { type: 'ephemeral' } }
  ];
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Нужен POST-запрос.' });
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен: нет ключей Supabase.' });
  const user = await caller(req);
  if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
  const me = await getDoc('members', user.id);
  if (!me || me.blocked || me.pending) return res.status(403).json({ error: 'Нет доступа.' });
  const a = String((req.query && req.query.a) || ''), b = body(req);
  const admin = isAdmin(me);
  try {
    if (a === 'ask') {
      if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'Помощник не подключён: руководителю нужно добавить ANTHROPIC_API_KEY в настройках Vercel.' });
      const q = String(b.question || '').trim().slice(0, 4000);
      if (!q) return res.status(400).json({ error: 'Напишите вопрос.' });
      const items = await listKb(true);
      if (!items.length) return res.json({ answer: 'База знаний пока пустая. Руководитель может добавить материалы в «Настройки → ИИ-помощник».' });
      // История диалога: только последние реплики, строго чередуя «вопрос — ответ».
      const hist = (Array.isArray(b.history) ? b.history : []).slice(-10).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
        .map(m => ({ role: m.role, content: m.text.slice(0, 4000) }));
      while (hist.length && hist[0].role !== 'user') hist.shift();
      const pdfs = items.filter(x => x.kind === 'pdf' && x.data);
      const userContent = pdfs.map((x, i) => Object.assign({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: x.data }, title: x.title || x.name },
        i === pdfs.length - 1 ? { cache_control: { type: 'ephemeral' } } : {})).concat([{ type: 'text', text: q }]);
      const messages = pdfs.length
        // PDF-файлы базы идут первым сообщением, чтобы кэшироваться вместе с текстами
        ? [{ role: 'user', content: userContent.slice(0, -1).concat([{ type: 'text', text: 'Это PDF-материалы базы знаний.' }]) }, { role: 'assistant', content: 'Материалы получены.' }].concat(hist, [{ role: 'user', content: q }])
        : hist.concat([{ role: 'user', content: q }]);
      const client = new Anthropic();
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium' },
        system: systemBlocks(items),
        messages
      });
      if (response.stop_reason === 'refusal') return res.json({ answer: 'Помощник не может ответить на этот вопрос.' });
      const answer = response.content.filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
      return res.json({ answer: answer || 'Не удалось получить ответ. Повторите вопрос.' });
    }

    if (!admin) return res.status(403).json({ error: 'Базой знаний управляет руководитель.' });
    if (a === 'list') return res.json({ items: await listKb(false), key: !!process.env.ANTHROPIC_API_KEY });
    if (a === 'add' || a === 'refresh') {
      let item;
      if (a === 'refresh') { item = await getDoc('kb', String(b.id || '')); if (!item || item.kind !== 'url') return res.status(400).json({ error: 'Обновить можно только ссылку.' }); }
      else if (b.kind === 'text') { item = { kind: 'text', title: String(b.title || '').trim().slice(0, 120), text: String(b.text || '').trim() }; if (!item.text) return res.status(400).json({ error: 'Вставьте текст.' }); }
      else if (b.kind === 'url') item = { kind: 'url', url: String(b.url || '').trim(), title: String(b.title || '').trim().slice(0, 120) };
      else if (b.kind === 'file') { item = { kind: 'file', name: String(b.name || 'Файл').slice(0, 160), title: String(b.title || b.name || '').slice(0, 120), text: String(b.text || '').trim() }; if (!item.text) return res.status(400).json({ error: 'Файл пустой.' }); }
      else if (b.kind === 'pdf') { const data = String(b.data || ''); const bytes = Math.floor(data.length * 3 / 4);
        if (!data || bytes > MAX_PDF) return res.status(400).json({ error: 'PDF должен быть не больше 3 МБ.' });
        item = { kind: 'pdf', name: String(b.name || 'Файл.pdf').slice(0, 160), title: String(b.title || b.name || '').slice(0, 120), data, bytes }; }
      else return res.status(400).json({ error: 'Неизвестный вид материала.' });
      if (item.kind === 'url') { const p = await fetchUrl(item.url); item.text = p.text; if (!item.title) item.title = p.title || item.url; if (!item.text) throw new Error('На странице нет текста.'); }
      if (item.text && item.text.length > MAX_ITEM) return res.status(400).json({ error: 'Материал слишком большой: ' + item.text.length + ' символов, можно до ' + MAX_ITEM + '. Разделите его на части.' });
      const all = await listKb(false), id = a === 'refresh' ? String(b.id) : newId();
      const total = all.filter(x => x.id !== id && x.kind !== 'pdf').reduce((s, x) => s + x.size, 0) + (item.text || '').length;
      if (total > MAX_TOTAL) return res.status(400).json({ error: 'База знаний переполнена: всего можно до ' + MAX_TOTAL + ' символов. Удалите ненужные материалы.' });
      item.at = new Date().toISOString(); item.by = user.id; if (!item.title) item.title = item.name || 'Без названия';
      await putDoc('kb', id, item);
      return res.json({ ok: true, items: await listKb(false) });
    }
    if (a === 'del') {
      const id = String(b.id || ''); if (!/^kb[a-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Нет такого материала.' });
      await sb('/rest/v1/docs?col=eq.kb&id=eq.' + encodeURIComponent(id), { method: 'DELETE' });
      return res.json({ ok: true, items: await listKb(false) });
    }
    return res.status(400).json({ error: 'Неизвестное действие.' });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return res.status(400).json({ error: 'Ключ ANTHROPIC_API_KEY не подходит. Проверьте его в настройках Vercel.' });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: 'Помощник перегружен. Повторите через минуту.' });
    if (e instanceof Anthropic.APIError) return res.status(502).json({ error: 'Сервис Claude ответил ошибкой ' + e.status + '. Повторите позже.' });
    console.error('ai', e);
    return res.status(500).json({ error: e.message || 'Ошибка помощника.' });
  }
};
