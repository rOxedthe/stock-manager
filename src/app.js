import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PHOTO_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
};
const MAX_PHOTO_BYTES = 12 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Validate and normalise item fields. `partial` = PATCH (only fields present). */
function parseItem(body, { partial }) {
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has('name')) {
    out.name = str(body.name, 200);
    if (!out.name) throw new HttpError(400, 'Name is required');
  }
  for (const [k, max] of [['category', 80], ['sku', 80], ['size', 40], ['color', 40], ['notes', 2000]]) {
    if (!partial || has(k)) out[k] = str(body[k], max);
  }
  if (!partial || has('barcode')) {
    out.barcode = str(body.barcode, 64) || null; // empty -> NULL so manual items don't collide
  }
  if (!partial || has('quantity')) {
    const q = body.quantity === undefined || body.quantity === '' ? 0 : Number(body.quantity);
    if (!Number.isInteger(q) || q < 0 || q > 1_000_000) {
      throw new HttpError(400, 'Quantity must be a whole number, 0 or more');
    }
    out.quantity = q;
  }
  return out;
}

export function createApp({ dataDir = path.join(ROOT, 'data') } = {}) {
  const db = openDb(dataDir);
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDir,
      filename: (_req, file, cb) =>
        cb(null, crypto.randomUUID() + (PHOTO_TYPES[file.mimetype] ?? '.bin')),
    }),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) =>
      PHOTO_TYPES[file.mimetype]
        ? cb(null, true)
        : cb(new HttpError(415, 'Photo must be a JPEG, PNG, WebP or HEIC image')),
  });

  const removePhoto = (name) => {
    if (!name) return;
    try {
      fs.rmSync(path.join(uploadDir, path.basename(name)), { force: true });
    } catch (e) {
      console.error('Could not remove photo', name, e.message);
    }
  };

  const getItem = db.prepare('SELECT * FROM items WHERE id = ?');
  const withPhotoUrl = (row) =>
    row && { ...row, photo_url: row.photo ? `/uploads/${row.photo}` : null };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // ---- Items ---------------------------------------------------------------

  app.get('/api/items', (req, res) => {
    const q = str(req.query.q, 100);
    const category = str(req.query.category, 80);
    const where = [];
    const params = [];
    if (q) {
      where.push(`(name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR barcode LIKE ? ESCAPE '\\'
                   OR category LIKE ? ESCAPE '\\' OR color LIKE ? ESCAPE '\\')`);
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(like, like, like, like, like);
    }
    if (category) {
      where.push('category = ? COLLATE NOCASE');
      params.push(category);
    }
    const sql = `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY updated_at DESC, id DESC LIMIT 500`;
    res.json(db.prepare(sql).all(...params).map(withPhotoUrl));
  });

  app.get('/api/categories', (_req, res) => {
    const rows = db
      .prepare("SELECT DISTINCT category FROM items WHERE category <> '' ORDER BY category COLLATE NOCASE")
      .all();
    res.json(rows.map((r) => r.category));
  });

  app.get('/api/items/barcode/:code', (req, res) => {
    const row = db.prepare('SELECT * FROM items WHERE barcode = ?').get(str(req.params.code, 64));
    if (!row) throw new HttpError(404, 'No item with that barcode');
    res.json(withPhotoUrl(row));
  });

  app.get('/api/items/:id', (req, res) => {
    const row = getItem.get(Number(req.params.id));
    if (!row) throw new HttpError(404, 'Item not found');
    const movements = db
      .prepare('SELECT id, delta, reason, created_at FROM stock_movements WHERE item_id = ? ORDER BY id DESC LIMIT 50')
      .all(row.id);
    res.json({ ...withPhotoUrl(row), movements });
  });

  app.post('/api/items', upload.single('photo'), (req, res) => {
    const photo = req.file?.filename ?? null;
    try {
      const f = parseItem(req.body, { partial: false });
      db.exec('BEGIN');
      try {
        const info = db
          .prepare(
            `INSERT INTO items (name, category, sku, barcode, size, color, quantity, notes, photo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(f.name, f.category, f.sku, f.barcode, f.size, f.color, f.quantity, f.notes, photo);
        const id = Number(info.lastInsertRowid);
        if (f.quantity > 0) {
          db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(
            id, f.quantity, 'Initial stock',
          );
        }
        db.exec('COMMIT');
        res.status(201).json(withPhotoUrl(getItem.get(id)));
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } catch (e) {
      removePhoto(photo);
      throw translateDbError(e, db);
    }
  });

  app.patch('/api/items/:id', upload.single('photo'), (req, res) => {
    const newPhoto = req.file?.filename ?? null;
    try {
      const id = Number(req.params.id);
      const existing = getItem.get(id);
      if (!existing) throw new HttpError(404, 'Item not found');
      const f = parseItem(req.body, { partial: true });
      // Quantity changes go through /adjust so they stay in the history.
      delete f.quantity;
      if (newPhoto) f.photo = newPhoto;
      const cols = Object.keys(f);
      if (cols.length) {
        db.prepare(
          `UPDATE items SET ${cols.map((c) => `${c} = ?`).join(', ')},
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
        ).run(...cols.map((c) => f[c]), id);
      }
      if (newPhoto) removePhoto(existing.photo);
      res.json(withPhotoUrl(getItem.get(id)));
    } catch (e) {
      removePhoto(newPhoto);
      throw translateDbError(e, db);
    }
  });

  app.post('/api/items/:id/adjust', (req, res) => {
    const id = Number(req.params.id);
    const delta = Number(req.body?.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) {
      throw new HttpError(400, 'delta must be a non-zero whole number');
    }
    const reason = str(req.body?.reason, 200);
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = getItem.get(id);
      if (!item) throw new HttpError(404, 'Item not found');
      if (item.quantity + delta < 0) {
        throw new HttpError(409, `Only ${item.quantity} in stock`, { quantity: item.quantity });
      }
      db.prepare(
        "UPDATE items SET quantity = quantity + ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      ).run(delta, id);
      db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(id, delta, reason);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json(withPhotoUrl(getItem.get(id)));
  });

  app.delete('/api/items/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = getItem.get(id);
    if (!existing) throw new HttpError(404, 'Item not found');
    db.prepare('DELETE FROM items WHERE id = ?').run(id);
    removePhoto(existing.photo);
    res.status(204).end();
  });

  // ---- Static --------------------------------------------------------------

  app.use(
    '/uploads',
    express.static(uploadDir, {
      index: false,
      maxAge: '30d',
      immutable: true,
      setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
    }),
  );
  app.use('/vendor/zxing', express.static(path.join(ROOT, 'node_modules/@zxing/library/umd')));
  app.use(express.static(path.join(ROOT, 'public')));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // ---- Errors --------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof multer.MulterError) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'Photo is too large (max 12 MB)' : err.message });
    }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  app.locals.close = () => db.close();
  return app;
}

/** Turn SQLite constraint failures into friendly HTTP errors. */
function translateDbError(e, db) {
  if (e instanceof HttpError || e instanceof multer.MulterError) return e;
  if (/UNIQUE constraint failed: items\.barcode/.test(e?.message ?? '')) {
    return new HttpError(409, 'An item with this barcode already exists');
  }
  return e;
}
