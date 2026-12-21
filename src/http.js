import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Express 4 doesn't catch rejected promises from async handlers. */
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function parseId(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'Not found');
  return n;
}

/** Synchronous SQLite transaction. The callback must not await. */
export function tx(db, fn) {
  if (db.runTransaction) return db.runTransaction(fn); // Cloudflare: BEGIN/COMMIT are not allowed as SQL
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Tiny in-memory fixed-window rate limiter (per process). */
export function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  let nextSweep = 0;
  const sweep = (now) => {
    if (now < nextSweep) return;
    nextSweep = now + windowMs;
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  };
  const mw = (req, _res, next) => {
    const k = key(req);
    const now = Date.now();
    sweep(now);
    let h = hits.get(k);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(k, h); }
    if (++h.n > max) return next(new HttpError(429, 'Too many attempts. Please wait a few minutes.'));
    next();
  };
  mw.clear = (req) => hits.delete(key(req));
  return mw;
}
