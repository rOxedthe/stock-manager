import crypto from 'node:crypto';
import express from 'express';
import { HttpError, str, parseId, wrap } from './http.js';
import { requireStaff, requireAdmin } from './auth.js';

const SECRET_KEYS = /pass|secret|token|signature|authorization|cookie|key/i;

/** Remove anything that looks like a credential before it is stored. */
export function redact(value, depth = 0) {
  if (depth > 4 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).slice(0, 40).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1)]),
    );
  }
  return typeof value === 'string' ? value.slice(0, 500) : value;
}

export function createTracker(db) {
  const insertAudit = db.prepare(
    'INSERT INTO audit_log (user_id, user_email, action, entity, entity_id, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertIssue = db.prepare(
    `INSERT INTO issues (fingerprint, kind, severity, message, detail, url, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(fingerprint) DO UPDATE SET
       count = count + 1,
       last_seen = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       status = 'open'`,
  );

  /** Record who did what. Never throws: tracking must not break the action being tracked. */
  function audit(req, action, entity = '', entityId = '', detail = {}, userOverride) {
    try {
      const u = userOverride ?? req?.user;
      insertAudit.run(u?.id ?? null, u?.email ?? '', action, entity, String(entityId), JSON.stringify(redact(detail)), req?.ip ?? '');
    } catch (e) {
      console.error('audit failed', e.message);
    }
  }

  /** Record a problem. Identical problems are counted rather than duplicated. */
  function issue({ kind, severity = 'error', message, detail = '', url = '', userId = null }) {
    try {
      const msg = str(message, 300) || 'Unknown problem';
      const fp = crypto.createHash('sha1').update(`${kind}|${msg}|${str(url, 200)}`).digest('hex');
      upsertIssue.run(fp, kind, severity, msg, str(detail, 4000), str(url, 300), userId);
    } catch (e) {
      console.error('issue tracking failed', e.message);
    }
  }

  /** Log one AI call (feature, tokens, cost). Used by any future AI-powered feature. */
  function aiUsage({ userId = null, feature, model = '', inputTokens = 0, outputTokens = 0, costMicros = 0, ok = true, durationMs = 0 }) {
    db.prepare(
      `INSERT INTO ai_usage (user_id, feature, model, input_tokens, output_tokens, cost_micros, ok, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(userId, str(feature, 60), str(model, 80), inputTokens | 0, outputTokens | 0, costMicros | 0, ok ? 1 : 0, durationMs | 0);
  }

  return { audit, issue, aiUsage };
}

export function trackingRouter({ db, tracker, rateLimiter }) {
  const r = express.Router();

  // Anyone (even signed out) can report a problem; it is rate limited and size capped.
  r.post('/issues/report', rateLimiter, (req, res) => {
    const message = str(req.body?.message, 1000);
    if (!message) throw new HttpError(400, 'Please describe the problem');
    tracker.issue({
      kind: 'user_report', severity: 'warning', message: message.slice(0, 120),
      detail: message, url: str(req.body?.url, 300), userId: req.user?.id ?? null,
    });
    res.status(201).json({ ok: true });
  });

  // Errors caught in the browser (script errors, failed requests).
  r.post('/issues/client', rateLimiter, (req, res) => {
    tracker.issue({
      kind: 'client_error', message: str(req.body?.message, 300) || 'Client error',
      detail: str(req.body?.stack, 2000), url: str(req.body?.url, 300), userId: req.user?.id ?? null,
    });
    res.status(204).end();
  });

  r.use(requireStaff);

  r.get('/issues', (req, res) => {
    const status = req.query.status === 'resolved' ? 'resolved' : req.query.status === 'all' ? null : 'open';
    const rows = db
      .prepare(`SELECT * FROM issues ${status ? 'WHERE status = ?' : ''} ORDER BY last_seen DESC LIMIT 200`)
      .all(...(status ? [status] : []));
    res.json(rows);
  });

  r.patch('/issues/:id', (req, res) => {
    const id = parseId(req.params.id);
    const status = req.body?.status === 'open' ? 'open' : 'resolved';
    const info = db.prepare('UPDATE issues SET status = ? WHERE id = ?').run(status, id);
    if (!info.changes) throw new HttpError(404, 'Issue not found');
    tracker.audit(req, 'issue.' + status, 'issue', id);
    res.json(db.prepare('SELECT * FROM issues WHERE id = ?').get(id));
  });

  r.get('/audit', requireAdmin, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const where = [], params = [];
    if (req.query.entity) { where.push('entity = ?'); params.push(str(req.query.entity, 40)); }
    if (req.query.entity_id) { where.push('entity_id = ?'); params.push(str(req.query.entity_id, 40)); }
    if (req.query.action) { where.push('action LIKE ?'); params.push(str(req.query.action, 40) + '%'); }
    res.json(
      db.prepare(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`)
        .all(...params, limit)
        .map((a) => ({ ...a, detail: safeJson(a.detail) })),
    );
  });

  return r;
}

const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
