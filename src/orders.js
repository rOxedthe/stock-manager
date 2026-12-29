import crypto from 'node:crypto';
import { HttpError, str, tx } from './http.js';
import { toMinor } from './money.js';

const PHONE_RE = /^\+?[0-9][0-9\s-]{6,18}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NOW = () => new Date().toISOString();
const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();

/** Full order with lines, payments and shipments. `internal` keeps staff-only fields. */
export function loadOrder(db, id, { internal = false } = {}) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) return null;
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
  const payments = db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY id').all(id).map((p) => ({
    id: p.id, provider: p.provider, status: p.status, amount: p.amount, currency: p.currency,
    reference: p.reference, created_at: p.created_at,
    ...(internal ? { provider_ref: p.provider_ref } : {}),
  }));
  const shipments = db.prepare('SELECT * FROM shipments WHERE order_id = ? ORDER BY id').all(id).map((s) => ({
    ...s,
    ...(internal ? {} : { cost: undefined, note: undefined }),
    events: db.prepare('SELECT status, note, created_at FROM shipment_events WHERE shipment_id = ? ORDER BY id').all(s.id),
  }));
  const { public_token, user_id, ...rest } = o;
  return { ...rest, ...(internal ? { user_id, public_token } : {}), items, payments, shipments };
}

function cleanContact(input, { needAddress }) {
  const c = input.contact ?? {};
  const name = str(c.name, 100);
  const phone = str(c.phone, 25);
  const email = str(c.email, 200).toLowerCase();
  if (!name) throw new HttpError(400, 'Name is required');
  if (!PHONE_RE.test(phone)) throw new HttpError(400, 'Enter a valid phone number');
  if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  const s = input.shipping ?? {};
  const address = str(s.address, 300), city = str(s.city, 80), district = str(s.district, 80);
  if (needAddress && (!address || !city)) throw new HttpError(400, 'Delivery address and city are required');
  return { name, phone, email, address, city, district, note: str(input.note, 500) };
}

/** Check a discount code for an order; returns { id, code, amount } (minor units) or throws a clear message. */
export function checkDiscount(db, raw, currency, subtotal) {
  const code = String(raw ?? '').trim();
  if (!code) return null;
  const d = db.prepare('SELECT * FROM discount_codes WHERE code = ?').get(code);
  if (!d || !d.active) throw new HttpError(400, `The code ${code} is not valid`);
  if (d.ends_at && d.ends_at < new Date().toISOString()) throw new HttpError(400, `The code ${d.code} has expired`);
  if (d.max_uses != null && d.uses >= d.max_uses) throw new HttpError(400, `The code ${d.code} has been used up`);
  if (d.kind === 'amount' && currency !== 'NPR') throw new HttpError(400, `The code ${d.code} only works when paying in NPR`);
  if (d.min_total && currency === 'NPR' && subtotal < d.min_total) throw new HttpError(400, `The code ${d.code} needs an order of at least Rs ${d.min_total / 100}`);
  const amount = Math.min(subtotal, d.kind === 'percent' ? Math.round((subtotal * Math.min(d.value, 100)) / 100) : d.value);
  return { id: d.id, code: d.code, amount, kind: d.kind, value: d.value };
}

/**
 * Create an order and reserve stock in one transaction.
 * Stock is taken immediately so two customers can't buy the last unit;
 * it is returned if the order is cancelled or the payment window expires.
 */
export function createOrder({ db, config }, input, { source = 'web', userId = null } = {}) {
  const currency = String(input.currency || 'NPR').toUpperCase();
  if (!config.currencies.includes(currency)) throw new HttpError(400, 'Unsupported currency');
  const fulfilment = input.fulfilment === 'pickup' ? 'pickup' : 'delivery';
  const c = cleanContact(input, { needAddress: fulfilment === 'delivery' });

  const rawLines = Array.isArray(input.items) ? input.items : [];
  if (rawLines.length < 1 || rawLines.length > 50) throw new HttpError(400, 'Add between 1 and 50 items');
  const lines = new Map();
  for (const l of rawLines) {
    const id = Number(l?.item_id), qty = Number(l?.quantity);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Invalid item');
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) throw new HttpError(400, 'Quantity must be a whole number of 1 or more');
    lines.set(id, (lines.get(id) ?? 0) + qty);
  }

  const clientRef = typeof input.client_ref === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(input.client_ref) ? input.client_ref : null;
  const publicToken = crypto.randomBytes(16).toString('hex');
  let duplicate = false;
  const id = tx(db, () => {
    // Same checkout sent twice (connection dropped, customer tapped again): return the first order.
    if (clientRef) {
      const prev = db.prepare('SELECT id FROM orders WHERE client_ref = ?').get(clientRef);
      if (prev) { duplicate = true; return prev.id; }
    }
    const prepared = [];
    let subtotal = 0;
    for (const [itemId, qty] of lines) {
      const item = db.prepare(
        `SELECT i.*, p.name AS product_name, p.active AS product_active
         FROM items i LEFT JOIN products p ON p.id = i.product_id WHERE i.id = ?`,
      ).get(itemId);
      if (!item || !item.active || (item.product_id && !item.product_active)) {
        throw new HttpError(400, 'An item in your order is no longer available', { item_id: itemId });
      }
      const price = db.prepare('SELECT amount FROM item_prices WHERE item_id = ? AND currency = ?').get(itemId, currency);
      const label = item.product_name || item.name;
      if (!price) throw new HttpError(400, `${label} is not sold in ${currency}`, { item_id: itemId });
      if (item.quantity < qty) {
        throw new HttpError(409, `Only ${item.quantity} of ${label} left`, { item_id: itemId, available: item.quantity });
      }
      const taken = db.prepare(
        "UPDATE items SET quantity = quantity - ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND quantity >= ?",
      ).run(qty, itemId, qty);
      if (!taken.changes) throw new HttpError(409, `Only ${item.quantity} of ${label} left`, { item_id: itemId });
      const lineTotal = price.amount * qty;
      subtotal += lineTotal;
      prepared.push({
        itemId, qty, name: label, sku: item.sku, cost: item.cost,
        variant: [item.size, item.color].filter(Boolean).join(' / '), unit: price.amount, lineTotal,
      });
    }
    const shipping = fulfilment === 'delivery' ? toMinor(config.shippingFees?.[currency] ?? 0) : 0;
    const disc = input.discount_code ? checkDiscount(db, input.discount_code, currency, subtotal) : null;
    if (disc) db.prepare('UPDATE discount_codes SET uses = uses + 1 WHERE id = ?').run(disc.id);
    const discount = disc?.amount ?? 0;
    const info = db.prepare(
      `INSERT INTO orders (number, public_token, user_id, source, fulfilment, currency, subtotal, shipping_fee, total,
                           contact_name, contact_phone, contact_email, ship_address, ship_city, ship_district, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'TMP-' + crypto.randomUUID(), publicToken, userId, source, fulfilment, currency, subtotal, shipping, subtotal - discount + shipping,
      c.name, c.phone, c.email, c.address, c.city, c.district, c.note, inMinutes(config.pendingOrderMinutes),
    );
    const orderId = Number(info.lastInsertRowid);
    if (clientRef) db.prepare('UPDATE orders SET client_ref = ? WHERE id = ?').run(clientRef, orderId);
    if (disc) db.prepare('UPDATE orders SET discount_code = ?, discount = ? WHERE id = ?').run(disc.code, discount, orderId);
    const number = `ORD-${String(orderId).padStart(6, '0')}`;
    db.prepare('UPDATE orders SET number = ? WHERE id = ?').run(number, orderId);
    for (const l of prepared) {
      db.prepare(
        'INSERT INTO order_items (order_id, item_id, name, sku, variant, unit_price, quantity, line_total, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(orderId, l.itemId, l.name, l.sku, l.variant, l.unit, l.qty, l.lineTotal, l.cost ?? null);
      db.prepare('INSERT INTO stock_movements (item_id, delta, reason, order_id) VALUES (?, ?, ?, ?)')
        .run(l.itemId, -l.qty, `Order ${number}`, orderId);
    }
    return orderId;
  });
  if (duplicate) return { id, publicToken: db.prepare('SELECT public_token FROM orders WHERE id = ?').get(id).public_token, duplicate };
  return { id, publicToken, duplicate };
}

/** Return the stock of an order's lines to inventory. Caller must be inside a transaction. */
export function restockOrder(db, order, reason) {
  const lines = db.prepare('SELECT item_id, quantity FROM order_items WHERE order_id = ? AND item_id IS NOT NULL').all(order.id);
  for (const l of lines) {
    db.prepare("UPDATE items SET quantity = quantity + ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
      .run(l.quantity, l.item_id);
    db.prepare('INSERT INTO stock_movements (item_id, delta, reason, order_id) VALUES (?, ?, ?, ?)')
      .run(l.item_id, l.quantity, reason, order.id);
  }
}

const ACTIVE_SHIPMENT = "('booked','picked_up','in_transit','out_for_delivery')";

export function cancelOrder({ db }, orderId, { reason = '' } = {}) {
  return tx(db, () => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!o) throw new HttpError(404, 'Order not found');
    if (o.status === 'cancelled') return o; // idempotent
    if (!['pending', 'confirmed', 'packed'].includes(o.status)) {
      throw new HttpError(409, `A ${o.status} order can't be cancelled`);
    }
    const live = db.prepare(`SELECT 1 FROM shipments WHERE order_id = ? AND status IN ${ACTIVE_SHIPMENT}`).get(orderId);
    if (live) throw new HttpError(409, 'Cancel or complete the shipment first');
    restockOrder(db, o, `Cancelled ${o.number}${reason ? `: ${reason}` : ''}`);
    db.prepare("UPDATE payments SET status = 'cancelled', updated_at = ? WHERE order_id = ? AND status IN ('initiated','pending')")
      .run(NOW(), orderId);
    // Money already received must be refunded by staff in the provider's merchant portal.
    const flag = o.payment_status === 'paid' ? 'refund_needed' : o.flag;
    db.prepare("UPDATE orders SET status = 'cancelled', flag = ?, expires_at = NULL, updated_at = ? WHERE id = ?")
      .run(flag, NOW(), orderId);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  });
}

/**
 * Cancel unpaid orders whose payment window has passed, releasing their stock.
 * Before cancelling, ask the payment provider whether the customer actually paid
 * (the browser may have closed before we got the callback). If the provider can't
 * be reached we skip the order and try again next run, rather than cancel a paid one.
 */
export async function sweepExpired(ctx) {
  const { db, payments } = ctx;
  const due = db.prepare(
    "SELECT id FROM orders WHERE status = 'pending' AND payment_status = 'unpaid' AND expires_at IS NOT NULL AND expires_at < ?",
  ).all(NOW());
  let cancelled = 0, settled = 0;
  for (const { id } of due) {
    try {
      const paid = await payments.reconcileOrder(id);
      if (paid) { settled++; continue; }
      cancelOrder(ctx, id, { reason: 'Payment not received in time' });
      cancelled++;
    } catch (e) {
      ctx.tracker?.issue({ kind: 'payment', message: `Expiry sweep skipped order ${id}: ${e.message}`, severity: 'warning' });
    }
  }
  return { cancelled, settled };
}
