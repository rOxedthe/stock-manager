import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, closeDb, backupDb } from './db.js';
import { EventEmitter } from 'node:events';
import { loadConfig } from './config.js';
import { HttpError, str, parseId, wrap, rateLimit } from './http.js';
import { toMinor, toMajor } from './money.js';
import { readXlsx, readDelimited, toRecords, imageExt } from './sheet.js';
import { attachUser, originCheck, requireStaff, authRouter, usersRouter } from './auth.js';
import { createTracker, trackingRouter } from './tracking.js';
import { buildProviders } from './payments/providers.js';
import { createPaymentService } from './payments/index.js';
import { createShipmentService } from './shipments.js';
import { cancelOrder, sweepExpired } from './orders.js';
import { shopRouter } from './routes/shop.js';
import { ordersRouter, paymentsRouter, shipmentsRouter, productsRouter, reportsRouter } from './routes/admin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PHOTO_TYPES = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif',
};
const MAX_PHOTO_BYTES = 12 * 1024 * 1024;

const flag = (v) => !(v === false || v === 'false' || v === '0' || v === 0);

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
  if (!partial || has('barcode')) out.barcode = str(body.barcode, 64) || null;
  if (!partial || has('quantity')) {
    const q = body.quantity === undefined || body.quantity === '' ? 0 : Number(body.quantity);
    if (!Number.isInteger(q) || q < 0 || q > 1_000_000) throw new HttpError(400, 'Quantity must be a whole number, 0 or more');
    out.quantity = q;
  }
  if (has('active')) out.active = flag(body.active) ? 1 : 0;
  if (has('reorder_level') && body.reorder_level !== '') {
    const r = Number(body.reorder_level);
    if (!Number.isInteger(r) || r < 0 || r > 1_000_000) throw new HttpError(400, 'Low-stock level must be a whole number, 0 or more');
    out.reorder_level = r;
  }
  if (has('product_id') && body.product_id !== '' && body.product_id !== null) {
    const pid = Number(body.product_id);
    if (!Number.isInteger(pid) || pid < 1) throw new HttpError(400, 'Invalid product');
    out.product_id = pid;
  }
  return out;
}

/** Optional retry id sent by the app; letters, digits, dashes only. */
function clientRef(v) {
  const r = typeof v === 'string' ? v.trim() : '';
  if (!r) return null;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(r)) throw new HttpError(400, 'Invalid client_ref');
  return r;
}

export function createApp({ dataDir = path.join(ROOT, 'data'), config = loadConfig(), fetchFn = fetch } = {}) {
  const db = openDb(dataDir);
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const tracker = createTracker(db);
  const providers = buildProviders(config, fetchFn);
  const ctx = { db, config, providers, tracker, fetch: fetchFn };
  ctx.payments = createPaymentService(ctx);
  ctx.shipments = createShipmentService(ctx);
  ctx.cancelOrder = (id, opts) => cancelOrder(ctx, id, opts);

  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDir,
      filename: (_req, file, cb) => cb(null, crypto.randomUUID() + (PHOTO_TYPES[file.mimetype] ?? '.bin')),
    }),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) =>
      PHOTO_TYPES[file.mimetype] ? cb(null, true) : cb(new HttpError(415, 'Photo must be a JPEG, PNG, WebP or HEIC image')),
  });

  // The browser's claimed type is not trusted: check the file's first bytes really are an image.
  const isRealImage = (file) => {
    const fd = fs.openSync(file.path, 'r');
    const b = Buffer.alloc(12);
    try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
    return (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||                    // JPEG
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || // PNG
      (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') ||  // WebP
      b.toString('ascii', 4, 8) === 'ftyp';                                            // HEIC/HEIF
  };
  const checkUpload = (req) => {
    if (req.file && !isRealImage(req.file)) {
      fs.rmSync(req.file.path, { force: true });
      throw new HttpError(415, 'That file is not a real photo (JPEG, PNG, WebP or HEIC)');
    }
  };

  const removePhoto = (name) => {
    if (!name) return;
    try { fs.rmSync(path.join(uploadDir, path.basename(name)), { force: true }); }
    catch (e) { console.error('Could not remove photo', name, e.message); }
  };

  const getItem = db.prepare('SELECT * FROM items WHERE id = ?');
  const present = (rows) => {
    const list = Array.isArray(rows) ? rows : [rows];
    const ids = list.map((r) => r.id);
    const prices = new Map();
    if (ids.length) {
      const q = db.prepare(`SELECT item_id, currency, amount FROM item_prices WHERE item_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
      for (const p of q) {
        if (!prices.has(p.item_id)) prices.set(p.item_id, {});
        prices.get(p.item_id)[p.currency] = toMajor(p.amount);
      }
    }
    const out = list.map((row) => ({ ...row, active: !!row.active, photo_url: row.photo ? `/uploads/${row.photo}` : null, prices: prices.get(row.id) ?? {} }));
    return Array.isArray(rows) ? out : out[0];
  };

  /** Replace an item's price list. Input is in major units, e.g. {"NPR": 2500, "USD": 20}. Blank removes. */
  function parsePrices(raw) {
    let obj = raw;
    if (typeof raw === 'string') {
      try { obj = JSON.parse(raw); } catch { throw new HttpError(400, 'prices must be JSON'); }
    }
    if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) throw new HttpError(400, 'prices must be an object');
    const rows = [];
    for (const [cur, val] of Object.entries(obj)) {
      if (!config.currencies.includes(cur)) throw new HttpError(400, `Unsupported currency ${cur}`);
      if (val === null || val === '') continue;
      rows.push([cur, toMinor(val)]);
    }
    return rows;
  }
  const writePrices = (itemId, rows) => {
    db.prepare('DELETE FROM item_prices WHERE item_id = ?').run(itemId);
    for (const [cur, amt] of rows) db.prepare('INSERT INTO item_prices (item_id, currency, amount) VALUES (?, ?, ?)').run(itemId, cur, amt);
  };

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    // Private data (stock, orders, accounts) must never be stored by browsers or proxies.
    if (_req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
    );
    next();
  });
  // Behind the Cloudflare Worker: trust its client-IP header only when it proves itself with the shared
  // secret, and refuse tunnel traffic that skipped the Worker. Plain local/LAN requests are unaffected.
  app.use((req, _res, next) => {
    const viaCloudflare = !!(req.headers['cf-ray'] || req.headers['cf-connecting-ip']);
    const proven = config.proxySecret && req.headers['x-proxy-secret'] === config.proxySecret;
    if (proven) {
      const ip = String(req.headers['x-client-ip'] || '').slice(0, 64);
      if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
      req.headers.host = String(req.headers['x-forwarded-host'] || req.headers.host);
    } else if (config.proxySecret && viaCloudflare) {
      return next(new HttpError(403, 'Use the official address'));
    }
    next();
  });
  app.use(express.json({
    limit: '100kb',
    verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/shipments/webhook')) req.rawBody = buf; },
  }));
  app.use(originCheck);
  app.use(attachUser(ctx));

  const audit = tracker.audit;
  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // ---- Live updates: every successful write tells open staff screens to refresh ----
  const bus = new EventEmitter();
  bus.setMaxListeners(500);
  ctx.bus = bus;
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET') {
      res.on('finish', () => {
        if (res.statusCode < 400) bus.emit('change', { what: req.path.split('/')[1] || 'data', at: new Date().toISOString() });
      });
    }
    next();
  });
  app.get('/api/events', requireStaff, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const send = (e) => res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    bus.on('change', send);
    req.on('close', () => { clearInterval(ping); bus.off('change', send); });
  });

  // Admin: download a consistent copy of the whole database.
  app.get('/api/backup', requireStaff, (req, res, next) => {
    if (req.user.role !== 'admin') return next(new HttpError(403, 'Admins only'));
    const file = backupDb(db, dataDir, 'download', 1000);
    audit(req, 'backup.download', 'db', '', {});
    res.download(file, path.basename(file), () => fs.rmSync(file, { force: true }));
  });

  app.use('/api/auth', authRouter({ db, config, audit }));
  app.use('/api/users', usersRouter({ db, audit }));
  app.use('/api/shop', shopRouter(ctx));
  app.use('/api/orders', ordersRouter(ctx));
  app.use('/api/payments', paymentsRouter(ctx));
  app.use('/api/shipments', shipmentsRouter(ctx));
  app.use('/api/products', productsRouter(ctx));
  app.use('/api/reports', reportsRouter(ctx));
  app.use('/api/tracking', trackingRouter({ db, tracker, rateLimiter: rateLimit({ windowMs: 60_000, max: 30 }) }));

  // ---- Stock items (staff only) ---------------------------------------------
  const stock = express.Router();
  stock.use(requireStaff);

  stock.get('/items', (req, res) => {
    const q = str(req.query.q, 100);
    const category = str(req.query.category, 80);
    const where = [], params = [];
    if (q) {
      where.push(`(name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR barcode LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR color LIKE ? ESCAPE '\\')`);
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(like, like, like, like, like);
    }
    if (category) { where.push('category = ? COLLATE NOCASE'); params.push(category); }
    const sql = `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC, id DESC LIMIT 500`;
    res.json(present(db.prepare(sql).all(...params)));
  });

  stock.get('/categories', (_req, res) => {
    res.json(db.prepare("SELECT DISTINCT category FROM items WHERE category <> '' ORDER BY category COLLATE NOCASE").all().map((r) => r.category));
  });

  stock.get('/items/barcode/:code', (req, res) => {
    const row = db.prepare('SELECT * FROM items WHERE barcode = ?').get(str(req.params.code, 64));
    if (!row) throw new HttpError(404, 'No item with that barcode');
    res.json(present(row));
  });

  stock.get('/items/:id', (req, res) => {
    const row = getItem.get(parseId(req.params.id));
    if (!row) throw new HttpError(404, 'Item not found');
    const movements = db.prepare('SELECT id, delta, reason, created_at FROM stock_movements WHERE item_id = ? ORDER BY id DESC LIMIT 50').all(row.id);
    // Every size/colour of the same product, so the app can show and manage them together.
    const variants = row.product_id
      ? db.prepare('SELECT id, size, color, quantity, active FROM items WHERE product_id = ? ORDER BY size, color, id').all(row.product_id)
      : [];
    res.json({ ...present(row), movements, variants: variants.map((v) => ({ ...v, active: !!v.active })) });
  });

  stock.post('/items', upload.single('photo'), (req, res) => {
    checkUpload(req);
    const photo = req.file?.filename ?? null;
    try {
      const f = parseItem(req.body, { partial: false });
      const prices = req.body.prices !== undefined ? parsePrices(req.body.prices) : [];
      const ref = clientRef(req.body.client_ref);
      db.exec('BEGIN IMMEDIATE');
      try {
        // Same request sent twice (retry after a dropped connection): return the first item.
        const dup = ref && db.prepare('SELECT * FROM items WHERE client_ref = ?').get(ref);
        if (dup) {
          db.exec('ROLLBACK');
          removePhoto(photo);
          return res.status(200).json(present(dup));
        }
        let productId = f.product_id;
        if (productId && !db.prepare('SELECT 1 FROM products WHERE id = ?').get(productId)) throw new HttpError(400, 'Product not found');
        if (!productId) {
          productId = Number(db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)').run(f.name, f.category, f.notes).lastInsertRowid);
        }
        const info = db.prepare(
          `INSERT INTO items (name, category, sku, barcode, size, color, quantity, notes, photo, product_id, active, reorder_level, client_ref)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(f.name, f.category, f.sku, f.barcode, f.size, f.color, f.quantity, f.notes, photo, productId, f.active ?? 1, f.reorder_level ?? 0, ref);
        const id = Number(info.lastInsertRowid);
        if (f.quantity > 0) db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(id, f.quantity, 'Initial stock');
        writePrices(id, prices);
        db.exec('COMMIT');
        audit(req, 'item.create', 'item', id, { name: f.name, quantity: f.quantity });
        res.status(201).json(present(getItem.get(id)));
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } catch (e) {
      removePhoto(photo);
      throw translateDbError(e);
    }
  });

  stock.patch('/items/:id', upload.single('photo'), (req, res) => {
    checkUpload(req);
    const newPhoto = req.file?.filename ?? null;
    try {
      const id = parseId(req.params.id);
      const existing = getItem.get(id);
      if (!existing) throw new HttpError(404, 'Item not found');
      const f = parseItem(req.body, { partial: true });
      delete f.quantity; // quantity changes go through /adjust so history stays accurate
      if (f.product_id && !db.prepare('SELECT 1 FROM products WHERE id = ?').get(f.product_id)) throw new HttpError(400, 'Product not found');
      const prices = req.body.prices !== undefined ? parsePrices(req.body.prices) : null;
      if (newPhoto) f.photo = newPhoto;
      const cols = Object.keys(f);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (cols.length) {
          db.prepare(`UPDATE items SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
            .run(...cols.map((c) => f[c]), id);
        }
        if (prices) writePrices(id, prices);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      if (newPhoto) removePhoto(existing.photo);
      audit(req, 'item.update', 'item', id, { fields: Object.keys(req.body ?? {}) });
      res.json(present(getItem.get(id)));
    } catch (e) {
      removePhoto(newPhoto);
      throw translateDbError(e);
    }
  });

  stock.put('/items/:id/prices', (req, res) => {
    const id = parseId(req.params.id);
    if (!getItem.get(id)) throw new HttpError(404, 'Item not found');
    const rows = parsePrices(req.body?.prices);
    db.exec('BEGIN IMMEDIATE');
    try { writePrices(id, rows); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    audit(req, 'item.prices', 'item', id, { prices: req.body?.prices });
    res.json(present(getItem.get(id)));
  });

  stock.post('/items/:id/adjust', (req, res) => {
    const id = parseId(req.params.id);
    const delta = Number(req.body?.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) throw new HttpError(400, 'delta must be a non-zero whole number');
    const reason = str(req.body?.reason, 200);
    const ref = clientRef(req.body?.client_ref);
    db.exec('BEGIN IMMEDIATE');
    try {
      // A retried +/- (same client_ref) is applied once only.
      if (ref && db.prepare('SELECT 1 FROM stock_movements WHERE client_ref = ?').get(ref)) {
        db.exec('ROLLBACK');
        return res.json(present(getItem.get(id)));
      }
      const item = getItem.get(id);
      if (!item) throw new HttpError(404, 'Item not found');
      if (item.quantity + delta < 0) throw new HttpError(409, `Only ${item.quantity} in stock`, { quantity: item.quantity });
      db.prepare("UPDATE items SET quantity = quantity + ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(delta, id);
      db.prepare('INSERT INTO stock_movements (item_id, delta, reason, client_ref) VALUES (?, ?, ?, ?)').run(id, delta, reason, ref);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    audit(req, 'stock.adjust', 'item', id, { delta, reason });
    res.json(present(getItem.get(id)));
  });

  stock.delete('/items/:id', (req, res) => {
    const id = parseId(req.params.id);
    const existing = getItem.get(id);
    if (!existing) throw new HttpError(404, 'Item not found');
    const open = db.prepare(
      `SELECT o.number FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE oi.item_id = ? AND o.status IN ('pending','confirmed','packed','shipped') LIMIT 1`,
    ).get(id);
    if (open) throw new HttpError(409, `This item is on open order ${open.number}. Finish or cancel that order first, or hide the item from the shop instead.`);
    db.prepare('DELETE FROM items WHERE id = ?').run(id);
    removePhoto(existing.photo);
    audit(req, 'item.delete', 'item', id, { name: existing.name });
    res.status(204).end();
  });

  // Delete a whole product: every size/colour of it, in one transaction.
  stock.delete('/products/:id', (req, res) => {
    const id = parseId(req.params.id);
    const items = db.prepare('SELECT * FROM items WHERE product_id = ?').all(id);
    if (!items.length && !db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) throw new HttpError(404, 'Product not found');
    const open = db.prepare(
      `SELECT o.number FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN items i ON i.id = oi.item_id
       WHERE i.product_id = ? AND o.status IN ('pending','confirmed','packed','shipped') LIMIT 1`,
    ).get(id);
    if (open) throw new HttpError(409, `This product is on open order ${open.number}. Finish or cancel that order first, or hide it from the shop instead.`);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM items WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    for (const it of items) removePhoto(it.photo);
    audit(req, 'product.delete', 'product', id, { items: items.length, name: items[0]?.name });
    res.status(204).end();
  });

  // ---------- Import a stock list from Excel / CSV / a pasted table, with or without photos ----------
  const importTmp = path.join(dataDir, 'tmp-import');
  fs.mkdirSync(importTmp, { recursive: true });
  const importUpload = multer({
    storage: multer.diskStorage({ destination: importTmp, filename: (_q, _f, cb) => cb(null, crypto.randomUUID()) }),
    limits: { fileSize: 40 * 1024 * 1024, files: 501, fieldSize: 8 * 1024 * 1024 },
    fileFilter: (_q, file, cb) => cb(null, file.fieldname === 'file' || (file.fieldname === 'photos' && file.mimetype.startsWith('image/'))),
  });
  const yesNo = (v) => {
    const s = String(v ?? '').trim().toLowerCase();
    if (s === '') return 1;
    if (['yes', 'y', 'true', '1', 'on', 'show'].includes(s)) return 1;
    if (['no', 'n', 'false', '0', 'off', 'hide', 'hidden'].includes(s)) return 0;
    throw new HttpError(400, `"In shop" must be yes or no, not "${v}"`);
  };
  const cleanNum = (v, label) => {
    const s = String(v ?? '').trim();
    if (s === '') return '';
    const c = s.replace(/[^0-9.\-]/g, '');
    if (c === '' || Number.isNaN(Number(c))) throw new HttpError(400, `${label} "${s}" is not a number`);
    return c;
  };
  const stem = (n) => String(n ?? '').toLowerCase().trim().replace(/\.[a-z0-9]{2,5}$/, '');

  stock.post('/import', importUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'photos', maxCount: 500 }]), (req, res) => {
    const tmpFiles = [...(req.files?.file ?? []), ...(req.files?.photos ?? [])];
    const written = [];
    try {
      const dry = req.body.dry === '1' || req.body.dry === 'true';
      // 1. Read the sheet.
      let sheet;
      const f = req.files?.file?.[0];
      if (f) {
        const buf = fs.readFileSync(f.path);
        if (buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw new HttpError(400, 'This is an old .xls file. In Excel choose File > Save As > Excel Workbook (.xlsx), then import that.');
        sheet = buf[0] === 0x50 && buf[1] === 0x4b ? readXlsx(buf) : readDelimited(buf.toString('utf8'));
      } else if (typeof req.body.text === 'string' && req.body.text.trim()) {
        sheet = readDelimited(req.body.text);
      } else throw new HttpError(400, 'Choose an Excel / CSV file, or paste the table');
      const { records, columns } = toRecords(sheet);

      // 2. Photos chosen alongside: matched by the Photo column, else SKU, else barcode.
      const photoFiles = new Map();
      if (dry) {
        let names = [];
        try { names = JSON.parse(req.body.photo_names || '[]'); } catch { /* ignore */ }
        for (const n of Array.isArray(names) ? names.slice(0, 500) : []) photoFiles.set(stem(n), { name: String(n) });
      } else {
        for (const p of req.files?.photos ?? []) if (isRealImage(p)) photoFiles.set(stem(p.originalname), p);
      }
      const findPhoto = (r) => [r.photo, r.sku, r.barcode].map(stem).filter(Boolean).map((k) => photoFiles.get(k)).find(Boolean);

      // 3. Check every row.
      const seen = new Map(), seenBarcodes = new Map();
      const exists = db.prepare('SELECT id FROM items WHERE lower(name) = lower(?) AND lower(size) = lower(?) AND lower(color) = lower(?)');
      const barcodeTaken = db.prepare('SELECT 1 FROM items WHERE barcode = ?');
      const results = records.map((r) => {
        const out = { row: r.row, name: r.name ?? '', size: r.size ?? '', color: r.color ?? '', quantity: 0, price: '', photo: '', status: 'new', message: '' };
        try {
          const item = parseItem({
            name: r.name, category: r.category, size: r.size, color: r.color, sku: r.sku, barcode: r.barcode, notes: r.notes,
            quantity: cleanNum(r.quantity, 'Quantity'), reorder_level: cleanNum(r.reorder_level, 'Low stock level'),
          }, { partial: false });
          item.active = yesNo(r.active);
          const prices = {};
          for (const c of config.currencies) if (r[c]) prices[c] = cleanNum(r[c], `Price ${c}`);
          out.prices = parsePrices(prices);
          out.price = prices.NPR ?? '';
          Object.assign(out, { name: item.name, size: item.size, color: item.color, quantity: item.quantity, item });
          const key = `${item.name.toLowerCase()}|${item.size.toLowerCase()}|${item.color.toLowerCase()}`;
          if (seen.has(key)) throw new HttpError(400, `Same name, size and colour as row ${seen.get(key)}`);
          seen.set(key, r.row);
          if (item.barcode) {
            if (seenBarcodes.has(item.barcode)) throw new HttpError(400, `Barcode also used on row ${seenBarcodes.get(item.barcode)}`);
            seenBarcodes.set(item.barcode, r.row);
          }
          if (exists.get(item.name, item.size, item.color)) { out.status = 'exists'; out.message = 'Already in stock: skipped'; return out; }
          if (item.barcode && barcodeTaken.get(item.barcode)) throw new HttpError(400, 'Another item already has this barcode');
          if (r.image) out.imageBuf = r.image;
          else if (findPhoto(r)) out.photoFile = findPhoto(r);
          out.photo = r.image ? (imageExt(r.image) ? 'in sheet' : 'unsupported picture type') : out.photoFile ? (out.photoFile.originalname ?? out.photoFile.name) : (r.photo ? `not found: ${r.photo}` : '');
        } catch (e) {
          out.status = 'error';
          out.message = e instanceof HttpError ? e.message : 'Could not read this row';
        }
        return out;
      });
      const summary = {
        rows: results.length,
        new: results.filter((x) => x.status === 'new').length,
        exists: results.filter((x) => x.status === 'exists').length,
        errors: results.filter((x) => x.status === 'error').length,
        photos: results.filter((x) => x.status === 'new' && (x.photoFile || (x.imageBuf && imageExt(x.imageBuf)))).length,
        columns,
      };
      const strip = (x) => ({ row: x.row, name: x.name, size: x.size, color: x.color, quantity: x.quantity, price: x.price, photo: x.photo, status: x.status, message: x.message });
      if (dry) return res.json({ summary, rows: results.map(strip) });

      // 4. Save: photos to disk first, then all rows in one transaction (all or nothing).
      const toAdd = results.filter((x) => x.status === 'new');
      for (const x of toAdd) {
        let name = null;
        if (x.imageBuf && imageExt(x.imageBuf)) {
          name = crypto.randomUUID() + imageExt(x.imageBuf);
          fs.writeFileSync(path.join(uploadDir, name), x.imageBuf);
        } else if (x.photoFile) {
          const b = Buffer.alloc(12); const fd = fs.openSync(x.photoFile.path, 'r');
          try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
          name = crypto.randomUUID() + (imageExt(b) ?? '.jpg');
          fs.copyFileSync(x.photoFile.path, path.join(uploadDir, name));
        }
        if (name) { written.push(name); x.photoName = name; }
      }
      const productOf = new Map();
      const findProduct = db.prepare('SELECT product_id FROM items WHERE lower(name) = lower(?) AND product_id IS NOT NULL LIMIT 1');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const x of toAdd) {
          const it = x.item;
          const k = it.name.toLowerCase();
          let pid = productOf.get(k) ?? findProduct.get(it.name)?.product_id;
          if (!pid) pid = Number(db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)').run(it.name, it.category, it.notes).lastInsertRowid);
          productOf.set(k, pid);
          const id = Number(db.prepare(
            `INSERT INTO items (name, category, sku, barcode, size, color, quantity, notes, photo, product_id, active, reorder_level)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(it.name, it.category, it.sku, it.barcode, it.size, it.color, it.quantity, it.notes, x.photoName ?? null, pid, it.active, it.reorder_level ?? 0).lastInsertRowid);
          if (it.quantity > 0) db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(id, it.quantity, 'Imported from Excel');
          writePrices(id, x.prices);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      written.length = 0; // saved: keep the photos
      audit(req, 'stock.import', 'item', '', { added: toAdd.length, skipped: summary.exists, errors: summary.errors });
      res.json({ summary: { ...summary, added: toAdd.length }, rows: results.map(strip) });
    } catch (e) {
      throw translateDbError(e);
    } finally {
      for (const n of written) removePhoto(n);
      for (const t of tmpFiles) fs.rmSync(t.path, { force: true });
    }
  });

  app.use('/api', stock);

  // ---- Static ---------------------------------------------------------------
  app.use('/uploads', express.static(uploadDir, {
    index: false, maxAge: '30d', immutable: true,
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  }));
  app.use('/vendor/zxing', express.static(path.join(ROOT, 'node_modules/@zxing/library/umd')));
  app.use(express.static(path.join(ROOT, 'public')));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // ---- Errors ---------------------------------------------------------------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof multer.MulterError) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'Photo is too large (max 12 MB)' : err.message });
    }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
    console.error(err);
    tracker.issue({ kind: 'server_error', message: err?.message ?? 'Server error', detail: err?.stack ?? '', url: `${req.method} ${req.path}`, userId: req.user?.id ?? null });
    res.status(500).json({ error: 'Something went wrong' });
  });

  app.locals.ctx = ctx;
  app.locals.sweep = () => sweepExpired(ctx);
  app.locals.close = () => closeDb(db);
  app.locals.backup = (tag) => backupDb(db, dataDir, tag);
  return app;
}

/** Turn SQLite constraint failures into friendly HTTP errors. */
function translateDbError(e) {
  if (e instanceof HttpError || e instanceof multer.MulterError) return e;
  if (/UNIQUE constraint failed: items\.barcode/.test(e?.message ?? '')) return new HttpError(409, 'An item with this barcode already exists');
  return e;
}
