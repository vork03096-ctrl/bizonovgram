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
try { db.exec('ALTER TABLE users ADD COLUMN stars INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN handle TEXT'); } catch {}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_handle ON users(handle COLLATE NOCASE) WHERE handle IS NOT NULL;
CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('group','channel')), title TEXT NOT NULL, descr TEXT NOT NULL DEFAULT '', owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, system INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS members(chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, joined INTEGER NOT NULL, PRIMARY KEY(chat_id,user_id));
CREATE TABLE IF NOT EXISTS chat_messages(id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, text TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gifts(id INTEGER PRIMARY KEY, name TEXT NOT NULL, art TEXT NOT NULL, price INTEGER NOT NULL, nft INTEGER NOT NULL DEFAULT 0, supply INTEGER, minted INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS avatars(kind TEXT NOT NULL, id INTEGER NOT NULL, data BLOB NOT NULL, mime TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS reads(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, target INTEGER NOT NULL, last_id INTEGER NOT NULL, PRIMARY KEY(user_id,kind,target));
CREATE TABLE IF NOT EXISTS reactions(kind TEXT NOT NULL, msg_id INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, emoji TEXT NOT NULL, PRIMARY KEY(kind,msg_id,user_id));
CREATE TABLE IF NOT EXISTS login_codes(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, code TEXT NOT NULL, created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS user_gifts(id INTEGER PRIMARY KEY, gift_id INTEGER NOT NULL REFERENCES gifts(id), owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, from_id INTEGER, serial INTEGER NOT NULL, ts INTEGER NOT NULL);`);

for (const q of ['ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE messages ADD COLUMN reply_to INTEGER', 'ALTER TABLE messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE chat_messages ADD COLUMN reply_to INTEGER', 'ALTER TABLE chat_messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE user_gifts ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE user_gifts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0']) { try { db.exec(q); } catch {} }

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

const numRow = (r) => r && ({ id: r.id, number: r.number, display: (r.code + ' ' + applyFormat(r.format, r.digits)).replace(/[\s\-(]+$/, ''), series: r.code, rarity: r.rarity, collectible: !!r.collectible, status: r.status, user_id: r.user_id, username: r.username || null, assigned_at: r.assigned_at });
const NUM_SQL = `SELECT n.*, s.code, s.format, u.username FROM numbers n JOIN series s ON s.id=n.series_id LEFT JOIN users u ON u.id=n.user_id`;
const userNumber = (uid) => numRow(db.prepare(NUM_SQL + ' WHERE n.user_id=?').get(uid)) || null;
const avTs = (k, id) => (db.prepare('SELECT ts FROM avatars WHERE kind=? AND id=?').get(k, id) || {}).ts || null;
const pubUser = (u) => ({ av: avTs('u', u.id), id: u.id, username: u.username, handle: u.handle || null, role: u.role, created: u.created, number: userNumber(u.id) });
const log = (number, action, user_name, actor, details) => db.prepare('INSERT INTO history(number,action,user_name,actor,details,ts) VALUES(?,?,?,?,?,?)').run(number, action, user_name || null, actor, details || null, now());
const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const getNum = (id) => db.prepare(NUM_SQL + ' WHERE n.id=?').get(+id) || fail(404, 'Номер не найден');
const getSeries = (id) => db.prepare('SELECT * FROM series WHERE id=?').get(+id) || fail(404, 'Серия не найдена');
const rarityOf = (r) => { r = r || 'common'; if (!RARITIES.includes(r)) fail(400, 'Неверная редкость'); return r; };
const findUser = (b) => (b.user_id ? db.prepare('SELECT * FROM users WHERE id=?').get(+b.user_id) : db.prepare('SELECT * FROM users WHERE username=?').get(String(b.username || ''))) || fail(404, 'Пользователь не найден');

// ---------- routes ----------
const routes = [];
const R = (m, p, fn, role) => routes.push({ m, re: new RegExp('^' + p + '$'), fn, role });
const OWNER = 'owner', AUTH = 'auth', ADMIN = 'admin';

R('POST', '/api/register', (c) => {
  const { username, password } = c.body;
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username || '')) fail(400, 'Логин: 3–20 символов, латиница, цифры, _');
  if (typeof password !== 'string' || password.length < 6) fail(400, 'Пароль минимум 6 символов');
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) fail(409, 'Логин занят');
  const id = db.prepare("INSERT INTO users(username,pass,role,created) VALUES(?,?,'user',?)").run(username, hashPw(password), now()).lastInsertRowid;
  db.prepare('INSERT OR IGNORE INTO members(chat_id,user_id,joined) SELECT id,?,? FROM chats WHERE system=1').run(id, now());
  return startSession(c, id);
});
const fails = new Map();
R('POST', '/api/login', (c) => {
  const f = fails.get(c.ip) || { n: 0, t: now() };
  if (now() - f.t > 600000) { f.n = 0; f.t = now(); }
  if (f.n >= 15) fail(429, 'Слишком много попыток, подождите 10 минут');
  const id = String(c.body.username || '').trim().replace(/\s+/g, '');
  let u = db.prepare('SELECT * FROM users WHERE username=?').get(id);
  if (!u && /^\+?\d+$/.test(id)) u = db.prepare('SELECT u.* FROM numbers n JOIN users u ON u.id=n.user_id WHERE n.number=?').get(id[0] === '+' ? id : '+' + id);   // вход по номеру
  if (!u && /^@?[A-Za-z]\w*$/.test(id)) u = db.prepare('SELECT * FROM users WHERE handle=? COLLATE NOCASE').get(id.replace('@', ''));
  if (u && /^\+?\d+$/.test(id) && u.username !== id && u.role !== 'owner') fail(400, 'Вход по номеру — только по коду. Оставьте пароль пустым и нажмите «Войти»');
  if (!u || !checkPw(String(c.body.password || ''), u.pass)) { f.n++; fails.set(c.ip, f); fail(401, 'Неверный логин/номер или пароль'); }
  fails.delete(c.ip);
  if (u.banned) fail(403, 'Аккаунт заблокирован');
  return startSession(c, u.id);
});
function startSession(c, uid) {
  const t = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,created) VALUES(?,?,?)').run(t, uid, now());
  c.setCookie = `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${c.secure ? '; Secure' : ''}`;
  return pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(uid));
}
R('POST', '/api/logout', (c) => { db.prepare('DELETE FROM sessions WHERE token=?').run(c.token); c.setCookie = 'sid=; Path=/; Max-Age=0'; return { ok: true }; }, AUTH);
R('GET', '/api/me', (c) => ({ ...pubUser(c.user), stars: c.user.stars }), AUTH);
R('GET', '/api/users', (c) => {
  const q = String(c.query.get('q') || '').trim(), digits = q.replace(/\D/g, '');
  const rows = q
    ? db.prepare('SELECT u.* FROM users u LEFT JOIN numbers n ON n.user_id=u.id WHERE u.id!=? AND (u.username LIKE ? OR u.handle LIKE ? OR (?!=\'\' AND REPLACE(n.number,\'+\',\'\') LIKE ?)) ORDER BY u.username LIMIT 50').all(c.user.id, `%${q}%`, `%${q.replace('@', '')}%`, digits, `%${digits}%`)
    : db.prepare('SELECT * FROM users WHERE id!=? ORDER BY username LIMIT 50').all(c.user.id);
  return rows.map(pubUser);
}, AUTH);
const giftsOf = (uid, self) => db.prepare(`SELECT ug.id, g.name, g.art, g.nft, g.supply, ug.serial, ug.ts, ug.hidden, ug.pinned, u.username AS from_name FROM user_gifts ug JOIN gifts g ON g.id=ug.gift_id LEFT JOIN users u ON u.id=ug.from_id WHERE ug.owner_id=?${self ? '' : ' AND ug.hidden=0'} ORDER BY ug.pinned DESC, ug.id DESC`).all(uid);
R('GET', '/api/users/(\\d+)', (c) => { const u = db.prepare('SELECT * FROM users WHERE id=?').get(+c.p[0]) || fail(404, 'Не найден'); return { ...pubUser(u), gifts: giftsOf(u.id, u.id === c.user.id), banned: ['owner', 'admin'].includes(c.user.role) ? !!u.banned : undefined, stars: u.id === c.user.id ? u.stars : undefined }; }, AUTH);
function markRead(uid, kind, target, id) { if (id) db.prepare('INSERT INTO reads(user_id,kind,target,last_id) VALUES(?,?,?,?) ON CONFLICT(user_id,kind,target) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)').run(uid, kind, target, id); }
R('GET', '/api/messages/(\\d+)', (c) => {
  const rows = db.prepare('SELECT m.id, m.from_id, m.to_id, m.text, m.ts, m.reply_to, m.pinned, u.username FROM messages m JOIN users u ON u.id=m.from_id WHERE (m.from_id=? AND m.to_id=?) OR (m.from_id=? AND m.to_id=?) ORDER BY m.id DESC LIMIT 300').all(c.user.id, +c.p[0], +c.p[0], c.user.id).reverse();
  if (rows.length) markRead(c.user.id, 'd', +c.p[0], rows[rows.length - 1].id);
  return enrich('d', rows, c.user.id);
}, AUTH);
R('GET', '/api/dialogs', (c) => {
  const me = c.user.id;
  const peers = db.prepare('SELECT peer, MAX(id) mid FROM (SELECT to_id peer, id FROM messages WHERE from_id=? UNION ALL SELECT from_id peer, id FROM messages WHERE to_id=?) GROUP BY peer ORDER BY mid DESC LIMIT 100').all(me, me);
  return peers.map((p) => {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(p.peer), last = db.prepare('SELECT text, ts, from_id FROM messages WHERE id=?').get(p.mid);
    const rd = db.prepare("SELECT last_id FROM reads WHERE user_id=? AND kind='d' AND target=?").get(me, p.peer);
    const unread = p.peer === me ? 0 : db.prepare('SELECT COUNT(*) n FROM messages WHERE from_id=? AND to_id=? AND id>?').get(p.peer, me, rd ? rd.last_id : 0).n;
    return { user: pubUser(u), last, unread };
  });
}, AUTH);
R('POST', '/api/messages', (c) => {
  const text = String(c.body.text || '').trim().slice(0, 4000), to = +c.body.to;
  if (!text) fail(400, 'Пустое сообщение');
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(to)) fail(404, 'Получатель не найден');
  const rt = c.body.reply_to ? +c.body.reply_to : null;
  if (rt && !db.prepare('SELECT 1 FROM messages WHERE id=? AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))').get(rt, c.user.id, to, to, c.user.id)) fail(400, 'Сообщение для ответа не найдено');
  db.prepare('INSERT INTO messages(from_id,to_id,text,ts,reply_to) VALUES(?,?,?,?,?)').run(c.user.id, to, text, now(), rt);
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
  if (digits.length > s.digits) fail(400, `Не больше ${s.digits} цифр после ${s.code} (можно короче — VIP-номер)`);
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


// ---------- NEW: gifts, stars, chats, handles ----------
const NFT_ARTS = ['nft:pepe', 'nft:statue', 'nft:crown'];
const intOr = (v, d) => (v === '' || v === null || v === undefined ? d : Math.floor(+v));
const mint = (g, toId, fromId) => {
  const f = db.prepare('SELECT * FROM gifts WHERE id=?').get(g.id);
  if (f.supply !== null && f.minted >= f.supply) fail(409, 'Подарок закончился');
  const serial = f.minted + 1;
  db.prepare('UPDATE gifts SET minted=? WHERE id=?').run(serial, g.id);
  db.prepare('INSERT INTO user_gifts(gift_id,owner_id,from_id,serial,ts) VALUES(?,?,?,?,?)').run(g.id, toId, fromId, serial, now());
  return serial;
};
R('PUT', '/api/me/handle', (c) => {
  const h = String(c.body.handle || '').replace(/^@/, '').trim();
  if (h) {
    if (c.user.role === 'owner' ? !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(h) : !/^[A-Za-z][A-Za-z0-9_]{4}$/.test(h)) fail(400, c.user.role === 'owner' ? 'Латиница/цифры/_, начинается с буквы, до 32 символов' : 'Юзернейм: ровно 5 символов, латиница/цифры/_, первая — буква');
    if (db.prepare('SELECT 1 FROM users WHERE handle=? COLLATE NOCASE AND id!=?').get(h, c.user.id)) fail(409, 'Этот юзернейм занят');
  }
  db.prepare('UPDATE users SET handle=? WHERE id=?').run(h || null, c.user.id);
  return { handle: h || null };
}, AUTH);
R('GET', '/api/gifts', () => db.prepare('SELECT * FROM gifts WHERE active=1 ORDER BY nft, price').all(), AUTH);
R('POST', '/api/gifts/send', (c) => {
  const g = db.prepare('SELECT * FROM gifts WHERE id=? AND active=1').get(+c.body.gift_id) || fail(404, 'Подарок не найден');
  const to = db.prepare('SELECT * FROM users WHERE id=?').get(+c.body.to) || fail(404, 'Получатель не найден');
  return tx(() => {
    const bal = db.prepare('SELECT stars FROM users WHERE id=?').get(c.user.id).stars;
    if (bal < g.price) fail(402, `Не хватает звёзд: нужно ${g.price}, у вас ${bal}`);
    const serial = mint(g, to.id, c.user.id);
    db.prepare('UPDATE users SET stars=stars-? WHERE id=?').run(g.price, c.user.id);
    db.prepare('INSERT INTO messages(from_id,to_id,text,ts) VALUES(?,?,?,?)').run(c.user.id, to.id, `🎁 Подарок «${g.name}»${g.nft ? ' #' + serial : ''}`, now());
    return { ok: true, stars: bal - g.price };
  });
}, AUTH);
// OWNER: звёзды, подарки, пользователи
R('GET', '/api/owner/users', () => db.prepare('SELECT id,username,handle,role,stars FROM users ORDER BY id').all().map((u) => ({ ...u, number: (userNumber(u.id) || {}).display || null })), OWNER);
R('POST', '/api/owner/stars', (c) => {
  const u = findUser(c.body), amt = intOr(c.body.amount, NaN);
  if (!Number.isFinite(amt) || Math.abs(amt) > 1e9) fail(400, 'Неверное количество звёзд');
  const next = c.body.mode === 'set' ? Math.max(0, amt) : Math.max(0, u.stars + amt);
  db.prepare('UPDATE users SET stars=? WHERE id=?').run(next, u.id);
  log('★', 'stars', u.username, c.user.username, `${u.stars} → ${next}`);
  return { username: u.username, stars: next };
}, OWNER);
R('GET', '/api/owner/gifts', () => db.prepare('SELECT * FROM gifts ORDER BY id').all(), OWNER);
const giftFields = (b) => {
  const name = String(b.name || '').trim().slice(0, 30), art = String(b.art || '').trim(), price = intOr(b.price, NaN), supply = intOr(b.supply, null);
  if (!name) fail(400, 'Нужно название');
  if (!(NFT_ARTS.includes(art) || (art && [...art].length <= 8 && !art.startsWith('nft:')))) fail(400, 'Иконка: эмодзи или nft:pepe / nft:statue / nft:crown');
  if (!Number.isFinite(price) || price < 0 || price > 1e9) fail(400, 'Неверная цена');
  if (supply !== null && !(supply >= 1)) fail(400, 'Тираж должен быть ≥ 1 или пусто (без лимита)');
  return { name, art, price, supply, nft: art.startsWith('nft:') || b.nft ? 1 : 0 };
};
R('POST', '/api/owner/gifts', (c) => { const f = giftFields(c.body); db.prepare('INSERT INTO gifts(name,art,price,nft,supply) VALUES(?,?,?,?,?)').run(f.name, f.art, f.price, f.nft, f.supply); return { ok: true }; }, OWNER);
R('PUT', '/api/owner/gifts/(\\d+)', (c) => {
  const g = db.prepare('SELECT * FROM gifts WHERE id=?').get(+c.p[0]) || fail(404, 'Не найден');
  const f = giftFields({ ...g, ...c.body });
  if (f.supply !== null && f.supply < g.minted) fail(409, `Уже выпущено ${g.minted} — тираж не может быть меньше`);
  db.prepare('UPDATE gifts SET name=?,art=?,price=?,nft=?,supply=?,active=? WHERE id=?').run(f.name, f.art, f.price, f.nft, f.supply, c.body.active === undefined ? g.active : c.body.active ? 1 : 0, g.id);
  return { ok: true };
}, OWNER);
R('DELETE', '/api/owner/gifts/(\\d+)', (c) => {
  const g = db.prepare('SELECT * FROM gifts WHERE id=?').get(+c.p[0]) || fail(404, 'Не найден');
  if (g.minted) fail(409, 'Подарок уже выдавался — можно только скрыть');
  db.prepare('DELETE FROM gifts WHERE id=?').run(g.id); return { ok: true };
}, OWNER);
R('POST', '/api/owner/gifts/give', (c) => {
  const g = db.prepare('SELECT * FROM gifts WHERE id=?').get(+c.body.gift_id) || fail(404, 'Подарок не найден'), u = findUser(c.body);
  const serial = tx(() => { const n = mint(g, u.id, c.user.id); log('🎁', 'gift', u.username, c.user.username, `${g.name} #${n}`); return n; });
  return { ok: true, serial };
}, OWNER);

// чаты: группы и каналы
const chatAv = (r) => ({ ...r, av: avTs('c', r.id) });
const chatInfo = (r, uid) => {
  const last = db.prepare('SELECT m.text, m.ts, m.from_id, u.username FROM chat_messages m JOIN users u ON u.id=m.from_id WHERE m.chat_id=? ORDER BY m.id DESC LIMIT 1').get(r.id) || null;
  const rd = db.prepare("SELECT last_id FROM reads WHERE user_id=? AND kind='c' AND target=?").get(uid, r.id), mem = db.prepare('SELECT joined FROM members WHERE chat_id=? AND user_id=?').get(r.id, uid);
  const unread = db.prepare('SELECT COUNT(*) n FROM chat_messages WHERE chat_id=? AND id>? AND from_id!=? AND ts>=?').get(r.id, rd ? rd.last_id : 0, uid, mem ? mem.joined : 0).n;
  return { ...chatAv(r), last, unread };
};
const chatRow = (id) => chatAv(db.prepare('SELECT c.*, (SELECT COUNT(*) FROM members WHERE chat_id=c.id) AS cnt FROM chats c WHERE c.id=?').get(+id) || fail(404, 'Чат не найден'));
const isMember = (cid, uid) => !!db.prepare('SELECT 1 FROM members WHERE chat_id=? AND user_id=?').get(cid, uid);
const canPost = (ch, uid) => isMember(ch.id, uid) && (ch.type === 'group' || ch.owner_id === uid);
R('GET', '/api/chats', (c) => {
  const q = String(c.query.get('q') || '').trim();
  const mine = db.prepare('SELECT c.*, (SELECT COUNT(*) FROM members WHERE chat_id=c.id) AS cnt FROM chats c JOIN members m ON m.chat_id=c.id AND m.user_id=? ORDER BY c.system DESC, c.id').all(c.user.id);
  const found = q ? db.prepare('SELECT c.*, (SELECT COUNT(*) FROM members WHERE chat_id=c.id) AS cnt FROM chats c WHERE c.title LIKE ? AND c.id NOT IN (SELECT chat_id FROM members WHERE user_id=?) LIMIT 20').all(`%${q}%`, c.user.id) : [];
  return { mine: mine.map((r) => chatInfo(r, c.user.id)), found: found.map(chatAv) };
}, AUTH);
R('POST', '/api/chats', (c) => {
  const type = c.body.type, title = String(c.body.title || '').trim().slice(0, 40), descr = String(c.body.descr || '').trim().slice(0, 200);
  if (!['group', 'channel'].includes(type)) fail(400, 'Тип: group или channel');
  if (!title) fail(400, 'Нужно название');
  if (c.user.role !== 'owner' && db.prepare('SELECT COUNT(*) n FROM chats WHERE owner_id=?').get(c.user.id).n >= 20) fail(429, 'Лимит: 20 групп/каналов');
  return tx(() => { const id = db.prepare('INSERT INTO chats(type,title,descr,owner_id,created) VALUES(?,?,?,?,?)').run(type, title, descr, c.user.id, now()).lastInsertRowid; db.prepare('INSERT INTO members(chat_id,user_id,joined) VALUES(?,?,?)').run(id, c.user.id, now()); return chatRow(id); });
}, AUTH);
R('GET', '/api/chats/(\\d+)', (c) => { const ch = chatRow(c.p[0]); return { ...ch, member: isMember(ch.id, c.user.id), can_post: canPost(ch, c.user.id) }; }, AUTH);
R('GET', '/api/chats/(\\d+)/messages', (c) => {
  const ch = chatRow(c.p[0]); if (!isMember(ch.id, c.user.id)) fail(403, 'Сначала вступите в чат');
  const rows = db.prepare('SELECT m.id, m.text, m.ts, m.from_id, m.reply_to, m.pinned, u.username, u.handle FROM chat_messages m JOIN users u ON u.id=m.from_id WHERE m.chat_id=? ORDER BY m.id DESC LIMIT 200').all(ch.id).reverse();
  if (rows.length) markRead(c.user.id, 'c', ch.id, rows[rows.length - 1].id);
  return enrich('c', rows, c.user.id);
}, AUTH);
R('POST', '/api/chats/(\\d+)/messages', (c) => {
  const ch = chatRow(c.p[0]), text = String(c.body.text || '').trim().slice(0, 4000);
  if (!canPost(ch, c.user.id)) fail(403, ch.type === 'channel' ? 'В канале пишет только владелец' : 'Вы не участник группы');
  if (!text) fail(400, 'Пустое сообщение');
  const rt = c.body.reply_to ? +c.body.reply_to : null;
  if (rt && !db.prepare('SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?').get(rt, ch.id)) fail(400, 'Сообщение для ответа не найдено');
  db.prepare('INSERT INTO chat_messages(chat_id,from_id,text,ts,reply_to) VALUES(?,?,?,?,?)').run(ch.id, c.user.id, text, now(), rt); return { ok: true };
}, AUTH);
R('POST', '/api/chats/(\\d+)/join', (c) => { const ch = chatRow(c.p[0]); db.prepare('INSERT OR IGNORE INTO members(chat_id,user_id,joined) VALUES(?,?,?)').run(ch.id, c.user.id, now()); return { ok: true }; }, AUTH);
R('POST', '/api/chats/(\\d+)/leave', (c) => { const ch = chatRow(c.p[0]); if (ch.owner_id === c.user.id) fail(409, 'Владелец не может выйти из своего чата'); db.prepare('DELETE FROM members WHERE chat_id=? AND user_id=?').run(ch.id, c.user.id); return { ok: true }; }, AUTH);


// ---------- коды входа по номеру (получает OWNER в панели) ----------
const CODE_TTL = 5 * 60 * 1000;
const byNumber = (n) => { n = String(n || '').trim().replace(/\s+/g, ''); if (!/^\+?\d+$/.test(n)) fail(400, 'Введите номер'); return db.prepare('SELECT u.* FROM numbers x JOIN users u ON u.id=x.user_id WHERE x.number=?').get(n[0] === '+' ? n : '+' + n) || fail(404, 'Такой номер никому не выдан'); };
R('POST', '/api/code/request', (c) => {
  const u = byNumber(c.body.number);
  if (u.role === 'owner') fail(400, 'Владелец входит по логину и паролю');
  if (u.banned) fail(403, 'Аккаунт заблокирован');
  if (db.prepare('SELECT 1 FROM login_codes WHERE user_id=? AND created>?').get(u.id, now() - 60000)) fail(429, 'Код уже создан. Новый можно запросить через минуту');
  db.prepare('DELETE FROM login_codes WHERE created<?').run(now() - CODE_TTL * 6);
  db.prepare('INSERT INTO login_codes(user_id,code,created) VALUES(?,?,?)').run(u.id, String(crypto.randomInt(10000, 100000)), now());
  return { ok: true };
});
R('POST', '/api/code/verify', (c) => {
  const u = byNumber(c.body.number), row = db.prepare('SELECT * FROM login_codes WHERE user_id=? AND used=0 AND created>? ORDER BY id DESC LIMIT 1').get(u.id, now() - CODE_TTL);
  if (u.banned) fail(403, 'Аккаунт заблокирован');
  if (!row) fail(401, 'Код не найден или устарел — запросите новый');
  db.prepare('UPDATE login_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
  if (row.attempts >= 5) { db.prepare('UPDATE login_codes SET used=1 WHERE id=?').run(row.id); fail(429, 'Слишком много попыток — запросите новый код'); }
  const a = Buffer.from(String(c.body.code || '').trim().padEnd(5)), b = Buffer.from(row.code.padEnd(5));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) fail(401, 'Неверный код');
  db.prepare('UPDATE login_codes SET used=1 WHERE id=?').run(row.id);
  return startSession(c, u.id);
});
R('GET', '/api/owner/codes', () => db.prepare('SELECT l.id, l.code, l.created, u.username FROM login_codes l JOIN users u ON u.id=l.user_id WHERE l.used=0 AND l.created>? ORDER BY l.id DESC').all(now() - CODE_TTL).map((x) => ({ ...x, number: (userNumber(db.prepare('SELECT id FROM users WHERE username=?').get(x.username).id) || {}).display, expires: x.created + CODE_TTL })), OWNER);


// ---------- аватарки ----------
function saveAvatar(kind, id, d) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(String(d || ''));
  if (!m) fail(400, 'Нужна картинка JPEG, PNG или WebP');
  const b = Buffer.from(m[2], 'base64');
  if (b.length > 200 * 1024) fail(413, 'Слишком большая картинка (до 200 КБ)');
  const okMagic = (m[1] === 'image/jpeg' && b[0] === 0xff && b[1] === 0xd8) || (m[1] === 'image/png' && b.subarray(0, 4).toString('hex') === '89504e47') || (m[1] === 'image/webp' && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP');
  if (!okMagic) fail(400, 'Файл не похож на картинку');
  const ts = now();
  db.prepare('INSERT OR REPLACE INTO avatars(kind,id,data,mime,ts) VALUES(?,?,?,?,?)').run(kind, id, b, m[1], ts);
  return { av: ts };
}
R('GET', '/api/avatar/(u|c)/(\\d+)', (c) => { const r = db.prepare('SELECT * FROM avatars WHERE kind=? AND id=?').get(c.p[0], +c.p[1]) || fail(404, 'Нет аватарки'); return { __raw: Buffer.from(r.data), type: r.mime }; }, AUTH);
R('PUT', '/api/me/avatar', (c) => saveAvatar('u', c.user.id, c.body.data), AUTH);
R('DELETE', '/api/me/avatar', (c) => { db.prepare("DELETE FROM avatars WHERE kind='u' AND id=?").run(c.user.id); return { av: null }; }, AUTH);
R('PUT', '/api/chats/(\\d+)/avatar', (c) => { const ch = chatRow(c.p[0]); if (ch.owner_id !== c.user.id) fail(403, 'Только владелец чата'); return saveAvatar('c', ch.id, c.body.data); }, AUTH);
R('DELETE', '/api/chats/(\\d+)/avatar', (c) => { const ch = chatRow(c.p[0]); if (ch.owner_id !== c.user.id) fail(403, 'Только владелец чата'); db.prepare("DELETE FROM avatars WHERE kind='c' AND id=?").run(ch.id); return { av: null }; }, AUTH);


// ---------- ответы, реакции, закрепы ----------
const REACTS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
function enrich(kind, rows, uid) {
  return rows.map((m) => {
    const rs = db.prepare('SELECT emoji, COUNT(*) n, MAX(user_id=?) mine FROM reactions WHERE kind=? AND msg_id=? GROUP BY emoji ORDER BY MIN(rowid)').all(uid, kind, m.id);
    let reply = null;
    if (m.reply_to) { const r = db.prepare(`SELECT x.id, x.text, u.username FROM ${kind === 'd' ? 'messages' : 'chat_messages'} x JOIN users u ON u.id=x.from_id WHERE x.id=?`).get(m.reply_to); if (r) reply = { id: r.id, text: r.text.slice(0, 80), username: r.username }; }
    return { ...m, reactions: rs.map((r) => ({ emoji: r.emoji, n: r.n, mine: !!r.mine })), reply };
  });
}
function msgAccess(kind, id, user) {
  if (kind === 'd') { const m = db.prepare('SELECT * FROM messages WHERE id=?').get(id) || fail(404, 'Сообщение не найдено'); if (m.from_id !== user.id && m.to_id !== user.id) fail(403, 'Нет доступа'); return m; }
  if (kind === 'c') { const m = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(id) || fail(404, 'Сообщение не найдено'); if (!isMember(m.chat_id, user.id)) fail(403, 'Нет доступа'); return m; }
  fail(400, 'Неверный тип сообщения');
}
R('POST', '/api/react', (c) => {
  const kind = c.body.kind, id = +c.body.id, emoji = c.body.emoji;
  if (!REACTS.includes(emoji)) fail(400, 'Такой реакции нет');
  msgAccess(kind, id, c.user);
  const old = db.prepare('SELECT emoji FROM reactions WHERE kind=? AND msg_id=? AND user_id=?').get(kind, id, c.user.id);
  if (old && old.emoji === emoji) db.prepare('DELETE FROM reactions WHERE kind=? AND msg_id=? AND user_id=?').run(kind, id, c.user.id);
  else db.prepare('INSERT OR REPLACE INTO reactions(kind,msg_id,user_id,emoji) VALUES(?,?,?,?)').run(kind, id, c.user.id, emoji);
  return { ok: true };
}, AUTH);
R('POST', '/api/pin', (c) => {
  const kind = c.body.kind, m = msgAccess(kind, +c.body.id, c.user);
  if (kind === 'c') { const ch = chatRow(m.chat_id); if (ch.owner_id !== c.user.id && !['owner', 'admin'].includes(c.user.role)) fail(403, 'Закреплять может владелец чата'); }
  db.prepare(`UPDATE ${kind === 'd' ? 'messages' : 'chat_messages'} SET pinned=? WHERE id=?`).run(c.body.pinned ? 1 : 0, m.id);
  return { ok: true };
}, AUTH);

// ---------- подарки в профиле: скрыть / закрепить ----------
R('PUT', '/api/me/gifts/(\\d+)', (c) => {
  const g = db.prepare('SELECT * FROM user_gifts WHERE id=? AND owner_id=?').get(+c.p[0], c.user.id) || fail(404, 'Подарок не найден');
  if (c.body.hidden !== undefined) db.prepare('UPDATE user_gifts SET hidden=? WHERE id=?').run(c.body.hidden ? 1 : 0, g.id);
  if (c.body.pinned !== undefined) {
    if (c.body.pinned && db.prepare('SELECT COUNT(*) n FROM user_gifts WHERE owner_id=? AND pinned=1').get(c.user.id).n >= 6) fail(409, 'Закрепить можно до 6 подарков');
    db.prepare('UPDATE user_gifts SET pinned=? WHERE id=?').run(c.body.pinned ? 1 : 0, g.id);
  }
  return { ok: true };
}, AUTH);

// ---------- админ-панель (OWNER-панель остаётся отдельно) ----------
R('GET', '/api/admin/users', (c) => { const q = '%' + String(c.query.get('q') || '').trim() + '%'; return db.prepare('SELECT id,username,handle,role,stars,banned FROM users WHERE username LIKE ? OR handle LIKE ? ORDER BY id LIMIT 100').all(q, q); }, ADMIN);
R('POST', '/api/admin/stars', (c) => {
  const u = findUser(c.body), amt = intOr(c.body.amount, NaN);
  if (!Number.isFinite(amt)) fail(400, 'Неверное количество звёзд');
  let next;
  if (c.user.role === 'owner') { if (Math.abs(amt) > 1e9) fail(400, 'Слишком много'); next = c.body.mode === 'set' ? Math.max(0, amt) : Math.max(0, u.stars + amt); }
  else {
    if (u.id === c.user.id) fail(403, 'Админ не может выдавать звёзды себе');
    if (amt < 1 || amt > 100000) fail(400, 'Админ выдаёт от 1 до 100000 звёзд за раз');
    next = u.stars + amt;
  }
  db.prepare('UPDATE users SET stars=? WHERE id=?').run(next, u.id);
  log('★', 'stars', u.username, c.user.username, `${u.stars} → ${next}`);
  return { username: u.username, stars: next };
}, ADMIN);
R('POST', '/api/admin/ban', (c) => {
  const u = findUser(c.body);
  if (u.id === c.user.id) fail(400, 'Нельзя заблокировать себя');
  if (u.role === 'owner') fail(403, 'Владельца заблокировать нельзя');
  if (u.role === 'admin' && c.user.role !== 'owner') fail(403, 'Админа может заблокировать только OWNER');
  const b = c.body.banned ? 1 : 0;
  db.prepare('UPDATE users SET banned=? WHERE id=?').run(b, u.id);
  if (b) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
  log('⛔', b ? 'ban' : 'unban', u.username, c.user.username, String(c.body.reason || '').slice(0, 100) || null);
  return { ok: true, banned: !!b };
}, ADMIN);
R('POST', '/api/owner/role', (c) => {
  const u = findUser(c.body), r = c.body.role;
  if (u.role === 'owner') fail(403, 'Роль владельца менять нельзя');
  if (!['admin', 'user'].includes(r)) fail(400, 'Роль: admin или user');
  db.prepare('UPDATE users SET role=? WHERE id=?').run(r, u.id);
  log('🛡', 'role', u.username, c.user.username, r);
  return { ok: true, role: r };
}, OWNER);

// ---------- seeds (один раз) ----------
{
  const ow = db.prepare("SELECT * FROM users WHERE role='owner' ORDER BY id LIMIT 1").get();
  if (!db.prepare('SELECT 1 FROM gifts LIMIT 1').get()) {
    const G = [['Роза', '🌹', 5, 0, null], ['Сердце', '💖', 10, 0, null], ['Мишка', '🧸', 15, 0, null], ['Торт', '🎂', 25, 0, null], ['Кубок', '🏆', 50, 0, null],
      ['Plush Pepe', 'nft:pepe', 500, 1, 100], ['Statue', 'nft:statue', 1000, 1, 50], ['Golden Crown', 'nft:crown', 2500, 1, 25]];
    for (const [n, a, p, nft, sup] of G) db.prepare('INSERT INTO gifts(name,art,price,nft,supply) VALUES(?,?,?,?,?)').run(n, a, p, nft, sup);
  }
  if (!db.prepare('SELECT 1 FROM chats WHERE system=1').get()) {
    tx(() => {
      const ch = db.prepare("INSERT INTO chats(type,title,descr,owner_id,system,created) VALUES('channel','BizonovGram','Официальный канал BizonovGram',?,1,?)").run(ow.id, now()).lastInsertRowid;
      db.prepare("INSERT INTO chats(type,title,descr,owner_id,system,created) VALUES('group','BG общение','Общий чат BizonovGram',?,1,?)").run(ow.id, now());
      db.prepare('INSERT OR IGNORE INTO members(chat_id,user_id,joined) SELECT c.id,u.id,? FROM chats c, users u WHERE c.system=1').run(now());
      db.prepare('INSERT INTO chat_messages(chat_id,from_id,text,ts) VALUES(?,?,?,?)').run(ch, ow.id, 'Добро пожаловать в BizonovGram! 🎉', now());
    });
  }
  const s0 = db.prepare("SELECT * FROM series WHERE code='+0'").get();
  if (s0 && !db.prepare("SELECT 1 FROM numbers WHERE number='+0'").get()) {
    tx(() => {
      const old = db.prepare('SELECT * FROM numbers WHERE user_id=?').get(ow.id);
      if (old) { db.prepare("UPDATE numbers SET user_id=NULL,status='free',assigned_at=NULL WHERE id=?").run(old.id); log(old.number, 'released', ow.username, 'system', 'выдан +0'); }
      const id = db.prepare("INSERT INTO numbers(series_id,digits,number,rarity,collectible,status,user_id,assigned_at,created) VALUES(?,?,?,'exclusive',1,'assigned',?,?,?)").run(s0.id, '', '+0', ow.id, now(), now()).lastInsertRowid;
      log('+0', 'assigned', ow.username, 'system', 'эксклюзивный номер владельца');
    });
  }
}

// ---------- server ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const send = (res, code, data, headers = {}) => { const b = JSON.stringify(data); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(b); };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) {
    const pub = path.join(__dirname, 'public');
    let f;
    if (url.pathname === '/') f = [...fs.readdirSync(__dirname).filter((n) => /^bgapp\d*\.html$/.test(n)).sort((a, b) => (parseInt(a.replace(/\D/g, '')) || 0) - (parseInt(b.replace(/\D/g, '')) || 0)).reverse().map((n) => path.join(__dirname, n)), path.join(pub, 'index.html'), path.join(__dirname, 'index.html')].find(fs.existsSync);   // index.html в public/ или в корне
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
      const c = { ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(), query: url.searchParams, p: route.re.exec(url.pathname).slice(1), token, secure: req.headers['x-forwarded-proto'] === 'https', body: {} };
      if (raw) { try { c.body = JSON.parse(raw); } catch { fail(400, 'Неверный JSON'); } }
      if (route.role) {
        c.user = token && db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token);
        if (!c.user) fail(401, 'Требуется вход');
        if (c.user.banned) fail(403, 'Аккаунт заблокирован');
        if (route.role === OWNER && c.user.role !== 'owner') fail(403, 'Доступ только для OWNER');
        if (route.role === ADMIN && !['owner', 'admin'].includes(c.user.role)) fail(403, 'Доступ только для администраторов');   // серверная проверка прав
      }
      const out = route.fn(c);
      if (out && out.__raw) { res.writeHead(200, { 'Content-Type': out.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }); return res.end(out.__raw); }
      send(res, 200, out, c.setCookie ? { 'Set-Cookie': c.setCookie } : {});
    } catch (e) {
      if (e && e.status) return send(res, e.status, { error: e.msg });
      if (e && /UNIQUE/.test(String(e.message))) return send(res, 409, { error: 'Конфликт уникальности (номер/пользователь уже занят)' });
      console.error(e); send(res, 500, { error: 'Внутренняя ошибка' });
    }
  });
});
if (require.main === module || process.env.BG_LAUNCHER) server.listen(process.env.PORT || 3000, () => console.log('BizonovGram запущен на порту ' + (process.env.PORT || 3000)));
module.exports = server;
