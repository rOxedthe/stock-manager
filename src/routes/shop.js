import express from 'express';
import { HttpError, wrap, str, safeEqual, rateLimit } from '../http.js';
import { createOrder, loadOrder, checkDiscount } from '../orders.js';
import { toMinor, toMajor } from '../money.js';
import { requireRole } from '../auth.js';

export function shopRouter(ctx) {
  const { db, config, payments, tracker } = ctx;
  const r = express.Router();
  const orderLimit = rateLimit({ windowMs: 10 * 60_000, max: config.orderRateMax ?? 20 });
  const lookupLimit = rateLimit({ windowMs: 10 * 60_000, max: config.lookupRateMax ?? 60 });

  const currencyOf = (req) => {
    const c = String(req.query.currency || 'NPR').toUpperCase();
    return config.currencies.includes(c) ? c : 'NPR';
  };

  // Check a discount code before ordering (the order itself checks it again).
  const codeLimit = rateLimit({ windowMs: 60_000, max: 20 });
  r.get('/discount', codeLimit, (req, res) => {
    const currency = currencyOf(req);
    const subtotal = toMinor(Number(req.query.subtotal) || 0);
    const d = checkDiscount(db, str(req.query.code, 40), currency, subtotal);
    if (!d) throw new HttpError(400, 'Type a code');
    res.json({ code: d.code, discount: toMajor(d.amount), label: d.kind === 'percent' ? `${d.value}% off` : `Rs ${toMajor(d.value)} off` });
  });

  r.get('/config', (req, res) => {
    const currency = currencyOf(req);
    res.json({
      currencies: config.currencies,
      currency,
      methods: payments.availableMethods({ currency, total: Number.MAX_SAFE_INTEGER }),
      shipping_fees: config.shippingFees,
      manual_qr: config.manualQr.enabled
        ? { label: config.manualQr.label, image_url: config.manualQr.imageUrl, note: config.manualQr.note }
        : null,
    });
  });

  // Catalogue: only active products with at least one active, priced variant in this currency.
  r.get('/products', (req, res) => {
    const currency = currencyOf(req);
    const rows = db.prepare(
      `SELECT p.id AS pid, p.name AS pname, p.description, p.category,
              i.id, i.size, i.color, i.quantity, i.photo, pr.amount
       FROM products p
       JOIN items i ON i.product_id = p.id AND i.active = 1
       JOIN item_prices pr ON pr.item_id = i.id AND pr.currency = ?
       WHERE p.active = 1
       ORDER BY p.id DESC, i.id`,
    ).all(currency);
    const extraPhotos = db.prepare('SELECT photo FROM item_photos WHERE item_id = ? ORDER BY position, id');
    const byProduct = new Map();
    for (const row of rows) {
      let p = byProduct.get(row.pid);
      if (!p) {
        p = { id: row.pid, name: row.pname, description: row.description, category: row.category, photo_url: null, photos: [], variants: [] };
        byProduct.set(row.pid, p);
      }
      if (!p.photo_url && row.photo) p.photo_url = `/uploads/${row.photo}`;
      if (row.photo && !p.photos.includes(`/uploads/${row.photo}`)) p.photos.push(`/uploads/${row.photo}`);
      for (const x of extraPhotos.all(row.id)) if (!p.photos.includes(`/uploads/${x.photo}`)) p.photos.push(`/uploads/${x.photo}`);
      p.variants.push({
        id: row.id, size: row.size, color: row.color,
        label: [row.size, row.color].filter(Boolean).join(' / ') || 'Standard',
        price: row.amount, in_stock: row.quantity > 0,
        max_qty: Math.min(row.quantity, 20), // exact stock levels are not public
      });
    }
    res.json({ currency, products: [...byProduct.values()] });
  });

  r.post('/orders', orderLimit, wrap(async (req, res) => {
    const body = req.body ?? {};
    const currency = String(body.currency || 'NPR').toUpperCase();
    const method = str(body.payment_method, 30);
    // Check the method first so a bad choice never reserves stock.
    const allowed = payments.availableMethods({ currency, total: Number.MAX_SAFE_INTEGER });
    if (!allowed.some((m) => m.id === method)) throw new HttpError(400, 'Choose a payment method');

    const { id, publicToken, duplicate } = createOrder(ctx, body, { source: 'web', userId: req.user?.role === 'customer' ? req.user.id : null });
    if (duplicate) {
      const existing = db.prepare('SELECT status, payment_status FROM orders WHERE id = ?').get(id);
      let instruction = null;
      if (existing.status === 'pending' && existing.payment_status === 'unpaid') {
        try { instruction = (await payments.start(id, method)).instruction; } catch { /* customer can retry from the order page */ }
      }
      return res.status(200).json({ order: loadOrder(db, id), token: publicToken, instruction, payment_error: null });
    }
    tracker.audit(req, 'order.create', 'order', id, { source: 'web', method });

    let payment = null, paymentError = null;
    try {
      payment = await payments.start(id, method);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      paymentError = e.message; // order exists and holds stock until it expires; customer can retry
    }
    const order = loadOrder(db, id);
    res.status(201).json({ order, token: publicToken, instruction: payment?.instruction ?? null, payment_error: paymentError });
  }));

  function findOrder(req) {
    const number = str(req.params.number, 30);
    const o = db.prepare('SELECT * FROM orders WHERE number = ?').get(number);
    const token = str(req.query.token ?? req.body?.token, 64);
    const ownsByAccount = req.user && o?.user_id === req.user.id;
    if (!o || !(ownsByAccount || (token && safeEqual(token, o.public_token)))) throw new HttpError(404, 'Order not found');
    return o;
  }

  r.get('/orders/:number', lookupLimit, (req, res) => {
    const o = findOrder(req);
    const order = loadOrder(db, o.id);
    const payable = o.status === 'pending' && o.payment_status === 'unpaid';
    res.json({
      order,
      methods: payable ? payments.availableMethods({ currency: o.currency, total: o.total }) : [],
    });
  });

  r.post('/orders/:number/pay', lookupLimit, wrap(async (req, res) => {
    const o = findOrder(req);
    const allowed = payments.availableMethods({ currency: o.currency, total: o.total });
    const method = str(req.body?.method, 30);
    if (!allowed.some((m) => m.id === method)) throw new HttpError(400, 'Choose a payment method');
    const out = await payments.start(o.id, method);
    res.json({ instruction: out.instruction, order: loadOrder(db, o.id) });
  }));

  r.post('/orders/:number/cancel', lookupLimit, (req, res) => {
    const o = findOrder(req);
    // Customers can only cancel before payment is taken; after that, staff handle refunds.
    if (!(o.status === 'pending' && o.payment_status === 'unpaid')) {
      throw new HttpError(409, 'This order can no longer be cancelled online. Please contact us.');
    }
    ctx.cancelOrder(o.id, { reason: 'Cancelled by customer' });
    tracker.audit(req, 'order.cancel', 'order', o.id, { by: 'customer' });
    res.json({ order: loadOrder(db, o.id) });
  });

  r.get('/my-orders', requireRole('customer', 'staff', 'admin'), (req, res) => {
    const ids = db.prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id);
    res.json(ids.map(({ id }) => loadOrder(db, id)));
  });

  return r;
}
