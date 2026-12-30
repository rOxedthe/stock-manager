// Settings (admins) and the daily jobs: low-stock alert by Telegram, second backup to Supabase.
import express from 'express';
import { requireAdmin } from './auth.js';
import { HttpError, str, wrap } from './http.js';

const OFFSET_MIN = Number(globalThis.process?.env?.TZ_OFFSET_MINUTES ?? 345); // Nepal
const localNow = () => new Date(Date.now() + OFFSET_MIN * 60_000);
const SECRET = new Set(['telegram_token', 'supabase_key']);
export const SETTING_KEYS = ['telegram_token', 'telegram_chat', 'alert_hour', 'alerts_on', 'supabase_url', 'supabase_key', 'supabase_bucket', 'supabase_on',
  'loyalty_on', 'loyalty_per', 'loyalty_value', 'date_style'];

export function settingsStore(db) {
  const get = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? '';
  const set = (k, v) => db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(k, String(v));
  return { get, set };
}

export function reorderList(db) {
  return db.prepare(
    `SELECT name, size, color, quantity, reorder_level FROM items
     WHERE active = 1 AND (quantity <= 0 OR (reorder_level > 0 AND quantity <= reorder_level)) ORDER BY quantity, name`,
  ).all();
}

export function alertText(db) {
  const rows = reorderList(db);
  if (!rows.length) return null;
  const out = rows.filter((r) => r.quantity <= 0), low = rows.filter((r) => r.quantity > 0);
  const name = (r) => [r.name, [r.size, r.color].filter(Boolean).join(' / ')].filter(Boolean).join(' ');
  return [`Ronin stock alert: ${rows.length} item${rows.length === 1 ? '' : 's'} to reorder`,
    ...(out.length ? ['', 'OUT OF STOCK:', ...out.map((r) => `- ${name(r)}`)] : []),
    ...(low.length ? ['', 'Running low:', ...low.map((r) => `- ${name(r)}: ${r.quantity} left (low at ${r.reorder_level})`)] : []),
  ].join('\n').slice(0, 3900);
}

async function sendTelegram(fetchFn, token, chat, text) {
  const r = await fetchFn(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.description || `Telegram said ${r.status}`);
}

export function makeJobs({ db, fetchFn, makeBackup }) {
  const s = settingsStore(db);
  const log = (k, v) => s.set(k, v);
  async function alertNow() {
    const token = s.get('telegram_token'), chat = s.get('telegram_chat');
    if (!token || !chat) throw new HttpError(400, 'Add the Telegram bot code and chat number first');
    const text = alertText(db) ?? 'Ronin stock alert: nothing to reorder today.';
    await sendTelegram(fetchFn, token, chat, text);
    log('alert_last_sent', new Date().toISOString());
    return text;
  }
  async function backupNow() {
    const url = s.get('supabase_url').replace(/\/+$/, ''), key = s.get('supabase_key'), bucket = s.get('supabase_bucket') || 'ronin-backups';
    if (!url || !key) throw new HttpError(400, 'Add the Supabase project address and key first');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) throw new HttpError(400, 'The Supabase address looks like https://xxxx.supabase.co');
    const body = await makeBackup();
    const name = `ronin-${localNow().toISOString().slice(0, 10)}.jsonl`;
    const r = await fetchFn(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${name}`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, apikey: key, 'Content-Type': 'application/x-ndjson', 'x-upsert': 'true' }, body,
    });
    if (!r.ok) throw new Error(`Supabase said ${r.status}: ${(await r.text()).slice(0, 200)}`);
    log('supabase_last', new Date().toISOString()); log('supabase_last_name', name); log('supabase_last_error', '');
    return { name, bytes: body.length };
  }
  // Runs every few minutes (with the order sweep); each job fires once a day after its hour.
  async function daily() {
    const now = localNow(), day = now.toISOString().slice(0, 10), hour = now.getUTCHours();
    const alertHour = Number(s.get('alert_hour') || 9);
    if (s.get('alerts_on') === '1' && hour >= alertHour && s.get('alert_last_day') !== day) {
      log('alert_last_day', day);
      try { if (alertText(db)) await alertNow(); } catch (e) { log('alert_last_error', `${new Date().toISOString()} ${e.message}`); }
    }
    if (s.get('supabase_on') === '1' && hour >= 2 && s.get('supabase_last_day') !== day) {
      log('supabase_last_day', day);
      try { await backupNow(); } catch (e) { log('supabase_last_error', `${new Date().toISOString()} ${e.message}`); }
    }
  }
  return { alertNow, backupNow, daily, settings: s };
}

export function settingsRouter({ jobs, audit }) {
  const r = express.Router();
  r.use(requireAdmin);
  const s = jobs.settings;
  const view = () => ({
    ...Object.fromEntries(SETTING_KEYS.map((k) => [k, SECRET.has(k) ? (s.get(k) ? 'saved' : '') : s.get(k)])),
    alert_last_sent: s.get('alert_last_sent'), alert_last_error: s.get('alert_last_error'),
    supabase_last: s.get('supabase_last'), supabase_last_name: s.get('supabase_last_name'), supabase_last_error: s.get('supabase_last_error'),
  });
  r.get('/', (_req, res) => res.json(view()));
  r.put('/', (req, res) => {
    const changed = [];
    for (const k of SETTING_KEYS) {
      if (req.body?.[k] === undefined) continue;
      const v = str(String(req.body[k]), 500);
      if (SECRET.has(k) && (v === 'saved' || v === '')) continue; // empty / unchanged secret keeps the old one
      s.set(k, v); changed.push(k);
    }
    if (req.body?.clear) for (const k of [].concat(req.body.clear)) if (SECRET.has(k)) { s.set(k, ''); changed.push(k); }
    audit(req, 'settings.update', 'settings', '', { keys: changed });
    res.json(view());
  });
  r.post('/test-alert', wrap(async (req, res) => {
    try { res.json({ ok: true, text: await jobs.alertNow() }); } catch (e) { throw e instanceof HttpError ? e : new HttpError(502, `Could not send: ${e.message}`); }
  }));
  r.post('/backup-now', wrap(async (req, res) => {
    try { const out = await jobs.backupNow(); audit(req, 'backup.supabase', 'backup', '', out); res.json({ ok: true, ...out }); }
    catch (e) { throw e instanceof HttpError ? e : new HttpError(502, `Backup failed: ${e.message}`); }
  }));
  return r;
}
