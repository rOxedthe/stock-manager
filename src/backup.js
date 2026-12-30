// Full backup and restore as one portable text file (one JSON value per line):
//   {"format":"ronin-stock-backup",...}  {"t":"items","r":{...}}  {"p":"<photo name>","d":"<base64>"}  {"end":true,...}
// The same file restores into the online system or into the app running on a shop PC.
import express from 'express';
import { HttpError, tx, wrap } from './http.js';
import { requireAdmin } from './auth.js';
import { imageExt } from './sheet.js';
import { SCHEMA_VERSION } from './schema.js';

const FORMAT = 'ronin-stock-backup';
const PHOTO_NAME = /^[\w-]{8,64}\.(jpg|png|webp|heic|heif)$/;

/** Parents before children. Sessions are left out on purpose: everyone signs in again after a restore. */
export const TABLES = [
  'users', 'categories', 'products', 'items', 'item_prices', 'orders', 'order_items', 'payments', 'shipments', 'shipment_events',
  'customers', 'sales', 'sale_items', 'cash_closes', 'counts', 'count_lines',
  'suppliers', 'deliveries', 'delivery_items', 'returns', 'return_items', 'customer_ledger', 'gift_cards', 'expenses', 'supplier_payments',
  'item_photos', 'discount_codes', 'settings', 'stock_movements', 'audit_log', 'issues', 'ai_usage',
];
const columnsOf = (db, t) => db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all().map((r) => r.name);

/** The whole backup as one string (same format as the download), for the automatic second copy. */
export function buildBackup({ db, photos }) {
  const lines = [JSON.stringify({ format: FORMAT, version: SCHEMA_VERSION, created_at: new Date().toISOString() })];
  let rows = 0, n = 0;
  for (const t of TABLES) for (const row of db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()) { lines.push(JSON.stringify({ t, r: row })); rows++; }
  for (const p of photos.names()) { const buf = photos.get(p); if (buf) { lines.push(JSON.stringify({ p, d: Buffer.from(buf).toString('base64') })); n++; } }
  lines.push(JSON.stringify({ end: true, rows, photos: n }));
  return lines.join('\n') + '\n';
}

export function backupRouter({ db, photos, audit, beforeRestore, onChange }) {
  const r = express.Router();
  r.use(requireAdmin);

  r.get('/', wrap(async (req, res) => {
    const day = new Date().toISOString();
    audit(req, 'backup.download', 'db', '', {});
    // All rows are read in one go (nothing can change in between), photos follow one at a time.
    const lines = [JSON.stringify({ format: FORMAT, version: SCHEMA_VERSION, created_at: day })];
    let rows = 0;
    for (const t of TABLES) for (const row of db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()) { lines.push(JSON.stringify({ t, r: row })); rows++; }
    const names = photos.names();
    res.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': `attachment; filename="ronin-stock-backup-${day.slice(0, 16).replace(/[:T]/g, '-')}.jsonl"`,
    });
    let open = true;
    res.on('close', () => { open = false; });
    const write = async (s) => { if (!res.write(s)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); }); };
    await write(lines.join('\n') + '\n');
    let n = 0;
    for (const p of names) {
      if (!open) return;
      const buf = photos.get(p);
      if (buf) { await write(JSON.stringify({ p, d: Buffer.from(buf).toString('base64') }) + '\n'); n++; }
    }
    res.end(JSON.stringify({ end: true, rows, photos: n }) + '\n');
  }));

  // Restore, step 1: photos, one request each. Names are unique, so existing data is never touched.
  r.get('/photos', (_req, res) => res.json(photos.names()));
  r.put('/photos/:name', express.raw({ type: () => true, limit: '40mb' }), (req, res) => {
    if (!PHOTO_NAME.test(req.params.name) || !Buffer.isBuffer(req.body) || !imageExt(req.body)) throw new HttpError(400, 'Not a valid photo in this backup');
    photos.put(req.params.name, req.body);
    res.status(204).end();
  });

  // Step 2: every table, replaced in one transaction: it all succeeds or nothing changes.
  r.post('/restore', express.text({ type: () => true, limit: '60mb' }), wrap(async (req, res) => {
    let rows;
    try { rows = String(req.body).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch { throw new HttpError(400, 'The backup file is damaged'); }
    const head = rows.shift(), end = rows.pop();
    if (head?.format !== FORMAT) throw new HttpError(400, 'This is not a Ronin stock backup file');
    if (head.version > SCHEMA_VERSION) throw new HttpError(400, 'This backup is from a newer version of the app. Update the app first.');
    if (end?.end !== true || end.rows !== rows.length) throw new HttpError(400, 'The backup file is incomplete');
    const byTable = new Map(TABLES.map((t) => [t, []]));
    for (const x of rows) {
      if (!byTable.has(x?.t) || typeof x.r !== 'object' || !x.r) throw new HttpError(400, 'The backup file is damaged');
      byTable.get(x.t).push(x.r);
    }
    if (!byTable.get('users').some((u) => u.role === 'admin' && u.active)) throw new HttpError(400, 'This backup has no active admin account');

    const saved = await beforeRestore?.();
    try {
      tx(db, () => {
        db.exec('PRAGMA defer_foreign_keys = ON');
        db.exec('DELETE FROM sessions');
        for (const t of [...TABLES].reverse()) db.exec(`DELETE FROM ${t}`);
        for (const t of TABLES) {
          const known = columnsOf(db, t);
          for (const row of byTable.get(t)) {
            const cols = known.filter((c) => row[c] !== undefined);
            db.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
          }
        }
      });
    } catch (e) {
      console.error('restore failed', e);
      throw new HttpError(400, 'Restore failed, nothing was changed: ' + e.message);
    }
    audit(req, 'backup.restore', 'db', '', { from: head.created_at, rows: rows.length, before: saved ?? '' }, { id: null, email: req.user.email });
    onChange?.();
    res.json({ ok: true, items: byTable.get('items').length, orders: byTable.get('orders').length, created_at: head.created_at });
  }));

  return r;
}
