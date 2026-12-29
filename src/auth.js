import { permsOf, PERMS } from './perms.js';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import express from 'express';
import { HttpError, wrap, str, parseId, randomToken, sha256, rateLimit } from './http.js';

const scrypt = promisify(crypto.scrypt);
const N = 16384;
const SESSION_DAYS = 14;
const COOKIE = 'sid';

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, n, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: 8, p: 1 });
  return crypto.timingSafeEqual(key, expected);
}

// Compared against when the email is unknown, so response time doesn't reveal which emails exist.
let dummy;
const dummyHash = () => (dummy ??= hashPassword('not-a-real-password'));

function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function checkEmail(email) {
  const e = str(email, 200).toLowerCase();
  if (!EMAIL_RE.test(e)) throw new HttpError(400, 'Enter a valid email address');
  return e;
}

const PLACEHOLDER_DOMAIN = '@staff.invalid';
export function publicUser(u) {
  return u && {
    id: u.id, username: u.username ?? null, email: String(u.email).endsWith(PLACEHOLDER_DOMAIN) ? '' : u.email,
    name: u.name, phone: u.phone, role: u.role, active: !!u.active, perms: permsOf(u),
  };
}

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/i;
export function checkUsername(v) {
  const u = str(v, 30).toLowerCase();
  if (!USERNAME_RE.test(u)) throw new HttpError(400, 'Username: 3-30 letters, numbers, dots, dashes or underscores');
  return u;
}

export async function createUser(db, { email, username, name = '', phone = '', password, role }) {
  if (!['admin', 'staff', 'customer'].includes(role)) throw new HttpError(400, 'Invalid role');
  const uname = username ? checkUsername(username) : null;
  if (role !== 'customer' && !uname && !email) throw new HttpError(400, 'Choose a username');
  // Staff may have no email: a unique placeholder fills the required column and is never shown.
  const e = email ? checkEmail(email) : `${uname}${PLACEHOLDER_DOMAIN}`;
  checkPassword(password);
  try {
    const info = db
      .prepare('INSERT INTO users (email, username, name, phone, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e, uname, str(name, 100), str(phone, 30), await hashPassword(password), role);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE constraint failed: users\.username/.test(err?.message ?? '')) throw new HttpError(409, 'That username is taken');
    if (/UNIQUE constraint failed: users\.email/.test(err?.message ?? '')) {
      throw new HttpError(409, uname && !email ? 'That username is taken' : 'An account with this email already exists');
    }
    throw err;
  }
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setSessionCookie(res, config, token, maxAgeSec) {
  res.append(
    'Set-Cookie',
    `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
      (config.secureCookies ? '; Secure' : ''),
  );
}

/** Attaches req.user when a valid session cookie is present. */
export function attachUser({ db }) {
  const find = db.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND u.active = 1`,
  );
  return (req, _res, next) => {
    const token = readCookie(req, COOKIE);
    req.user = token ? find.get(sha256(token)) ?? null : null;
    next();
  };
}

/** Rejects cross-site state-changing requests (defence in depth on top of SameSite=Lax). */
export function originCheck(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin) {
    let host;
    try { host = new URL(origin).host; } catch { host = null; }
    if (host !== req.headers.host) return next(new HttpError(403, 'Cross-site request blocked'));
  }
  next();
}

export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'Please sign in'));
    if (!roles.includes(req.user.role)) return next(new HttpError(403, 'You do not have permission to do that'));
    next();
  };
}
export const requireStaff = requireRole('admin', 'staff');
export const requireAdmin = requireRole('admin');

export function authRouter({ db, config, audit }) {
  const r = express.Router();
  const loginLimit = rateLimit({
    windowMs: 15 * 60_000, max: 8,
    key: (req) => `${req.ip}|${str(req.body?.username ?? req.body?.email, 200).toLowerCase()}`,
  });
  // Second limit per account, whatever the IP: stops password guessing spread across many devices.
  const accountLimit = rateLimit({
    windowMs: 15 * 60_000, max: 30,
    key: (req) => `acct|${str(req.body?.username ?? req.body?.email, 200).toLowerCase()}`,
  });
  const registerLimit = rateLimit({ windowMs: 60 * 60_000, max: 10 });

  async function startSession(res, userId) {
    const token = randomToken();
    const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, expires);
    setSessionCookie(res, config, token, SESSION_DAYS * 86400);
    // Opportunistic cleanup of expired sessions.
    db.prepare("DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')").run();
  }

  r.post('/login', loginLimit, accountLimit, wrap(async (req, res) => {
    // "email" field accepts a username or an email address.
    const login = str(req.body?.username ?? req.body?.email, 200).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
    const user = db.prepare('SELECT * FROM users WHERE username = ? OR email = ? ORDER BY username IS NULL LIMIT 1').get(login, login);
    const ok = await verifyPassword(password, user?.password_hash ?? await dummyHash());
    if (!user || !ok || !user.active) throw new HttpError(401, 'Wrong username or password');
    loginLimit.clear(req);
    accountLimit.clear(req);
    await startSession(res, user.id);
    audit?.(req, 'auth.login', 'user', user.id, {}, user);
    res.json(publicUser(user));
  }));

  r.post('/logout', (req, res) => {
    const token = readCookie(req, COOKIE);
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    setSessionCookie(res, config, '', 0);
    res.status(204).end();
  });

  r.get('/me', (req, res) => res.json({ user: publicUser(req.user) }));

  // Customer self sign-up (staff/admin accounts are created by an admin).
  r.post('/register', registerLimit, wrap(async (req, res) => {
    const user = await createUser(db, {
      email: req.body?.email, name: req.body?.name, phone: req.body?.phone,
      password: req.body?.password, role: 'customer',
    });
    await startSession(res, user.id);
    res.status(201).json(publicUser(user));
  }));

  r.post('/password', requireRole('admin', 'staff', 'customer'), wrap(async (req, res) => {
    const { current, next } = req.body ?? {};
    if (!(await verifyPassword(String(current ?? ''), req.user.password_hash))) {
      throw new HttpError(403, 'Current password is incorrect');
    }
    checkPassword(next);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), req.user.id);
    // Sign out everywhere else.
    const keep = sha256(readCookie(req, COOKIE) ?? '');
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(req.user.id, keep);
    res.status(204).end();
  }));

  return r;
}

export function usersRouter({ db, audit }) {
  const r = express.Router();
  r.use(requireAdmin);

  r.get('/', (_req, res) => {
    res.json(db.prepare('SELECT * FROM users ORDER BY role, name, id').all().map((u) => ({ ...publicUser(u), created_at: u.created_at })));
  });

  r.post('/', wrap(async (req, res) => {
    const role = req.body?.role === 'admin' ? 'admin' : req.body?.role === 'customer' ? 'customer' : 'staff';
    const user = await createUser(db, { ...req.body, role });
    audit(req, 'user.create', 'user', user.id, { role });
    res.status(201).json(publicUser(user));
  }));

  r.patch('/:id', wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!user) throw new HttpError(404, 'User not found');
    const sets = [], vals = [];
    if (req.body?.perms !== undefined) {
      const p = req.body.perms && typeof req.body.perms === 'object' ? req.body.perms : {};
      sets.push('perms = ?'); vals.push(JSON.stringify(Object.fromEntries(Object.keys(PERMS).filter((k) => typeof p[k] === 'boolean').map((k) => [k, p[k]]))));
    }
    if (req.body?.role !== undefined) {
      if (!['admin', 'staff', 'customer'].includes(req.body.role)) throw new HttpError(400, 'Invalid role');
      sets.push('role = ?'); vals.push(req.body.role);
    }
    if (req.body?.active !== undefined) { sets.push('active = ?'); vals.push(req.body.active ? 1 : 0); }
    if (req.body?.name !== undefined) { sets.push('name = ?'); vals.push(str(req.body.name, 100)); }
    if (req.body?.username !== undefined) {
      const taken = db.prepare('SELECT id FROM users WHERE username = ? AND id <> ?').get(checkUsername(req.body.username), id);
      if (taken) throw new HttpError(409, 'That username is taken');
      sets.push('username = ?'); vals.push(checkUsername(req.body.username));
    }
    if (req.body?.password !== undefined) {
      checkPassword(req.body.password);
      sets.push('password_hash = ?'); vals.push(await hashPassword(req.body.password));
    }
    // Never let the last active admin be removed or demoted.
    const losesAdmin = user.role === 'admin' &&
      ((req.body?.role !== undefined && req.body.role !== 'admin') || req.body?.active === false);
    if (losesAdmin) {
      const { n } = db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND active = 1").get();
      if (n <= 1) throw new HttpError(409, 'There must be at least one active admin');
    }
    if (sets.length) db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    if (req.body?.active === false || req.body?.password !== undefined || req.body?.role !== undefined) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    }
    audit(req, 'user.update', 'user', id, { fields: Object.keys(req.body ?? {}) });
    res.json(publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)));
  }));

  return r;
}
