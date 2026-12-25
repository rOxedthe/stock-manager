import express from 'express';
import { HttpError, wrap, str, parseId } from '../http.js';
import { createOrder, loadOrder } from '../orders.js';
import { requireStaff, requireAdmin } from '../auth.js';
import { toMajor } from '../money.js';
import { SHIPMENT_STATUSES } from '../shipments.js';

/** CSV cell: quoted, and text starting with = + - @ is neutralised so Excel never runs it as a formula. */
const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
function sendCsv(res, name, headers, rows) {
  const body = '\ufeff' + [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(body);
}

function dateRange(q) {
  const parse = (v) => {
    if (!v) return null;
    const t = Date.parse(String(v));
    if (Number.isNaN(t)) throw new HttpError(400, 'Invalid date');
    return new Date(t).toISOString();
  };
  return { from: parse(q.from) ?? '0000', to: parse(q.to) ?? '9999' };
}

export function ordersRouter(ctx) {
  const { db, payments, shipments, tracker } = ctx;
  const r = express.Router();
  r.use(requireStaff);

  r.get('/', (req, res) => {
    const where = [], params = [];
    if (req.query.status) { where.push('status = ?'); params.push(str(req.query.status, 20)); }
    if (req.query.payment_status) { where.push('payment_status = ?'); params.push(str(req.query.payment_status, 20)); }
    if (req.query.flag) { where.push('flag = ?'); params.push(str(req.query.flag, 30)); }
    if (req.query.q) {
      // instr, not LIKE: Cloudflare caps LIKE patterns at 50 bytes.
      where.push("instr(lower(number || char(10) || contact_name || char(10) || contact_phone), lower(?)) > 0");
      params.push(str(req.query.q, 60));
    }
    const rows = db.prepare(
      `SELECT id, number, status, payment_status, fulfilment, currency, total, contact_name, contact_phone, flag, source, created_at
       FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`,
    ).all(...params);
    res.json(rows);
  });

  // Counter / phone orders entered by staff.
  r.post('/', wrap(async (req, res) => {
    const body = req.body ?? {};
    const method = str(body.payment_method, 30);
    const currency = String(body.currency || 'NPR').toUpperCase();
    if (!payments.availableMethods({ currency, total: Number.MAX_SAFE_INTEGER, staff: true }).some((m) => m.id === method)) {
      throw new HttpError(400, 'Choose a payment method');
    }
    const { id } = createOrder(ctx, body, { source: 'staff' });
    tracker.audit(req, 'order.create', 'order', id, { source: 'staff', method });
    let payment = null, paymentError = null;
    try { payment = await payments.start(id, method, { staff: true }); }
    catch (e) { if (!(e instanceof HttpError)) throw e; paymentError = e.message; }
    res.status(201).json({ order: loadOrder(db, id, { internal: true }), instruction: payment?.instruction ?? null, payment_error: paymentError });
  }));

  r.get('/:id', (req, res) => {
    const o = loadOrder(db, parseId(req.params.id), { internal: true });
    if (!o) throw new HttpError(404, 'Order not found');
    res.json(o);
  });

  r.post('/:id/cancel', (req, res) => {
    const id = parseId(req.params.id);
    ctx.cancelOrder(id, { reason: str(req.body?.reason, 200) });
    tracker.audit(req, 'order.cancel', 'order', id, { reason: str(req.body?.reason, 200) });
    res.json(loadOrder(db, id, { internal: true }));
  });

  // Limited manual transitions; shipping states are driven by shipments.
  r.post('/:id/status', (req, res) => {
    const id = parseId(req.params.id);
    const status = req.body?.status;
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw new HttpError(404, 'Order not found');
    const ok = (status === 'packed' && o.status === 'confirmed') ||
      (status === 'delivered' && o.fulfilment === 'pickup' && ['confirmed', 'packed'].includes(o.status) && ['paid', 'cod'].includes(o.payment_status));
    if (!ok) throw new HttpError(409, `Can't move a ${o.status} order to ${status}`);
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
    if (status === 'delivered' && o.payment_status === 'cod') payments.settleCod(id, 'COD-PICKUP');
    tracker.audit(req, 'order.status', 'order', id, { from: o.status, to: status });
    res.json(loadOrder(db, id, { internal: true }));
  });

  // Give a customer an online payment link/QR for an existing unpaid order.
  r.post('/:id/pay', wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const out = await payments.start(id, str(req.body?.method, 30), { staff: true });
    tracker.audit(req, 'payment.start', 'order', id, { method: str(req.body?.method, 30) });
    res.json({ instruction: out.instruction, order: loadOrder(db, id, { internal: true }) });
  }));

  r.post('/:id/refunded', (req, res) => {
    const id = parseId(req.params.id);
    payments.markRefunded(id, str(req.body?.note, 200));
    tracker.audit(req, 'order.refunded', 'order', id, { note: str(req.body?.note, 200) });
    res.json(loadOrder(db, id, { internal: true }));
  });

  r.post('/:id/shipments', (req, res) => {
    const id = parseId(req.params.id);
    const s = shipments.create(id, req.body ?? {});
    tracker.audit(req, 'shipment.create', 'order', id, { shipment: s.id, courier: s.courier });
    res.status(201).json(s);
  });

  return r;
}

export function paymentsRouter(ctx) {
  const { payments, tracker } = ctx;
  const r = express.Router();

  // Provider redirects. These only *trigger* verification with the provider; the URL itself proves nothing.
  const back = (res, out) => res.redirect(303, out ? `/shop/order.html?o=${encodeURIComponent(out.number)}&t=${out.token}` : '/shop/');
  r.get('/:provider/return/:ref', wrap(async (req, res) => {
    back(res, await payments.handleReturn(str(req.params.provider, 20), str(req.params.ref, 60), { ...req.query }));
  }));
  r.get('/:provider/failure/:ref', wrap(async (req, res) => {
    back(res, await payments.handleReturn(str(req.params.provider, 20), str(req.params.ref, 60), { ...req.query, failure: true }));
  }));

  r.post('/:id/confirm', requireStaff, (req, res) => {
    const id = parseId(req.params.id);
    const out = payments.confirmManual(id, { reference: str(req.body?.reference, 80) });
    tracker.audit(req, 'payment.confirm', 'payment', id, { reference: str(req.body?.reference, 80) });
    res.json({ payment_status: out.payment.status, order_id: out.order.id });
  });

  return r;
}

export function shipmentsRouter(ctx) {
  const { db, shipments, tracker } = ctx;
  const r = express.Router();

  // Courier -> us. Signature protected, no session.
  r.post('/webhook', (req, res) => {
    try {
      const out = shipments.handleWebhook(req.rawBody, req.get('x-signature'), req.body);
      res.json({ ok: true, ignored: !!out.ignored });
    } catch (e) {
      if (e.status && e.status !== 404 && e.status !== 401) tracker.issue({ kind: 'courier', message: `Courier webhook: ${e.message}`, severity: 'warning' });
      throw e;
    }
  });

  r.use(requireStaff);

  r.get('/', (req, res) => {
    const where = [], params = [];
    if (req.query.status) { where.push('s.status = ?'); params.push(str(req.query.status, 20)); }
    if (req.query.cod === 'pending') where.push("s.status = 'delivered' AND s.cod_amount > 0 AND s.cod_remitted_at IS NULL");
    const rows = db.prepare(
      `SELECT s.*, o.number AS order_number, o.contact_name, o.contact_phone, o.ship_city, o.currency
       FROM shipments s JOIN orders o ON o.id = s.order_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.id DESC LIMIT 200`,
    ).all(...params);
    res.json(rows);
  });

  r.patch('/:id', (req, res) => {
    const id = parseId(req.params.id);
    const status = req.body?.status;
    if (!SHIPMENT_STATUSES.includes(status)) throw new HttpError(400, 'Unknown shipment status');
    const out = shipments.updateStatus(id, status, {
      note: str(req.body?.note, 300), force: true, restock: !!req.body?.restock,
    });
    tracker.audit(req, 'shipment.status', 'shipment', id, { status, restock: !!req.body?.restock });
    res.json(out.shipment);
  });

  r.post('/:id/cod-remitted', (req, res) => {
    const id = parseId(req.params.id);
    const s = shipments.remitCod(id);
    tracker.audit(req, 'shipment.cod_remitted', 'shipment', id, { amount: s.cod_amount });
    res.json(s);
  });

  return r;
}

export function productsRouter(ctx) {
  const { db, tracker } = ctx;
  const r = express.Router();
  r.use(requireStaff);

  r.get('/', (_req, res) => {
    const products = db.prepare('SELECT * FROM products ORDER BY id DESC LIMIT 500').all();
    const items = db.prepare('SELECT id, product_id, size, color, sku, quantity, active FROM items WHERE product_id IS NOT NULL ORDER BY id').all();
    res.json(products.map((p) => ({ ...p, variants: items.filter((i) => i.product_id === p.id) })));
  });

  r.post('/', (req, res) => {
    const name = str(req.body?.name, 200);
    if (!name) throw new HttpError(400, 'Name is required');
    const info = db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)')
      .run(name, str(req.body?.category, 80), str(req.body?.description, 2000));
    const id = Number(info.lastInsertRowid);
    tracker.audit(req, 'product.create', 'product', id, { name });
    res.status(201).json(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
  });

  r.patch('/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) throw new HttpError(404, 'Product not found');
    const sets = [], vals = [];
    if (req.body?.name !== undefined) {
      const n = str(req.body.name, 200);
      if (!n) throw new HttpError(400, 'Name is required');
      sets.push('name = ?'); vals.push(n);
    }
    if (req.body?.category !== undefined) { sets.push('category = ?'); vals.push(str(req.body.category, 80)); }
    if (req.body?.description !== undefined) { sets.push('description = ?'); vals.push(str(req.body.description, 2000)); }
    if (req.body?.active !== undefined) { sets.push('active = ?'); vals.push(req.body.active ? 1 : 0); }
    if (sets.length) {
      db.prepare(`UPDATE products SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(...vals, id);
    }
    tracker.audit(req, 'product.update', 'product', id, { fields: Object.keys(req.body ?? {}) });
    res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
  });

  return r;
}

export function reportsRouter(ctx) {
  const { db } = ctx;
  const r = express.Router();
  r.use(requireStaff);

  r.get('/summary', (req, res) => {
    const { from, to } = dateRange(req.query);
    const live = "status <> 'cancelled' AND created_at >= ? AND created_at <= ?";
    const byCurrency = db.prepare(
      `SELECT currency, COUNT(*) orders, SUM(total) gross,
              SUM(CASE WHEN payment_status = 'paid' THEN total ELSE 0 END) paid,
              SUM(CASE WHEN payment_status = 'cod' THEN total ELSE 0 END) cod_outstanding
       FROM orders WHERE ${live} GROUP BY currency`,
    ).all(from, to);
    const byStatus = db.prepare('SELECT status, COUNT(*) n FROM orders WHERE created_at >= ? AND created_at <= ? GROUP BY status').all(from, to);
    const byProvider = db.prepare(
      "SELECT provider, currency, COUNT(*) payments, SUM(amount) amount FROM payments WHERE status = 'paid' AND created_at >= ? AND created_at <= ? GROUP BY provider, currency",
    ).all(from, to);
    const topItems = db.prepare(
      `SELECT oi.name, oi.variant, SUM(oi.quantity) units FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE o.status <> 'cancelled' AND o.created_at >= ? AND o.created_at <= ? GROUP BY oi.name, oi.variant ORDER BY units DESC LIMIT 10`,
    ).all(from, to);
    const attention = {
      refund_needed: db.prepare("SELECT COUNT(*) n FROM orders WHERE flag = 'refund_needed'").get().n,
      awaiting_qr_confirmation: db.prepare("SELECT COUNT(*) n FROM payments WHERE provider = 'manual_qr' AND status = 'pending'").get().n,
      open_issues: db.prepare("SELECT COUNT(*) n FROM issues WHERE status = 'open'").get().n,
    };
    res.json({ range: { from, to }, by_currency: byCurrency, by_status: byStatus, by_payment_provider: byProvider, top_items: topItems, attention });
  });

  r.get('/stock', (req, res) => {
    const threshold = Math.max(0, Math.min(Number(req.query.low) || 3, 1000));
    const items = db.prepare(
      `SELECT i.id, COALESCE(p.name, i.name) AS name, i.size, i.color, i.sku, i.quantity, i.active, i.reorder_level
       FROM items i LEFT JOIN products p ON p.id = i.product_id ORDER BY i.quantity, name`,
    ).all();
    const value = db.prepare(
      "SELECT SUM(i.quantity * pr.amount) AS v FROM items i JOIN item_prices pr ON pr.item_id = i.id AND pr.currency = 'NPR'",
    ).get().v ?? 0;
    res.json({
      threshold,
      total_units: items.reduce((n, i) => n + i.quantity, 0),
      out_of_stock: items.filter((i) => i.quantity === 0),
      low_stock: items.filter((i) => i.quantity > 0 && i.quantity <= (i.reorder_level || threshold)),
      retail_value_npr: toMajor(value),
    });
  });

  // Daily series for the dashboard charts, grouped by local (Nepal, UTC+5:45) day. Every day in the
  // range is present, zero-filled, so charts never skip a day.
  r.get('/timeseries', (req, res) => {
    const days = Math.max(7, Math.min(Number(req.query.days) || 30, 365));
    const offsetMin = Number(process.env.TZ_OFFSET_MINUTES ?? 345);
    const shift = `'${offsetMin >= 0 ? '+' : '-'}${Math.abs(offsetMin)} minutes'`;
    const localDay = (col) => `substr(datetime(${col}, ${shift}), 1, 10)`;
    const todayLocal = new Date(Date.now() + offsetMin * 60_000).toISOString().slice(0, 10);
    const keys = [];
    for (let i = days - 1; i >= 0; i--) keys.push(new Date(Date.parse(todayLocal) - i * 864e5).toISOString().slice(0, 10));
    const from = keys[0];
    const sales = db.prepare(
      `SELECT ${localDay('created_at')} d, COUNT(*) orders,
              SUM(CASE WHEN currency = 'NPR' THEN total ELSE 0 END) npr
       FROM orders WHERE status NOT IN ('cancelled') AND ${localDay('created_at')} >= ? GROUP BY d`,
    ).all(from);
    const moves = db.prepare(
      `SELECT ${localDay('created_at')} d,
              SUM(CASE WHEN delta > 0 THEN delta ELSE 0 END) units_in,
              SUM(CASE WHEN delta < 0 THEN -delta ELSE 0 END) units_out
       FROM stock_movements WHERE ${localDay('created_at')} >= ? GROUP BY d`,
    ).all(from);
    // In-store sales (Quick Sale) count towards sales too.
    const store = db.prepare(
      `SELECT ${localDay('created_at')} d, COUNT(*) n, SUM(total) npr FROM sales WHERE status = 'done' AND ${localDay('created_at')} >= ? GROUP BY d`,
    ).all(from);
    const stMap = new Map(store.map((r) => [r.d, r]));
    const sMap = new Map(sales.map((r) => [r.d, r]));
    const mMap = new Map(moves.map((r) => [r.d, r]));
    const byCategory = db.prepare(
      `SELECT CASE WHEN TRIM(category) = '' THEN 'Uncategorised' ELSE category END AS category,
              SUM(quantity) units, COUNT(*) items
       FROM items GROUP BY 1 ORDER BY units DESC`,
    ).all();
    const totals = db.prepare(
      `SELECT COUNT(*) items, COALESCE(SUM(quantity),0) units,
              SUM(CASE WHEN quantity = 0 THEN 1 ELSE 0 END) out_of_stock,
              SUM(CASE WHEN quantity > 0 AND quantity <= CASE WHEN reorder_level > 0 THEN reorder_level ELSE 3 END THEN 1 ELSE 0 END) low_stock
       FROM items`,
    ).get();
    res.json({
      days: keys.map((d) => ({
        date: d,
        orders: sMap.get(d)?.orders ?? 0,
        sales_npr: (sMap.get(d)?.npr ?? 0) + (stMap.get(d)?.npr ?? 0),
        store_sales: stMap.get(d)?.n ?? 0,
        units_in: mMap.get(d)?.units_in ?? 0,
        units_out: mMap.get(d)?.units_out ?? 0,
      })),
      by_category: byCategory,
      totals: { ...totals, out_of_stock: totals.out_of_stock ?? 0, low_stock: totals.low_stock ?? 0 },
      generated_at: new Date().toISOString(),
    });
  });

  r.get('/export/items.csv', (req, res) => {
    const rows = db.prepare(
      `SELECT i.*, (SELECT amount FROM item_prices WHERE item_id = i.id AND currency = 'NPR') npr
       FROM items i ORDER BY i.name, i.size, i.color`,
    ).all();
    req.app.locals.ctx?.tracker?.audit(req, 'export.items', 'report', '', { rows: rows.length });
    sendCsv(res, 'stock', ['Name', 'Class', 'Subclass', 'Size', 'Colour', 'SKU', 'Barcode', 'Quantity', 'Low-stock level', 'Price NPR', 'In shop', 'Updated'],
      rows.map((i) => [i.name, i.category, i.subclass, i.size, i.color, i.sku, i.barcode ?? '', i.quantity, i.reorder_level || '', i.npr != null ? toMajor(i.npr) : '', i.active ? 'yes' : 'no', i.updated_at]));
  });

  r.get('/export/orders.csv', (req, res) => {
    const { from, to } = dateRange(req.query);
    const rows = db.prepare(
      `SELECT o.*, (SELECT GROUP_CONCAT(oi.quantity || ' x ' || oi.name || CASE WHEN oi.variant <> '' THEN ' (' || oi.variant || ')' ELSE '' END, '; ')
                    FROM order_items oi WHERE oi.order_id = o.id) lines
       FROM orders o WHERE o.created_at >= ? AND o.created_at <= ? ORDER BY o.id DESC`,
    ).all(from, to);
    req.app.locals.ctx?.tracker?.audit(req, 'export.orders', 'report', '', { rows: rows.length });
    sendCsv(res, 'orders', ['Order', 'Date', 'Status', 'Payment', 'Fulfilment', 'Currency', 'Total', 'Customer', 'Phone', 'City', 'Items'],
      rows.map((o) => [o.number, o.created_at, o.status, o.payment_status, o.fulfilment, o.currency, toMajor(o.total), o.contact_name, o.contact_phone, o.ship_city, o.lines ?? '']));
  });

  // Cash that couriers have collected for us but not yet handed over.
  r.get('/cod', (_req, res) => {
    const rows = db.prepare(
      `SELECT s.id, s.courier, s.tracking_number, s.cod_amount, s.updated_at AS delivered_at, o.number AS order_number, o.currency
       FROM shipments s JOIN orders o ON o.id = s.order_id
       WHERE s.status = 'delivered' AND s.cod_amount > 0 AND s.cod_remitted_at IS NULL ORDER BY s.courier, s.id`,
    ).all();
    const byCourier = {};
    for (const s of rows) byCourier[s.courier] = (byCourier[s.courier] ?? 0) + s.cod_amount;
    res.json({ shipments: rows, owed_by_courier: byCourier });
  });

  r.get('/ai-usage', requireAdmin, (req, res) => {
    const { from, to } = dateRange(req.query);
    const q = (sql) => db.prepare(sql).all(from, to);
    const where = 'WHERE at >= ? AND at <= ?';
    res.json({
      range: { from, to },
      totals: q(`SELECT COUNT(*) calls, COALESCE(SUM(input_tokens),0) input_tokens, COALESCE(SUM(output_tokens),0) output_tokens,
                        COALESCE(SUM(cost_micros),0) cost_micros, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) failures
                 FROM ai_usage ${where}`)[0],
      by_feature: q(`SELECT feature, model, COUNT(*) calls, SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens, SUM(cost_micros) cost_micros
                     FROM ai_usage ${where} GROUP BY feature, model ORDER BY calls DESC`),
      by_day: q(`SELECT substr(at,1,10) day, COUNT(*) calls, SUM(cost_micros) cost_micros FROM ai_usage ${where} GROUP BY day ORDER BY day`),
      note: 'cost_micros is millionths of a US dollar. AI features record usage with tracker.aiUsage().',
    });
  });

  return r;
}
