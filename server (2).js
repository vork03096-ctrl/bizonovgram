'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'data', 'bizonovgram.db');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
const RARITIES = ['common', 'rare', 'epic', 'legendary', 'exclusive'];
db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL, pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, text TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS series(id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, label TEXT NOT NULL DEFAULT '', format TEXT NOT NULL, digits INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS numbers(id INTEGER PRIMARY KEY, series_id INTEGER NOT NULL REFERENCES series(id), digits TEXT NOT NULL, number TEXT UNIQUE NOT NULL,
  rarity TEXT NOT NULL DEFAULT 'common' CHECK(rarity IN ('common','rare','epic','legendary','exclusive')), collectible INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'free' CHECK(status IN ('free','reserved','assigned')), user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL, assigned_at INTEGER, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, number TEXT NOT NULL, action TEXT NOT NULL, user_name TEXT, actor TEXT, details TEXT, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_msg ON messages(from_id,to_id);`);

// ---------- helpers ----------
const now = () => Date.now();
const fail = (status, msg) => { throw { status, msg }; };
const hashPw = (p) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 32).toString('hex'); };
const checkPw = (p, h) => { const [s, k] = h.split(':'); const a = Buffer.from(k, 'hex'), b = crypto.scryptSync(p, s, 32); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const defFormat = (n) => { const g = []; let left = n; while (left > 4) { g.push(3); left -= 3; } g.push(left); return g.map(x => '#'.repeat(x)).join(' '); };
const applyFormat = (fmt, digits) => { let i = 0; return fmt.replace(/#/g, () => digits[i++] ?? ''); };
const countHash = (f) => (f.match(/#/g) || []).length;
const validFormat = (f) => typeof f === 'string' && /^[#\- ()]+$/.test(f) && countHash(f) >= 4 && countHash(f) <= 15;
const validCode = (c) => typeof c === 'string' && /^\+\d{1,4}$/.test(c);

db.exec('BEGIN');
if (!db.prepare('SELECT 1 FROM series LIMIT 1').get()) {
  const defs = { '+7': 10, '+77': 9, '+1': 10, '+44': 10, '+52': 10, '+67': 7, '+0': 8, '+880': 10, '+888': 8, '+999': 8, '+555': 7, '+444': 7, '+333': 7 };
  for (const [c, d] of Object.entries(defs)) db.prepare('INSERT INTO series(code,label,format,digits) VALUES(?,?,?,?)').run(c, 'Серия ' + c, defFormat(d), d);
}
db.exec('COMMIT');

// OWNER seeding (from environment)
const OWNER_NAME = process.env.OWNER_USERNAME || 'owner';
let OWNER_PW = process.env.OWNER_PASSWORD;
if (!db.prepare("SELECT 1 FROM users WHERE role='owner'").get()) {
  if (!OWNER_PW) { OWNER_PW = crypto.randomBytes(6).toString('hex'); console.log(`[BizonovGram] OWNER создан: ${OWNER_NAME} / ${OWNER_PW}  (задайте OWNER_PASSWORD, чтобы выбрать свой)`); }
  db.prepare("INSERT INTO users(username,pass,role,created) VALUES(?,?,'owner',?)").run(OWNER_NAME, hashPw(OWNER_PW), now());
}

const numRow = (r) => r && ({ id: r.id, number: r.number, display: r.code + ' ' + applyFormat(r.format, r.digits), series: r.code, rarity: r.rarity, collectible: !!r.collectible, status: r.status, user_id: r.user_id, username: r.username || null, assigned_at: r.assigned_at });
const NUM_SQL = `SELECT n.*, s.code, s.format, u.username FROM numbers n JOIN series s ON s.id=n.series_id LEFT JOIN users u ON u.id=n.user_id`;
const userNumber = (uid) => numRow(db.prepare(NUM_SQL + ' WHERE n.user_id=?').get(uid)) || null;
const pubUser = (u) => ({ id: u.id, username: u.username, role: u.role, created: u.created, number: userNumber(u.id) });
const log = (number, action, user_name, actor, details) => db.prepare('INSERT INTO history(number,action,user_name,actor,details,ts) VALUES(?,?,?,?,?,?)').run(number, action, user_name || null, actor, details || null, now());
const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const getNum = (id) => db.prepare(NUM_SQL + ' WHERE n.id=?').get(+id) || fail(404, 'Номер не найден');
const getSeries = (id) => db.prepare('SELECT * FROM series WHERE id=?').get(+id) || fail(404, 'Серия не найдена');
const rarityOf = (r) => { r = r || 'common'; if (!RARITIES.includes(r)) fail(400, 'Неверная редкость'); return r; };
const findUser = (b) => (b.user_id ? db.prepare('SELECT * FROM users WHERE id=?').get(+b.user_id) : db.prepare('SELECT * FROM users WHERE username=?').get(String(b.username || ''))) || fail(404, 'Пользователь не найден');

// ---------- routes ----------
const routes = [];
const R = (m, p, fn, role) => routes.push({ m, re: new RegExp('^' + p + '$'), fn, role });
const OWNER = 'owner', AUTH = 'auth';

R('POST', '/api/register', (c) => {
  const { username, password } = c.body;
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username || '')) fail(400, 'Логин: 3–20 символов, латиница, цифры, _');
  if (typeof password !== 'string' || password.length < 6) fail(400, 'Пароль минимум 6 символов');
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) fail(409, 'Логин занят');
  const id = db.prepare("INSERT INTO users(username,pass,role,created) VALUES(?,?,'user',?)").run(username, hashPw(password), now()).lastInsertRowid;
  return startSession(c, id);
});
R('POST', '/api/login', (c) => {
  const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(c.body.username || ''));
  if (!u || !checkPw(String(c.body.password || ''), u.pass)) fail(401, 'Неверный логин или пароль');
  return startSession(c, u.id);
});
function startSession(c, uid) {
  const t = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,created) VALUES(?,?,?)').run(t, uid, now());
  c.setCookie = `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${c.secure ? '; Secure' : ''}`;
  return pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(uid));
}
R('POST', '/api/logout', (c) => { db.prepare('DELETE FROM sessions WHERE token=?').run(c.token); c.setCookie = 'sid=; Path=/; Max-Age=0'; return { ok: true }; }, AUTH);
R('GET', '/api/me', (c) => pubUser(c.user), AUTH);
R('GET', '/api/users', (c) => {
  const q = String(c.query.get('q') || '').trim(), digits = q.replace(/\D/g, '');
  const rows = q
    ? db.prepare('SELECT u.* FROM users u LEFT JOIN numbers n ON n.user_id=u.id WHERE u.id!=? AND (u.username LIKE ? OR (?!=\'\' AND REPLACE(n.number,\'+\',\'\') LIKE ?)) ORDER BY u.username LIMIT 50').all(c.user.id, `%${q}%`, digits, `%${digits}%`)
    : db.prepare('SELECT * FROM users WHERE id!=? ORDER BY username LIMIT 50').all(c.user.id);
  return rows.map(pubUser);
}, AUTH);
R('GET', '/api/users/(\\d+)', (c) => pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(+c.p[0]) || fail(404, 'Не найден')), AUTH);
R('GET', '/api/messages/(\\d+)', (c) => db.prepare('SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id LIMIT 500').all(c.user.id, +c.p[0], +c.p[0], c.user.id), AUTH);
R('POST', '/api/messages', (c) => {
  const text = String(c.body.text || '').trim().slice(0, 4000), to = +c.body.to;
  if (!text) fail(400, 'Пустое сообщение');
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(to)) fail(404, 'Получатель не найден');
  db.prepare('INSERT INTO messages(from_id,to_id,text,ts) VALUES(?,?,?,?)').run(c.user.id, to, text, now());
  return { ok: true };
}, AUTH);

// ----- OWNER: series -----
R('GET', '/api/owner/series', () => db.prepare('SELECT s.*, (SELECT COUNT(*) FROM numbers n WHERE n.series_id=s.id) AS used FROM series s ORDER BY s.id').all(), OWNER);
R('POST', '/api/owner/series', (c) => {
  let { code, label, format, digits } = c.body;
  if (!validCode(code)) fail(400, 'Код серии: + и 1–4 цифры');
  if (!format) { digits = +digits; if (!(digits >= 4 && digits <= 15)) fail(400, 'Цифр после кода: 4–15'); format = defFormat(digits); }
  if (!validFormat(format)) fail(400, 'Формат: символы #, пробел, -, ( ); от 4 до 15 знаков #');
  if (db.prepare('SELECT 1 FROM series WHERE code=?').get(code)) fail(409, 'Серия уже существует');
  db.prepare('INSERT INTO series(code,label,format,digits) VALUES(?,?,?,?)').run(code, String(label || 'Серия ' + code).slice(0, 40), format, countHash(format));
  return { ok: true };
}, OWNER);
R('PUT', '/api/owner/series/(\\d+)', (c) => {
  const s = getSeries(c.p[0]), used = db.prepare('SELECT COUNT(*) n FROM numbers WHERE series_id=?').get(s.id).n;
  let { code = s.code, label = s.label, format = s.format, digits } = c.body;
  if (!c.body.format && digits && +digits !== s.digits) format = defFormat(+digits);
  if (!validCode(code) || !validFormat(format)) fail(400, 'Неверный код или формат');
  if ((code !== s.code || format !== s.format) && used) fail(409, 'В серии уже есть номера: можно менять только название');
  if (code !== s.code && db.prepare('SELECT 1 FROM series WHERE code=?').get(code)) fail(409, 'Код занят');
  db.prepare('UPDATE series SET code=?,label=?,format=?,digits=? WHERE id=?').run(code, String(label).slice(0, 40), format, countHash(format), s.id);
  return { ok: true };
}, OWNER);
R('DELETE', '/api/owner/series/(\\d+)', (c) => {
  const s = getSeries(c.p[0]);
  if (db.prepare('SELECT 1 FROM numbers WHERE series_id=?').get(s.id)) fail(409, 'Серия используется — удалить нельзя');
  db.prepare('DELETE FROM series WHERE id=?').run(s.id); return { ok: true };
}, OWNER);

// ----- OWNER: numbers -----
R('GET', '/api/owner/numbers', (c) => {
  const f = [], a = [], q = c.query;
  if (q.get('series')) { f.push('n.series_id=?'); a.push(+q.get('series')); }
  if (q.get('status')) { f.push('n.status=?'); a.push(q.get('status')); }
  if (q.get('rarity')) { f.push('n.rarity=?'); a.push(q.get('rarity')); }
  if (q.get('q')) { f.push("(REPLACE(n.number,'+','') LIKE ? OR u.username LIKE ?)"); a.push('%' + q.get('q').replace(/\D/g, '') + '%', '%' + q.get('q') + '%'); }
  return db.prepare(NUM_SQL + (f.length ? ' WHERE ' + f.join(' AND ') : '') + ' ORDER BY n.id DESC LIMIT 300').all(...a).map(numRow);
}, OWNER);
function insertNumber(s, digits, rarity, collectible, actor, how) {
  const number = s.code + digits;
  if (db.prepare('SELECT 1 FROM numbers WHERE number=?').get(number)) fail(409, 'Номер ' + number + ' уже существует');
  const id = db.prepare('INSERT INTO numbers(series_id,digits,number,rarity,collectible,status,created) VALUES(?,?,?,?,?,\'free\',?)').run(s.id, digits, number, rarity, collectible ? 1 : 0, now()).lastInsertRowid;
  log(number, how, null, actor, rarity); return id;
}
R('POST', '/api/owner/numbers', (c) => {
  const s = getSeries(c.body.series_id), digits = String(c.body.digits || '').replace(/\D/g, '');
  if (digits.length !== s.digits) fail(400, `Нужно ровно ${s.digits} цифр после ${s.code}`);
  const id = tx(() => insertNumber(s, digits, rarityOf(c.body.rarity), c.body.collectible, c.user.username, 'created'));
  return numRow(getNum(id));
}, OWNER);
R('POST', '/api/owner/numbers/generate', (c) => {
  const s = getSeries(c.body.series_id), count = Math.min(Math.max(+c.body.count || 1, 1), 100), rarity = rarityOf(c.body.rarity);
  const out = [];
  tx(() => {
    for (let i = 0; i < count; i++) {
      let ok = false;
      for (let t = 0; t < 200 && !ok; t++) {
        let d = ''; for (let k = 0; k < s.digits; k++) d += crypto.randomInt(0, 10);
        if (!db.prepare('SELECT 1 FROM numbers WHERE number=?').get(s.code + d)) { out.push(insertNumber(s, d, rarity, c.body.collectible, c.user.username, 'generated')); ok = true; }
      }
      if (!ok) fail(409, 'Не удалось сгенерировать уникальный номер — пространство серии заполнено');
    }
  });
  return out.map(id => numRow(getNum(id)));
}, OWNER);
R('PATCH', '/api/owner/numbers/(\\d+)', (c) => {
  const n = getNum(c.p[0]), b = c.body;
  tx(() => {
    if (b.rarity !== undefined) { const r = rarityOf(b.rarity); db.prepare('UPDATE numbers SET rarity=? WHERE id=?').run(r, n.id); log(n.number, 'rarity', n.username, c.user.username, `${n.rarity} → ${r}`); }
    if (b.collectible !== undefined) { db.prepare('UPDATE numbers SET collectible=? WHERE id=?').run(b.collectible ? 1 : 0, n.id); log(n.number, 'collectible', n.username, c.user.username, b.collectible ? 'вкл' : 'выкл'); }
    if (b.reserve !== undefined) {
      if (n.status === 'assigned') fail(409, 'Номер выдан пользователю');
      const st = b.reserve ? 'reserved' : 'free'; db.prepare('UPDATE numbers SET status=? WHERE id=?').run(st, n.id); log(n.number, b.reserve ? 'reserved' : 'unreserved', null, c.user.username);
    }
  });
  return numRow(getNum(n.id));
}, OWNER);
R('POST', '/api/owner/numbers/(\\d+)/assign', (c) => {
  const n = getNum(c.p[0]), u = findUser(c.body);
  if (n.status === 'assigned') fail(409, n.user_id === u.id ? 'Номер уже у этого пользователя' : 'Номер уже занят другим пользователем');
  tx(() => {
    const old = db.prepare('SELECT * FROM numbers WHERE user_id=?').get(u.id);
    if (old) { db.prepare("UPDATE numbers SET user_id=NULL,status='free',assigned_at=NULL WHERE id=?").run(old.id); log(old.number, 'released', u.username, c.user.username, 'смена номера'); }
    db.prepare("UPDATE numbers SET user_id=?,status='assigned',assigned_at=? WHERE id=?").run(u.id, now(), n.id);
    log(n.number, old ? 'changed' : 'assigned', u.username, c.user.username, old ? 'был ' + old.number : null);
  });
  return numRow(getNum(n.id));
}, OWNER);
R('POST', '/api/owner/numbers/(\\d+)/revoke', (c) => {
  const n = getNum(c.p[0]); if (n.status !== 'assigned') fail(409, 'Номер никому не выдан');
  tx(() => { db.prepare("UPDATE numbers SET user_id=NULL,status='free',assigned_at=NULL WHERE id=?").run(n.id); log(n.number, 'revoked', n.username, c.user.username); });
  return numRow(getNum(n.id));
}, OWNER);
R('DELETE', '/api/owner/numbers/(\\d+)', (c) => {
  const n = getNum(c.p[0]); if (n.status === 'assigned') fail(409, 'Сначала отзовите номер');
  tx(() => { db.prepare('DELETE FROM numbers WHERE id=?').run(n.id); log(n.number, 'deleted', null, c.user.username); }); return { ok: true };
}, OWNER);
R('GET', '/api/owner/history', () => db.prepare('SELECT * FROM history ORDER BY id DESC LIMIT 300').all(), OWNER);

// ---------- server ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const send = (res, code, data, headers = {}) => { const b = JSON.stringify(data); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(b); };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) {
    const pub = path.join(__dirname, 'public');
    let f;
    if (url.pathname === '/') f = [path.join(pub, 'index.html'), path.join(__dirname, 'index.html')].find(fs.existsSync);   // index.html в public/ или в корне
    else { f = path.join(pub, path.normalize(url.pathname)); if (!f.startsWith(pub)) f = null; }
    if (!f || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res);
  }
  let raw = ''; req.on('data', (d) => { raw += d; if (raw.length > 1e6) req.destroy(); });
  req.on('end', () => {
    try {
      const route = routes.find((r) => r.m === req.method && r.re.test(url.pathname));
      if (!route) fail(404, 'Маршрут не найден');
      const token = (/(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '') || [])[1];
      const c = { query: url.searchParams, p: route.re.exec(url.pathname).slice(1), token, secure: req.headers['x-forwarded-proto'] === 'https', body: {} };
      if (raw) { try { c.body = JSON.parse(raw); } catch { fail(400, 'Неверный JSON'); } }
      if (route.role) {
        c.user = token && db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token);
        if (!c.user) fail(401, 'Требуется вход');
        if (route.role === OWNER && c.user.role !== 'owner') fail(403, 'Доступ только для OWNER');   // серверная проверка прав
      }
      const out = route.fn(c);
      send(res, 200, out, c.setCookie ? { 'Set-Cookie': c.setCookie } : {});
    } catch (e) {
      if (e && e.status) return send(res, e.status, { error: e.msg });
      if (e && /UNIQUE/.test(String(e.message))) return send(res, 409, { error: 'Конфликт уникальности (номер/пользователь уже занят)' });
      console.error(e); send(res, 500, { error: 'Внутренняя ошибка' });
    }
  });
});
if (require.main === module) server.listen(process.env.PORT || 3000, () => console.log('BizonovGram запущен на порту ' + (process.env.PORT || 3000)));
module.exports = server;
