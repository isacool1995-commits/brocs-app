// Пересылка вебхуков на сайт «Брокс»: Profit Bot (по умолчанию), onlinePBX (?t=pbx) и Wazzup (?t=wz).
// Серверы этих сервисов не достают до vercel.app, поэтому события принимает Supabase и без изменений передаёт дальше.
// Подпись Profit Bot (X-Signature) проверяет сам сайт, поэтому секрет здесь не нужен. JWT для этой функции отключён.
const SITE = 'https://brocs-app.vercel.app';
const TARGETS: Record<string, string> = { wa: SITE + '/api/wa-webhook', pbx: SITE + '/api/pbx?a=hook', wz: SITE + '/api/wz?a=hook' };
const NAMES: Record<string, string> = { wa: 'Profit Bot', pbx: 'onlinePBX', wz: 'Wazzup' };

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const q = url.searchParams.get('t') || ''; const t = q === 'pbx' || q === 'wz' ? q : 'wa';
  // onlinePBX может слать события GET-запросом с параметрами в адресе, Profit Bot шлёт только POST.
  if (req.method !== 'POST' && !(t === 'pbx' && req.method === 'GET' && [...url.searchParams.keys()].length > 1)) {
    return Response.json({ ok: true, info: 'Брокс: пересылка вебхука ' + NAMES[t] });
  }
  let target = TARGETS[t];
  if (t !== 'wa') url.searchParams.forEach((v, k) => { if (k !== 't') target += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(v); });
  const body = req.method === 'POST' ? await req.arrayBuffer() : new TextEncoder().encode('{}');
  try {
    const r = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': req.method === 'POST' ? (req.headers.get('content-type') || 'application/json') : 'application/json',
        'X-Signature': req.headers.get('x-signature') || '',
      },
      body,
    });
    return new Response(await r.text(), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  } catch (_e) {
    return Response.json({ error: 'Сайт «Брокс» не ответил.' }, { status: 502 });
  }
});
