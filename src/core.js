import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HttpError, str, parseId, wrap, rateLimit, tx } from './http.js';
import { toMinor, toMajor } from './money.js';
import { SECURITY_HEADERS } from './headers.js';
import { backupRouter, buildBackup } from './backup.js';
import { makeJobs, settingsRouter } from './jobs.js';
import { storeRouter } from './routes/store.js';
import { moneyRouter } from './routes/money.js';
import { activityRouter } from './routes/activity.js';
import { permFor, permsOf, PERMS } from './perms.js';
import { readXlsx, readDelimited, toRecords, imageExt } from './sheet.js';
import { attachUser, originCheck, requireStaff, authRouter, usersRouter } from './auth.js';
import { createTracker, trackingRouter } from './tracking.js';
import { buildProviders } from './payments/providers.js';
import { createPaymentService } from './payments/index.js';
import { createShipmentService } from './shipments.js';
import { cancelOrder, sweepExpired } from './orders.js';
import { shopRouter } from './routes/shop.js';
import { ordersRouter, paymentsRouter, shipmentsRouter, productsRouter, reportsRouter } from './routes/admin.js';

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
  for (const [k, max] of [['category', 80], ['subclass', 80], ['sku', 80], ['size', 40], ['color', 40], ['notes', 2000]]) {
    if (!partial || has(k)) out[k] = str(body[k], max);
  }
  if (!partial || has('barcode')) out.barcode = str(body.barcode, 64) || null;
  if (!partial || has('quantity')) {
    const q = body.quantity === undefined || body.quantity === '' ? 0 : Number(body.quantity);
    if (!Number.isInteger(q) || q < 0 || q > 1_000_000) throw new HttpError(400, 'Quantity must be a whole number, 0 or more');
    out.quantity = q;
  }
  if (has('active')) out.active = flag(body.active) ? 1 : 0;
  if (has('cost')) out.cost = body.cost === '' || body.cost === null ? null : toMinor(body.cost);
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

/**
 * The whole app, independent of where it runs.
 * db: SQLite with node:sqlite's prepare/exec shape. photos: { put(name, buf), get(name), remove(name), names() }.
 * beforeRestore: optional; takes a safety copy and returns its label. mountStatic: optional; serves the pages.
 */
export function buildApp({ db, photos, config, fetchFn = fetch, beforeRestore, mountStatic }) {
  const tracker = createTracker(db);
  const providers = buildProviders(config, fetchFn);
  const ctx = { db, config, providers, tracker, fetch: fetchFn };
  ctx.payments = createPaymentService(ctx);
  ctx.shipments = createShipmentService(ctx);
  ctx.cancelOrder = (id, opts) => cancelOrder(ctx, id, opts);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) =>
      PHOTO_TYPES[file.mimetype] ? cb(null, true) : cb(new HttpError(415, 'Photo must be a JPEG, PNG, WebP or HEIC image')),
  });

  // The browser's claimed type is not trusted: check the file's first bytes really are an image.
  const checkUpload = (req) => {
    if (!req.file) return null;
    if (!imageExt(req.file.buffer)) throw new HttpError(415, 'That file is not a real photo (JPEG, PNG, WebP or HEIC)');
    return savePhoto(req.file.buffer);
  };
  const savePhoto = (buf) => {
    const name = crypto.randomUUID() + imageExt(buf);
    photos.put(name, buf);
    return name;
  };
  const removePhoto = (name) => {
    if (!name) return;
    try { photos.remove(name); } catch (e) { console.error('Could not remove photo', name, e.message); }
  };

  const getItem = db.prepare('SELECT * FROM items WHERE id = ?');
  /** Makes sure an item's class / subclass appear in the managed list (typed or imported names are added). */
  const ensureClass = (cls, subcls) => {
    if (!cls) return;
    db.prepare('INSERT OR IGNORE INTO categories (name, parent_id) VALUES (?, NULL)').run(cls);
    if (!subcls) return;
    const p = db.prepare('SELECT id FROM categories WHERE parent_id IS NULL AND name = ?').get(cls);
    db.prepare('INSERT OR IGNORE INTO categories (name, parent_id) VALUES (?, ?)').run(subcls, p.id);
  };
  const present = (rows) => {
    const list = Array.isArray(rows) ? rows : [rows];
    const ids = list.map((r) => r.id);
    const prices = new Map();
    if (ids.length) {
      const q = db.prepare(`SELECT item_id, currency, amount FROM item_prices WHERE item_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
      for (const p of q) {
        if (!prices.has(p.item_id)) prices.set(p.item_id, {});
        prices.get(p.item_id)[p.currency] = toMajor(p.amount);
      }
    }
    const who = new Map(db.prepare("SELECT id, coalesce(nullif(name, ''), username) n FROM users WHERE role <> 'customer'").all().map((u) => [u.id, u.n]));
    const out = list.map((row) => ({ ...row, highlight_by_name: row.highlight_by ? who.get(row.highlight_by) ?? '' : '', cost: row.cost == null ? null : toMajor(row.cost), active: !!row.active, photo_url: row.photo ? `/uploads/${row.photo}` : null, prices: prices.get(row.id) ?? {} }));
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
    res.set(SECURITY_HEADERS);
    if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    // Private data (stock, orders, accounts) must never be stored by browsers or proxies.
    if (_req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Behind the Cloudflare Worker: trust its client-IP header only when it proves itself with the shared
  // secret, and refuse tunnel traffic that skipped the Worker. Plain local/LAN requests are unaffected.
  app.use((req, _res, next) => {
    if (config.onCloudflare) { // our own Worker set these; clients cannot
      Object.defineProperty(req, 'ip', { value: String(req.headers['x-client-ip'] || ''), configurable: true });
      req.headers.host = String(req.headers['x-forwarded-host']);
      return next();
    }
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
    // Ends after 10 minutes; the browser reconnects by itself. Keeps abandoned connections from piling up.
    const stop = () => { clearInterval(ping); clearTimeout(limit); bus.off('change', send); };
    const limit = setTimeout(() => { stop(); res.end(); }, 10 * 60_000);
    req.on('close', stop);
    res.on('close', stop);
  });

  // Staff permissions (set per person on the Team page). Admins pass everything.
  app.use('/api', (req, _res, next) => {
    if (req.user?.role !== 'staff') return next();
    const need = permFor(req.method, req.path);
    if (need && !permsOf(req.user)[need]) return next(new HttpError(403, `You do not have permission to do that (${PERMS[need].split(' (')[0].toLowerCase()}). Ask an admin.`));
    next();
  });
  app.use('/api/backup', backupRouter({ db, photos, audit, beforeRestore, onChange: () => bus.emit('change', { what: 'restore' }) }));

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
  // Cost prices are for admins only: hidden from staff, and staff cannot set them.
  stock.use((req, res, next) => {
    if (req.user.role === 'admin') return next();
    if (req.body && typeof req.body === 'object') delete req.body.cost;
    const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? (({ cost, ...rest }) => rest)(v) : v);
    const json = res.json.bind(res);
    res.json = (data) => json(strip(data));
    next();
  });

  stock.get('/items', (req, res) => {
    const q = str(req.query.q, 100);
    const category = str(req.query.category, 80);
    const where = [], params = [];
    if (q) {
      // instr, not LIKE: Cloudflare caps LIKE patterns at 50 bytes.
      where.push("instr(lower(name || char(10) || sku || char(10) || coalesce(barcode, '') || char(10) || category || char(10) || color || char(10) || size), lower(?)) > 0");
      params.push(q);
    }
    if (category) { where.push('category = ? COLLATE NOCASE'); params.push(category); }
    const subclass = str(req.query.subclass, 80);
    if (subclass) { where.push('subclass = ? COLLATE NOCASE'); params.push(subclass); }
    const sql = `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC, id DESC LIMIT 500`;
    res.json(present(db.prepare(sql).all(...params)));
  });

  stock.get('/categories', (_req, res) => {
    res.json(db.prepare("SELECT DISTINCT category FROM items WHERE category <> '' ORDER BY category COLLATE NOCASE").all().map((r) => r.category));
  });

  // ---- Classes and subclasses ----
  const classTree = () => {
    const rows = db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM items i WHERE CASE WHEN c.parent_id IS NULL THEN i.category = c.name COLLATE NOCASE
         ELSE i.subclass = c.name COLLATE NOCASE AND i.category = (SELECT name FROM categories p WHERE p.id = c.parent_id) COLLATE NOCASE END) items
       FROM categories c ORDER BY c.name COLLATE NOCASE`,
    ).all();
    return rows.filter((r) => r.parent_id == null).map((r) => ({
      id: r.id, name: r.name, items: r.items,
      children: rows.filter((x) => x.parent_id === r.id).map((x) => ({ id: x.id, name: x.name, items: x.items })),
    }));
  };
  const getClass = (id) => {
    const c = db.prepare('SELECT * FROM categories WHERE id = ?').get(parseId(id));
    if (!c) throw new HttpError(404, 'Class not found');
    return c;
  };
  stock.get('/classes', (_req, res) => res.json(classTree()));
  stock.post('/classes', (req, res) => {
    const name = str(req.body?.name, 80);
    if (!name) throw new HttpError(400, 'Enter a name');
    const parent = req.body?.parent_id ? getClass(req.body.parent_id) : null;
    if (parent?.parent_id) throw new HttpError(400, 'A subclass cannot have its own subclasses');
    const dup = db.prepare('SELECT 1 FROM categories WHERE coalesce(parent_id, 0) = ? AND name = ?').get(parent?.id ?? 0, name);
    if (dup) throw new HttpError(409, `"${name}" already exists`);
    const id = Number(db.prepare('INSERT INTO categories (name, parent_id) VALUES (?, ?)').run(name, parent?.id ?? null).lastInsertRowid);
    audit(req, 'class.create', 'class', id, { name, parent: parent?.name });
    res.status(201).json(classTree());
  });
  stock.patch('/classes/:id', (req, res) => {
    const c = getClass(req.params.id);
    const name = str(req.body?.name, 80);
    if (!name) throw new HttpError(400, 'Enter a name');
    if (db.prepare('SELECT 1 FROM categories WHERE coalesce(parent_id, 0) = ? AND name = ? AND id <> ?').get(c.parent_id ?? 0, name, c.id)) {
      throw new HttpError(409, `"${name}" already exists`);
    }
    // Renaming also renames it on every item, in one go.
    tx(db, () => {
      db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, c.id);
      if (c.parent_id == null) {
        db.prepare("UPDATE items SET category = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE category = ? COLLATE NOCASE").run(name, c.name);
        db.prepare('UPDATE products SET category = ? WHERE category = ? COLLATE NOCASE').run(name, c.name);
      } else {
        const parent = getClass(c.parent_id);
        db.prepare("UPDATE items SET subclass = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE subclass = ? COLLATE NOCASE AND category = ? COLLATE NOCASE").run(name, c.name, parent.name);
      }
    });
    audit(req, 'class.rename', 'class', c.id, { from: c.name, to: name });
    res.json(classTree());
  });
  stock.delete('/classes/:id', (req, res) => {
    const c = getClass(req.params.id);
    const node = classTree().flatMap((x) => [x, ...x.children.map((k) => ({ ...k, parent: x }))]).find((x) => x.id === c.id);
    const used = node.items;
    if (used) throw new HttpError(409, `${used} item${used === 1 ? ' is' : 's are'} in "${c.name}". Move or delete ${used === 1 ? 'it' : 'them'} first.`);
    db.prepare('DELETE FROM categories WHERE id = ? OR parent_id = ?').run(c.id, c.id);
    audit(req, 'class.delete', 'class', c.id, { name: c.name });
    res.json(classTree());
  });

  // Give every item without a barcode its own shop barcode (EAN-13 starting with 20,
  // the range kept for in-store codes), so labels can be printed and scanned at the counter.
  // Highlighter: mark an item with a colour and a note for everyone; remove it when done.
  const COLORS = ['yellow', 'red', 'green', 'blue'];
  stock.put('/items/:id/highlight', (req, res) => {
    const id = parseId(req.params.id);
    const item = getItem.get(id);
    if (!item) throw new HttpError(404, 'Item not found');
    const color = COLORS.includes(req.body?.color) ? req.body.color : 'yellow';
    const note = str(req.body?.note, 200);
    db.prepare(`UPDATE items SET highlight = ?, highlight_note = ?, highlight_by = ?, highlight_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(color, note, req.user.id, id);
    audit(req, 'item.highlight', 'item', id, { name: item.name, color, note });
    res.json(present(getItem.get(id)));
  });
  stock.delete('/items/:id/highlight', (req, res) => {
    const id = parseId(req.params.id);
    const item = getItem.get(id);
    if (!item) throw new HttpError(404, 'Item not found');
    db.prepare("UPDATE items SET highlight = NULL, highlight_note = '', highlight_by = NULL, highlight_at = NULL WHERE id = ?").run(id);
    audit(req, 'item.unhighlight', 'item', id, { name: item.name, note: item.highlight_note });
    res.json(present(getItem.get(id)));
  });

  // Bulk edit: one change applied to many items at once (all or nothing).
  stock.post('/items/bulk', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isInteger))] : [];
    if (!ids.length) throw new HttpError(400, 'Choose at least one item');
    if (ids.length > 2000) throw new HttpError(400, 'Too many items at once');
    const action = req.body?.action, v = req.body?.value;
    const changed = tx(db, () => {
      let n = 0;
      for (const id of ids) {
        const it = getItem.get(id);
        if (!it) continue;
        if (action === 'price_set' || action === 'price_percent') {
          const cur = db.prepare("SELECT amount FROM item_prices WHERE item_id = ? AND currency = 'NPR'").get(id)?.amount;
          let next;
          if (action === 'price_set') next = toMinor(v);
          else {
            const pct = Number(v);
            if (!Number.isFinite(pct) || pct <= -100 || pct > 1000) throw new HttpError(400, 'Percent must be between -99 and 1000');
            if (cur == null) continue;
            next = Math.round((cur * (100 + pct)) / 100 / 100) * 100; // round to whole rupees
          }
          db.prepare("DELETE FROM item_prices WHERE item_id = ? AND currency = 'NPR'").run(id);
          db.prepare("INSERT INTO item_prices (item_id, currency, amount) VALUES (?, 'NPR', ?)").run(id, next);
        } else if (action === 'move') {
          const cls = str(v?.category, 80), sub = str(v?.subclass, 80);
          if (!cls) throw new HttpError(400, 'Choose a class');
          ensureClass(cls, sub);
          db.prepare('UPDATE items SET category = ?, subclass = ? WHERE id = ?').run(cls, sub, id);
        } else if (action === 'reorder_level') {
          const n2 = Number(v);
          if (!Number.isInteger(n2) || n2 < 0) throw new HttpError(400, 'Low stock level must be 0 or more');
          db.prepare('UPDATE items SET reorder_level = ? WHERE id = ?').run(n2, id);
        } else if (action === 'online') {
          db.prepare('UPDATE items SET active = ? WHERE id = ?').run(v ? 1 : 0, id);
        } else if (action === 'cost_set') {
          if (req.user.role !== 'admin') throw new HttpError(403, 'Only admins can set cost prices');
          db.prepare('UPDATE items SET cost = ? WHERE id = ?').run(v === '' || v == null ? null : toMinor(v), id);
        } else throw new HttpError(400, 'Unknown bulk change');
        db.prepare("UPDATE items SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
        n++;
      }
      return n;
    });
    audit(req, 'item.bulk', 'item', null, { action, value: action === 'move' ? `${v?.category}${v?.subclass ? ' > ' + v.subclass : ''}` : v, count: changed });
    res.json({ changed });
  });

  // ---- Discount codes for the online shop ----
  const discOut = (d) => ({ ...d, active: !!d.active, value: d.kind === 'amount' ? toMajor(d.value) : d.value, min_total: toMajor(d.min_total) });
  stock.get('/discounts', (_req, res) => res.json(db.prepare('SELECT * FROM discount_codes ORDER BY active DESC, id DESC').all().map(discOut)));
  stock.post('/discounts', (req, res) => {
    const b = req.body ?? {};
    const code = str(b.code, 40).toUpperCase();
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw new HttpError(400, 'Code: 3 to 40 letters or numbers, no spaces');
    const kind = b.kind === 'amount' ? 'amount' : 'percent';
    const value = kind === 'amount' ? toMinor(b.value) : Number(b.value);
    if (!(value > 0) || (kind === 'percent' && (value > 100 || !Number.isInteger(value)))) throw new HttpError(400, kind === 'percent' ? 'Percent must be a whole number from 1 to 100' : 'Amount must be more than 0');
    if (db.prepare('SELECT 1 FROM discount_codes WHERE code = ?').get(code)) throw new HttpError(409, `${code} already exists`);
    const maxUses = b.max_uses === '' || b.max_uses == null ? null : Number(b.max_uses);
    const ends = /^\d{4}-\d{2}-\d{2}$/.test(b.ends_on ?? '') ? `${b.ends_on}T18:14:59.999Z` : null; // end of that day in Nepal
    const id = Number(db.prepare('INSERT INTO discount_codes (code, kind, value, min_total, max_uses, ends_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(code, kind, value, b.min_total ? toMinor(b.min_total) : 0, Number.isInteger(maxUses) && maxUses > 0 ? maxUses : null, ends).lastInsertRowid);
    audit(req, 'discount.create', 'discount', id, { code });
    res.status(201).json(discOut(db.prepare('SELECT * FROM discount_codes WHERE id = ?').get(id)));
  });
  stock.patch('/discounts/:id', (req, res) => {
    const d = db.prepare('SELECT * FROM discount_codes WHERE id = ?').get(parseId(req.params.id));
    if (!d) throw new HttpError(404, 'Code not found');
    db.prepare('UPDATE discount_codes SET active = ? WHERE id = ?').run(req.body?.active ? 1 : 0, d.id);
    audit(req, 'discount.update', 'discount', d.id, { code: d.code, active: !!req.body?.active });
    res.json(discOut(db.prepare('SELECT * FROM discount_codes WHERE id = ?').get(d.id)));
  });

  stock.post('/items/assign-barcodes', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : null;
    const ean = (id) => {
      const d = '20' + String(id).padStart(10, '0');
      const sum = [...d].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
      return d + ((10 - (sum % 10)) % 10);
    };
    const done = tx(db, () => {
      const rows = db.prepare("SELECT id FROM items WHERE barcode IS NULL OR barcode = ''").all().filter((r) => !ids || ids.includes(r.id));
      let n = 0;
      for (const r of rows) {
        const code = ean(r.id);
        if (db.prepare('SELECT 1 FROM items WHERE barcode = ?').get(code)) continue;
        db.prepare(`UPDATE items SET barcode = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(code, r.id);
        n++;
      }
      return n;
    });
    audit(req, 'item.assign_barcodes', 'item', null, { count: done });
    res.json({ assigned: done });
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
    const photos = db.prepare('SELECT id, photo FROM item_photos WHERE item_id = ? ORDER BY position, id').all(row.id).map((p) => ({ id: p.id, url: `/uploads/${p.photo}` }));
    res.json({ ...present(row), movements, photos, variants: variants.map((v) => ({ ...v, active: !!v.active })) });
  });

  // ---- Extra photos (the main one stays items.photo) ----
  // Files of extra photos whose item was deleted are removed here (rows go with the item).
  const cleanExtraPhotos = () => {
    const used = new Set([...db.prepare('SELECT photo FROM items WHERE photo IS NOT NULL').all().map((r) => r.photo),
      ...db.prepare('SELECT photo FROM item_photos').all().map((r) => r.photo)]);
    const known = db.prepare("SELECT value FROM settings WHERE key = 'extra_photo_files'").get()?.value;
    const list = known ? JSON.parse(known) : [];
    const keep = list.filter((n) => used.has(n));
    for (const n of list) if (!used.has(n)) removePhoto(n);
    db.prepare("INSERT INTO settings (key, value) VALUES ('extra_photo_files', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(keep));
  };
  const trackExtra = (name) => {
    const list = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'extra_photo_files'").get()?.value ?? '[]');
    list.push(name);
    db.prepare("INSERT INTO settings (key, value) VALUES ('extra_photo_files', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(list));
  };
  stock.post('/items/:id/photos', upload.single('photo'), (req, res) => {
    const id = parseId(req.params.id);
    const item = getItem.get(id);
    if (!item) throw new HttpError(404, 'Item not found');
    if (!req.file) throw new HttpError(400, 'Choose a photo');
    if (db.prepare('SELECT COUNT(*) n FROM item_photos WHERE item_id = ?').get(id).n >= 9) throw new HttpError(400, 'Up to 10 photos per item');
    const name = checkUpload(req);
    try {
      if (!item.photo) db.prepare('UPDATE items SET photo = ? WHERE id = ?').run(name, id); // first photo becomes the main one
      else {
        const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM item_photos WHERE item_id = ?').get(id).p;
        db.prepare('INSERT INTO item_photos (item_id, photo, position) VALUES (?, ?, ?)').run(id, name, pos);
        trackExtra(name);
      }
    } catch (e) { removePhoto(name); throw e; }
    audit(req, 'item.photo_add', 'item', id, { name: item.name });
    res.status(201).json({ ok: true });
  });
  stock.delete('/items/:id/photos/:pid', (req, res) => {
    const id = parseId(req.params.id);
    const p = db.prepare('SELECT * FROM item_photos WHERE id = ? AND item_id = ?').get(parseId(req.params.pid), id);
    if (!p) throw new HttpError(404, 'Photo not found');
    db.prepare('DELETE FROM item_photos WHERE id = ?').run(p.id);
    cleanExtraPhotos();
    audit(req, 'item.photo_remove', 'item', id, { name: getItem.get(id)?.name });
    res.status(204).end();
  });
  // Make an extra photo the main one (the old main photo becomes an extra).
  stock.post('/items/:id/photos/:pid/main', (req, res) => {
    const id = parseId(req.params.id);
    const item = getItem.get(id);
    const p = db.prepare('SELECT * FROM item_photos WHERE id = ? AND item_id = ?').get(parseId(req.params.pid), id);
    if (!item || !p) throw new HttpError(404, 'Photo not found');
    tx(db, () => {
      db.prepare('UPDATE items SET photo = ? WHERE id = ?').run(p.photo, id);
      if (item.photo) { db.prepare('UPDATE item_photos SET photo = ? WHERE id = ?').run(item.photo, p.id); trackExtra(item.photo); }
      else db.prepare('DELETE FROM item_photos WHERE id = ?').run(p.id);
    });
    res.json({ ok: true });
  });

  const noCostForStaff = (req, _res, next) => { if (req.user.role !== 'admin' && req.body) delete req.body.cost; next(); };
  stock.post('/items', upload.single('photo'), noCostForStaff, (req, res) => {
    const photo = checkUpload(req);
    try {
      const f = parseItem(req.body, { partial: false });
      const prices = req.body.prices !== undefined ? parsePrices(req.body.prices) : [];
      const ref = clientRef(req.body.client_ref);
      const { id, dup } = tx(db, () => {
        // Same request sent twice (retry after a dropped connection): return the first item.
        const dup = ref && db.prepare('SELECT * FROM items WHERE client_ref = ?').get(ref);
        if (dup) return { dup };
        let productId = f.product_id;
        if (productId && !db.prepare('SELECT 1 FROM products WHERE id = ?').get(productId)) throw new HttpError(400, 'Product not found');
        if (!productId) {
          productId = Number(db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)').run(f.name, f.category, f.notes).lastInsertRowid);
        }
        const info = db.prepare(
          `INSERT INTO items (name, category, subclass, sku, barcode, size, color, quantity, notes, photo, product_id, active, reorder_level, client_ref, cost)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(f.name, f.category, f.subclass, f.sku, f.barcode, f.size, f.color, f.quantity, f.notes, photo, productId, f.active ?? 1, f.reorder_level ?? 0, ref, f.cost ?? null);
        const id = Number(info.lastInsertRowid);
        ensureClass(f.category, f.subclass);
        if (f.quantity > 0) db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(id, f.quantity, 'Initial stock');
        writePrices(id, prices);
        return { id };
      });
      if (dup) { removePhoto(photo); return res.status(200).json(present(dup)); }
      audit(req, 'item.create', 'item', id, { name: f.name, quantity: f.quantity });
      res.status(201).json(present(getItem.get(id)));
    } catch (e) {
      removePhoto(photo);
      throw translateDbError(e);
    }
  });

  stock.patch('/items/:id', upload.single('photo'), noCostForStaff, (req, res) => {
    const newPhoto = checkUpload(req);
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
      tx(db, () => {
        if (cols.length) {
          db.prepare(`UPDATE items SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
            .run(...cols.map((c) => f[c]), id);
        }
        const now = getItem.get(id);
        ensureClass(now.category, now.subclass);
        if (prices) writePrices(id, prices);
      });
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
    tx(db, () => writePrices(id, rows));
    audit(req, 'item.prices', 'item', id, { prices: req.body?.prices });
    res.json(present(getItem.get(id)));
  });

  stock.post('/items/:id/adjust', (req, res) => {
    const id = parseId(req.params.id);
    const delta = Number(req.body?.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) throw new HttpError(400, 'delta must be a non-zero whole number');
    const reason = str(req.body?.reason, 200);
    const ref = clientRef(req.body?.client_ref);
    const applied = tx(db, () => {
      // A retried +/- (same client_ref) is applied once only.
      if (ref && db.prepare('SELECT 1 FROM stock_movements WHERE client_ref = ?').get(ref)) return false;
      const item = getItem.get(id);
      if (!item) throw new HttpError(404, 'Item not found');
      if (item.quantity + delta < 0) throw new HttpError(409, `Only ${item.quantity} in stock`, { quantity: item.quantity });
      db.prepare("UPDATE items SET quantity = quantity + ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(delta, id);
      db.prepare('INSERT INTO stock_movements (item_id, delta, reason, client_ref) VALUES (?, ?, ?, ?)').run(id, delta, reason, ref);
      return true;
    });
    if (!applied) return res.json(present(getItem.get(id)));
    audit(req, 'stock.adjust', 'item', id, { delta, reason, name: [getItem.get(id)?.name, getItem.get(id)?.size, getItem.get(id)?.color].filter(Boolean).join(' ') });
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
    tx(db, () => {
      db.prepare('DELETE FROM items WHERE id = ?').run(id);
      // Last size/colour gone: remove the empty product so no blank listing is left behind.
      if (existing.product_id && !db.prepare('SELECT 1 FROM items WHERE product_id = ?').get(existing.product_id)) {
        db.prepare('DELETE FROM products WHERE id = ?').run(existing.product_id);
      }
    });
    removePhoto(existing.photo);
    cleanExtraPhotos();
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
    tx(db, () => {
      db.prepare('DELETE FROM items WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
    });
    for (const it of items) removePhoto(it.photo);
    cleanExtraPhotos();
    audit(req, 'product.delete', 'product', id, { items: items.length, name: items[0]?.name });
    res.status(204).end();
  });

  // ---------- Import a stock list from Excel / CSV / a pasted table, with or without photos ----------
  const importUpload = multer({
    storage: multer.memoryStorage(),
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

  // A Google Sheets link: fetched from Google as .xlsx (first tab, keeps pictures) or, when the
  // link points at a tab (gid=), as that tab's CSV. Only docs.google.com is ever contacted.
  async function fetchGoogleSheet(link) {
    const m = String(link).match(/docs\.google\.com\/spreadsheets\/d\/(?:e\/)?([\w-]{20,})/);
    if (!m) throw new HttpError(400, 'That is not a Google Sheets link. Open the sheet and copy the address from the browser bar.');
    const gid = String(link).match(/[#&?]gid=(\d+)/)?.[1];
    const url = `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=${gid ? `csv&gid=${gid}` : 'xlsx'}`;
    let r;
    try { r = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(20000) }); }
    catch { throw new HttpError(502, 'Could not reach Google Sheets. Try again, or download the sheet as .xlsx and choose the file.'); }
    const type = r.headers.get('content-type') || '';
    if (!r.ok || type.includes('text/html')) throw new HttpError(400, 'Google did not let us read this sheet. In the sheet press Share, set General access to "Anyone with the link" (Viewer), then try again.');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) throw new HttpError(413, 'That sheet is too big (over 20 MB). Split it into two.');
    return buf;
  }
  const readSheetBuffer = (buf) => {
    if (buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw new HttpError(400, 'This is an old .xls file. In Excel choose File > Save As > Excel Workbook (.xlsx), then import that.');
    return buf[0] === 0x50 && buf[1] === 0x4b ? readXlsx(buf) : readDelimited(buf.toString('utf8'));
  };

  stock.post('/import', importUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'photos', maxCount: 500 }]), wrap(async (req, res) => {
    const written = [];
    try {
      const dry = req.body.dry === '1' || req.body.dry === 'true';
      // 1. Read the sheet.
      let sheet;
      const f = req.files?.file?.[0];
      if (f) {
        sheet = readSheetBuffer(f.buffer);
      } else if (typeof req.body.sheet_url === 'string' && req.body.sheet_url.trim()) {
        sheet = readSheetBuffer(await fetchGoogleSheet(req.body.sheet_url.trim()));
      } else if (typeof req.body.text === 'string' && req.body.text.trim()) {
        sheet = readDelimited(req.body.text);
      } else throw new HttpError(400, 'Choose an Excel / CSV file, paste a Google Sheets link, or paste the table');
      const { records, columns } = toRecords(sheet);

      // 2. Photos chosen alongside: matched by the Photo column, else SKU, else barcode.
      const photoFiles = new Map();
      if (dry) {
        let names = [];
        try { names = JSON.parse(req.body.photo_names || '[]'); } catch { /* ignore */ }
        for (const n of Array.isArray(names) ? names.slice(0, 500) : []) photoFiles.set(stem(n), { name: String(n) });
      } else {
        for (const p of req.files?.photos ?? []) if (imageExt(p.buffer)) photoFiles.set(stem(p.originalname), p);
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
            name: r.name, category: r.category, subclass: r.subclass, size: r.size, color: r.color, sku: r.sku, barcode: r.barcode, notes: r.notes,
            quantity: cleanNum(r.quantity, 'Quantity'), ...(req.user.role === 'admin' && r.cost ? { cost: cleanNum(r.cost, 'Cost') } : {}), reorder_level: cleanNum(r.reorder_level, 'Low stock level'),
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
      const strip = (x) => ({ row: x.row, name: x.name, size: x.size, color: x.color, quantity: x.quantity, price: x.price, ...(req.user.role === 'admin' ? { cost: x.item?.cost == null ? '' : toMajor(x.item.cost) } : {}), photo: x.photo, status: x.status, message: x.message });
      if (dry) return res.json({ summary, rows: results.map(strip) });

      // 4. Save: photos to disk first, then all rows in one transaction (all or nothing).
      const toAdd = results.filter((x) => x.status === 'new');
      for (const x of toAdd) {
        const buf = x.imageBuf && imageExt(x.imageBuf) ? x.imageBuf : x.photoFile?.buffer;
        if (buf) { x.photoName = savePhoto(buf); written.push(x.photoName); }
      }
      const productOf = new Map();
      const findProduct = db.prepare('SELECT product_id FROM items WHERE lower(name) = lower(?) AND product_id IS NOT NULL LIMIT 1');
      tx(db, () => {
        for (const x of toAdd) {
          const it = x.item;
          const k = it.name.toLowerCase();
          let pid = productOf.get(k) ?? findProduct.get(it.name)?.product_id;
          if (!pid) pid = Number(db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)').run(it.name, it.category, it.notes).lastInsertRowid);
          productOf.set(k, pid);
          const id = Number(db.prepare(
            `INSERT INTO items (name, category, subclass, sku, barcode, size, color, quantity, notes, photo, product_id, active, reorder_level, cost)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(it.name, it.category, it.subclass, it.sku, it.barcode, it.size, it.color, it.quantity, it.notes, x.photoName ?? null, pid, it.active, it.reorder_level ?? 0, it.cost ?? null).lastInsertRowid);
          ensureClass(it.category, it.subclass);
          if (it.quantity > 0) db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(id, it.quantity, 'Imported from Excel');
          writePrices(id, x.prices);
        }
      });
      written.length = 0; // saved: keep the photos
      audit(req, 'stock.import', 'item', '', { added: toAdd.length, skipped: summary.exists, errors: summary.errors });
      res.json({ summary: { ...summary, added: toAdd.length }, rows: results.map(strip) });
    } catch (e) {
      throw translateDbError(e);
    } finally {
      for (const n of written) removePhoto(n);
    }
  }));

  app.use('/api', stock);
  app.use('/api/store', storeRouter({ db, audit, getItem }));
  app.use('/api/store', moneyRouter({ db, audit }));
  const jobs = makeJobs({ db, fetchFn, makeBackup: () => buildBackup({ db, photos }) });
  app.use('/api/settings', settingsRouter({ jobs, audit }));
  app.use('/api/activity', activityRouter({ db }));

  // ---- Static ---------------------------------------------------------------
  app.get('/uploads/:name', (req, res, next) => {
    const buf = /^[\w-]+\.\w+$/.test(req.params.name) ? photos.get(req.params.name) : null;
    if (!buf) return next(new HttpError(404, 'Not found'));
    res.type(req.params.name);
    res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    res.end(buf);
  });
  mountStatic?.(app);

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
  app.locals.sweep = async () => { await sweepExpired(ctx); await jobs.daily(); };
  app.locals.jobs = jobs;
  return app;
}

/** Turn SQLite constraint failures into friendly HTTP errors. */
function translateDbError(e) {
  if (e instanceof HttpError || e instanceof multer.MulterError) return e;
  if (/UNIQUE constraint failed: items\.barcode/.test(e?.message ?? '')) return new HttpError(409, 'An item with this barcode already exists');
  return e;
}
