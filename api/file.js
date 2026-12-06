// Временная ссылка на файл сделки из закрытого хранилища files. Только тем, кто видит эту сделку.
const { URL_, ANON, SRV, caller, configured } = require('./_sb');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(500).json({ error: 'Сервер не настроен.' });
  const user = await caller(req);
  if (!user) return res.status(401).json({ error: 'Сессия истекла. Войдите заново.' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const deal = String((req.query && req.query.deal) || ''), path = String((req.query && req.query.path) || '');
  // Сделку читаем от имени сотрудника: нет доступа к сделке — нет и файла.
  const r = await fetch(URL_ + '/rest/v1/docs?col=eq.deals&select=data&id=eq.' + encodeURIComponent(deal), { headers: { apikey: ANON, Authorization: 'Bearer ' + token } });
  const rows = r.ok ? await r.json() : [];
  const pins = (rows[0] && rows[0].data && rows[0].data.pinned) || [];
  if (!path || !pins.some(p => p.file && p.file.path === path)) return res.status(403).json({ error: 'Нет доступа к этому файлу.' });
  const s = await fetch(URL_ + '/storage/v1/object/sign/files/' + path, { method: 'POST', headers: { apikey: SRV, Authorization: 'Bearer ' + SRV, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 600 }) });
  const j = await s.json().catch(() => ({}));
  if (!s.ok || !j.signedURL) return res.status(404).json({ error: 'Файл не найден.' });
  return res.json({ url: URL_ + '/storage/v1' + j.signedURL });
};
