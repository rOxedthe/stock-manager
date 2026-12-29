// In the shop: Quick Sale, end-of-day cash close, profit (admins) and stock counts.
import crypto from 'node:crypto';
import express from 'express';
import { HttpError, str, parseId, tx } from '../http.js';
import { requireStaff, requireAdmin } from '../auth.js';
import { toMinor, toMajor } from '../money.js';

const OFFSET_MIN = Number(globalThis.process?.env?.TZ_OFFSET_MINUTES ?? 345); // Nepal
const SHIFT = `'${OFFSET_MIN >= 0 ? '+' : '-'}${Math.abs(OFFSET_MIN)} minutes'`;
const localDay = (col) => `substr(datetime(${col}, ${SHIFT}), 1, 10)`;
const today = () => new Date(Date.now() + OFFSET_MIN * 60_000).toISOString().slice(0, 10);
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const PAY = ['cash', 'qr', 'card'];
const variantOf = (i) => [i.size, i.color].filter(Boolean).join(' / ');
const major = (v) => (v == null ? null : toMajor(v));
const localDayOf = (iso) => new Date(Date.parse(iso) + OFFSET_MIN * 60_000).toISOString().slice(0, 10);

export function storeRouter({ db, audit, getItem }) {
  const r = express.Router();
  r.use(requireStaff);

  const saleOut = (s) => s && {
    ...s, subtotal: major(s.subtotal), discount: major(s.discount), total: major(s.total), cash_given: major(s.cash_given),
    change: s.cash_given != null ? major(s.cash_given - s.total) : null,
    returns: db.prepare('SELECT id, number, refund, method, created_at FROM returns WHERE sale_id = ? ORDER BY id').all(s.id).map((x) => ({ ...x, refund: major(x.refund) })),
    items: db.prepare('SELECT l.id, l.item_id, l.name, l.variant, l.unit_price, l.quantity, l.line_total, COALESCE((SELECT SUM(quantity) FROM return_items ri WHERE ri.sale_item_id = l.id), 0) returned FROM sale_items l WHERE l.sale_id = ? ORDER BY l.id').all(s.id)
      .map((l) => ({ ...l, unit_price: major(l.unit_price), line_total: major(l.line_total) })),
    staff: db.prepare('SELECT coalesce(nullif(name, \'\'), username) n FROM users WHERE id = ?').get(s.user_id)?.n ?? '',
  };
  const getSale = (id) => db.prepare('SELECT * FROM sales WHERE id = ?').get(id);

  // ---- Quick Sale ----
  r.post('/sales', (req, res) => {
    const b = req.body ?? {};
    const ref = typeof b.client_ref === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.client_ref) ? b.client_ref : null;
    if (!PAY.includes(b.payment)) throw new HttpError(400, 'Choose how the customer paid');
    if (!Array.isArray(b.items) || !b.items.length) throw new HttpError(400, 'Add at least one item');
    if (b.items.length > 100) throw new HttpError(400, 'Too many lines in one sale');
    const result = tx(db, () => {
      // Same sale sent twice (connection dropped): return the first one.
      const dup = ref && db.prepare('SELECT * FROM sales WHERE client_ref = ?').get(ref);
      if (dup) return { sale: dup, dup: true };
      const lines = [];
      for (const raw of b.items) {
        const qty = Number(raw.quantity);
        if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) throw new HttpError(400, 'Quantity must be a whole number, 1 or more');
        const item = getItem.get(parseId(raw.item_id));
        if (!item) throw new HttpError(400, 'An item in this sale no longer exists');
        const listed = db.prepare("SELECT amount FROM item_prices WHERE item_id = ? AND currency = 'NPR'").get(item.id)?.amount;
        const price = raw.unit_price === undefined || raw.unit_price === null || raw.unit_price === '' ? listed : toMinor(raw.unit_price);
        if (price == null) throw new HttpError(400, `${item.name} has no price: type one in`);
        const label = [item.name, variantOf(item)].filter(Boolean).join(' ');
        const done = db.prepare(`UPDATE items SET quantity = quantity - ?, updated_at = ${NOW} WHERE id = ? AND quantity >= ?`).run(qty, item.id, qty);
        if (!done.changes) throw new HttpError(409, `Only ${item.quantity} of ${label} in stock. Correct the stock first, then sell.`, { item_id: item.id });
        lines.push({ item, qty, price, total: price * qty });
      }
      const subtotal = lines.reduce((n, l) => n + l.total, 0);
      let discount = 0;
      if (b.discount && Number(b.discount.value) > 0) {
        discount = b.discount.type === 'percent'
          ? Math.round(subtotal * Math.min(Number(b.discount.value), 100) / 100)
          : toMinor(b.discount.value);
        if (discount > subtotal) throw new HttpError(400, 'The discount is more than the total');
      }
      const total = subtotal - discount;
      let cashGiven = null;
      if (b.payment === 'cash' && b.cash_given !== undefined && b.cash_given !== '' && b.cash_given !== null) {
        cashGiven = toMinor(b.cash_given);
        if (cashGiven < total) throw new HttpError(400, 'The cash given is less than the total');
      }
      const id = Number(db.prepare(
        `INSERT INTO sales (number, user_id, payment, subtotal, discount, total, cash_given, discount_reason, note, customer, client_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('TMP-' + crypto.randomUUID(), req.user.id, b.payment, subtotal, discount, total, cashGiven,
        str(b.discount?.reason, 200), str(b.note, 300), str(b.customer, 100), ref).lastInsertRowid);
      const number = `S-${String(id).padStart(6, '0')}`;
      db.prepare('UPDATE sales SET number = ? WHERE id = ?').run(number, id);
      for (const l of lines) {
        db.prepare('INSERT INTO sale_items (sale_id, item_id, name, variant, unit_price, unit_cost, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, l.item.id, l.item.name, variantOf(l.item), l.price, l.item.cost ?? null, l.qty, l.total);
        db.prepare('INSERT INTO stock_movements (item_id, delta, reason, sale_id) VALUES (?, ?, ?, ?)').run(l.item.id, -l.qty, `Sale ${number}`, id);
      }
      return { sale: getSale(id), dup: false };
    });
    if (!result.dup) audit(req, 'sale.create', 'sale', result.sale.id, { number: result.sale.number, total: major(result.sale.total), payment: result.sale.payment });
    res.status(result.dup ? 200 : 201).json(saleOut(result.sale));
  });

  r.get('/sales', (req, res) => {
    const q = str(req.query.q, 60);
    if (q) {
      // Find a past sale by receipt number (S-000012 or just 12) or customer.
      const n = Number(q.replace(/^s-?0*/i, ''));
      const rows = db.prepare(`SELECT * FROM sales WHERE id = ? OR instr(lower(customer), lower(?)) > 0 ORDER BY id DESC LIMIT 30`).all(Number.isInteger(n) ? n : -1, q);
      return res.json(rows.map(saleOut));
    }
    const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day ?? '') ? req.query.day : today();
    const rows = db.prepare(`SELECT * FROM sales WHERE ${localDay('created_at')} = ? ORDER BY id DESC`).all(day);
    res.json(rows.map(saleOut));
  });
  r.get('/sales/:id', (req, res) => {
    const s = getSale(parseId(req.params.id));
    if (!s) throw new HttpError(404, 'Sale not found');
    res.json(saleOut(s));
  });

  // Cancel a sale (admins): the items go back into stock.
  r.post('/sales/:id/void', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    tx(db, () => {
      const s = getSale(id);
      if (!s) throw new HttpError(404, 'Sale not found');
      if (s.status === 'void') throw new HttpError(409, 'This sale is already cancelled');
      db.prepare("UPDATE sales SET status = 'void' WHERE id = ?").run(id);
      for (const l of db.prepare('SELECT * FROM sale_items WHERE sale_id = ? AND item_id IS NOT NULL').all(id)) {
        if (!getItem.get(l.item_id)) continue;
        db.prepare(`UPDATE items SET quantity = quantity + ?, updated_at = ${NOW} WHERE id = ?`).run(l.quantity, l.item_id);
        db.prepare('INSERT INTO stock_movements (item_id, delta, reason, sale_id) VALUES (?, ?, ?, ?)').run(l.item_id, l.quantity, `Sale ${s.number} cancelled`, id);
      }
    });
    audit(req, 'sale.void', 'sale', id, { reason: str(req.body?.reason, 200) });
    res.json(saleOut(getSale(id)));
  });

  // ---- End of day ----
  const daySummary = (day) => {
    const by = db.prepare(`SELECT payment, COUNT(*) n, SUM(total) total FROM sales WHERE status = 'done' AND ${localDay('created_at')} = ? GROUP BY payment`).all(day);
    const get = (p) => by.find((x) => x.payment === p) ?? { n: 0, total: 0 };
    const ref = db.prepare(`SELECT method, SUM(refund) t FROM returns WHERE ${localDay('created_at')} = ? GROUP BY method`).all(day);
    const refund = (m) => ref.find((x) => x.method === m)?.t ?? 0;
    return {
      refunds: major(ref.reduce((n, x) => n + x.t, 0)), cash_refunds: major(refund('cash')),
      cash_in_drawer: major(get('cash').total - refund('cash')),
      day, sales: by.reduce((n, x) => n + x.n, 0), total: major(by.reduce((n, x) => n + x.total, 0)),
      cash: major(get('cash').total), qr: major(get('qr').total), card: major(get('card').total),
      closes: db.prepare('SELECT c.*, coalesce(nullif(u.name, \'\'), u.username) staff FROM cash_closes c LEFT JOIN users u ON u.id = c.user_id WHERE c.day = ? ORDER BY c.id DESC').all(day)
        .map((c) => ({ ...c, expected: major(c.expected), counted: major(c.counted), difference: major(c.counted - c.expected) })),
    };
  };
  r.get('/day', (req, res) => res.json(daySummary(/^\d{4}-\d{2}-\d{2}$/.test(req.query.day ?? '') ? req.query.day : today())));
  r.post('/day/close', (req, res) => {
    const day = today();
    const s = daySummary(day);
    const counted = toMinor(req.body?.counted);
    const float = req.body?.float ? toMinor(req.body.float) : 0; // cash kept in the drawer from the start of the day
    const expected = Math.round(s.cash_in_drawer * 100) + float;
    const id = Number(db.prepare('INSERT INTO cash_closes (day, expected, counted, note, user_id) VALUES (?, ?, ?, ?, ?)')
      .run(day, expected, counted, str(req.body?.note, 300), req.user.id).lastInsertRowid);
    audit(req, 'day.close', 'cash', id, { expected: major(expected), counted: major(counted) });
    res.status(201).json(daySummary(day));
  });

  // ---- Profit (admins) ----
  r.get('/profit', requireAdmin, (req, res) => {
    const days = Math.max(1, Math.min(Number(req.query.days) || 30, 365));
    const from = new Date(Date.parse(today()) - (days - 1) * 864e5).toISOString().slice(0, 10);
    // Everything sold: shop sales + online orders (NPR) that were not cancelled.
    const lines = db.prepare(
      `SELECT i.category cls, l.quantity q, CASE WHEN s.subtotal > 0 THEN l.line_total * s.total / s.subtotal ELSE 0 END revenue, l.unit_cost cost FROM sale_items l
         JOIN sales s ON s.id = l.sale_id LEFT JOIN items i ON i.id = l.item_id
         WHERE s.status = 'done' AND ${localDay('s.created_at')} >= ?
       UNION ALL
       SELECT i.category, -ri.quantity, -ri.refund, CASE WHEN ri.restock THEN ri.unit_cost ELSE 0 END FROM return_items ri
         JOIN returns rt ON rt.id = ri.return_id LEFT JOIN items i ON i.id = ri.item_id
         WHERE ${localDay('rt.created_at')} >= ?
       UNION ALL
       SELECT i.category, l.quantity, l.line_total, l.unit_cost FROM order_items l
         JOIN orders o ON o.id = l.order_id LEFT JOIN items i ON i.id = l.item_id
         WHERE o.status <> 'cancelled' AND o.currency = 'NPR' AND ${localDay('o.created_at')} >= ?`,
    ).all(from, from, from);
    const discounts = db.prepare(`SELECT COALESCE(SUM(discount), 0) d FROM sales WHERE status = 'done' AND ${localDay('created_at')} >= ?`).get(from).d;
    const sum = (rows) => {
      const known = rows.filter((x) => x.cost != null);
      const revenue = rows.reduce((n, x) => n + x.revenue, 0);
      const cost = known.reduce((n, x) => n + x.cost * x.q, 0);
      const knownRevenue = known.reduce((n, x) => n + x.revenue, 0);
      return { units: rows.reduce((n, x) => n + x.q, 0), revenue: major(revenue), cost: major(cost), profit: major(knownRevenue - cost), missing_cost_units: rows.filter((x) => x.cost == null).reduce((n, x) => n + x.q, 0) };
    };
    const classes = [...new Set(lines.map((x) => x.cls || 'Unclassified'))];
    const stock = db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN cost IS NOT NULL THEN quantity * cost END), 0) at_cost,
              COALESCE(SUM(quantity * (SELECT amount FROM item_prices p WHERE p.item_id = items.id AND p.currency = 'NPR')), 0) at_price,
              COALESCE(SUM(CASE WHEN cost IS NULL AND quantity > 0 THEN 1 ELSE 0 END), 0) missing_cost
       FROM items`,
    ).get();
    res.json({
      days, from, discounts: major(discounts), total: sum(lines),
      by_class: classes.map((c) => ({ class: c, ...sum(lines.filter((x) => (x.cls || 'Unclassified') === c)) })).sort((a, b) => b.revenue - a.revenue),
      stock: { at_cost: major(stock.at_cost), at_price: major(stock.at_price), items_missing_cost: stock.missing_cost },
    });
  });

  // ---- Stock count ----
  const openCount = () => db.prepare("SELECT * FROM counts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  const countOut = (c) => c && {
    ...c,
    lines: db.prepare('SELECT item_id, counted, updated_at FROM count_lines WHERE count_id = ?').all(c.id),
  };
  r.get('/counts/open', (_req, res) => res.json(countOut(openCount()) ?? null));
  r.post('/counts', (req, res) => {
    const c = tx(db, () => {
      const open = openCount();
      if (open) return open;
      const id = Number(db.prepare('INSERT INTO counts (note, user_id) VALUES (?, ?)').run(str(req.body?.note, 200), req.user.id).lastInsertRowid);
      return db.prepare('SELECT * FROM counts WHERE id = ?').get(id);
    });
    audit(req, 'count.start', 'count', c.id, {});
    res.status(201).json(countOut(c));
  });
  const mustBeOpen = (id) => {
    const c = db.prepare('SELECT * FROM counts WHERE id = ?').get(parseId(id));
    if (!c) throw new HttpError(404, 'Count not found');
    if (c.status !== 'open') throw new HttpError(409, 'This count is already finished');
    return c;
  };
  // Saves one item's count as you go. counted = null removes it ("not counted yet").
  r.put('/counts/:id/lines/:itemId', (req, res) => {
    const c = mustBeOpen(req.params.id);
    const itemId = parseId(req.params.itemId);
    if (!getItem.get(itemId)) throw new HttpError(404, 'Item not found');
    const v = req.body?.counted;
    if (v === null || v === '') {
      db.prepare('DELETE FROM count_lines WHERE count_id = ? AND item_id = ?').run(c.id, itemId);
    } else {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) throw new HttpError(400, 'Count must be a whole number, 0 or more');
      db.prepare(`INSERT INTO count_lines (count_id, item_id, counted) VALUES (?, ?, ?)
                  ON CONFLICT(count_id, item_id) DO UPDATE SET counted = excluded.counted, updated_at = ${NOW}`).run(c.id, itemId, n);
    }
    res.status(204).end();
  });
  r.post('/counts/:id/apply', (req, res) => {
    const c = mustBeOpen(req.params.id);
    const reason = str(req.body?.reason, 100) || 'Stock count';
    const zeroUncounted = req.body?.uncounted === 'zero';
    const changed = tx(db, () => {
      const counted = new Map(db.prepare('SELECT item_id, counted FROM count_lines WHERE count_id = ?').all(c.id).map((l) => [l.item_id, l.counted]));
      const items = db.prepare('SELECT id, quantity FROM items').all();
      let n = 0;
      for (const it of items) {
        const target = counted.has(it.id) ? counted.get(it.id) : zeroUncounted ? 0 : null;
        if (target === null) continue;
        if (counted.has(it.id)) db.prepare('UPDATE count_lines SET system_qty = ? WHERE count_id = ? AND item_id = ?').run(it.quantity, c.id, it.id);
        const delta = target - it.quantity;
        if (!delta) continue;
        db.prepare(`UPDATE items SET quantity = ?, updated_at = ${NOW} WHERE id = ?`).run(target, it.id);
        db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(it.id, delta, `Stock count: ${reason}`);
        n++;
      }
      db.prepare(`UPDATE counts SET status = 'applied', closed_at = ${NOW}, note = ? WHERE id = ?`).run(reason, c.id);
      return n;
    });
    audit(req, 'count.apply', 'count', c.id, { changed, reason, zeroUncounted });
    res.json({ ok: true, changed });
  });
  r.delete('/counts/:id', (req, res) => {
    const c = mustBeOpen(req.params.id);
    db.prepare(`UPDATE counts SET status = 'cancelled', closed_at = ${NOW} WHERE id = ?`).run(c.id);
    audit(req, 'count.cancel', 'count', c.id, {});
    res.status(204).end();
  });

  // ---- Insights: best / worst sellers, dead stock, sales by staff ----
  // Everything sold (shop + online, NPR, not cancelled), minus returns, per item.
  const soldSince = (from) => db.prepare(
    `SELECT item_id, SUM(q) units, SUM(rev) revenue, MAX(at) last_at FROM (
       SELECT l.item_id, l.quantity q, CASE WHEN s.subtotal > 0 THEN l.line_total * s.total / s.subtotal ELSE 0 END rev, s.created_at at
         FROM sale_items l JOIN sales s ON s.id = l.sale_id WHERE s.status = 'done' AND ${localDay('s.created_at')} >= ?
       UNION ALL
       SELECT ri.item_id, -ri.quantity, -ri.refund, NULL FROM return_items ri JOIN returns rt ON rt.id = ri.return_id WHERE ${localDay('rt.created_at')} >= ?
       UNION ALL
       SELECT l.item_id, l.quantity, l.line_total, o.created_at FROM order_items l JOIN orders o ON o.id = l.order_id
         WHERE o.status <> 'cancelled' AND o.currency = 'NPR' AND ${localDay('o.created_at')} >= ?
     ) WHERE item_id IS NOT NULL GROUP BY item_id`,
  ).all(from, from, from);
  const fromDays = (days) => new Date(Date.parse(today()) - (days - 1) * 864e5).toISOString().slice(0, 10);
  const label = (i) => [i.name, [i.size, i.color].filter(Boolean).join(' / ')].filter(Boolean).join(' · ');

  r.get('/insights', (req, res) => {
    const days = Math.max(1, Math.min(Number(req.query.days) || 30, 365));
    const deadDays = [30, 60, 90].includes(Number(req.query.dead)) ? Number(req.query.dead) : 60;
    const admin = req.user.role === 'admin';
    const items = db.prepare("SELECT i.*, (SELECT amount FROM item_prices p WHERE p.item_id = i.id AND p.currency = 'NPR') price FROM items i").all();
    const sold = new Map(soldSince(fromDays(days)).map((x) => [x.item_id, x]));
    const rows = items.map((i) => ({ id: i.id, name: label(i), category: i.category || 'Unclassified', quantity: i.quantity,
      units: sold.get(i.id)?.units ?? 0, revenue: major(sold.get(i.id)?.revenue ?? 0) }));
    const best = rows.filter((x) => x.units > 0).sort((a, b) => b.units - a.units || b.revenue - a.revenue).slice(0, 10);
    const worst = rows.filter((x) => x.quantity > 0).sort((a, b) => a.units - b.units || b.quantity - a.quantity).slice(0, 10);
    // Dead stock: on the shelf but nothing sold for deadDays (and older than that, so new items do not count).
    const lastSold = new Map(soldSince('0000-00-00').map((x) => [x.item_id, x.last_at]));
    const cutoff = fromDays(deadDays);
    const dead = items.filter((i) => i.quantity > 0 && (lastSold.get(i.id) ?? i.created_at).slice(0, 10) < cutoff)
      .map((i) => ({ id: i.id, name: label(i), quantity: i.quantity, last_sold: lastSold.get(i.id) ?? null,
        value_at_price: major((i.price ?? 0) * i.quantity), ...(admin ? { value_at_cost: i.cost == null ? null : major(i.cost * i.quantity) } : {}) }))
      .sort((a, b) => b.value_at_price - a.value_at_price);
    const staff = db.prepare(
      `SELECT coalesce(nullif(u.name, ''), u.username, 'Unknown') who, COUNT(*) sales, SUM(s.total) total, SUM(s.discount) discounts
       FROM sales s LEFT JOIN users u ON u.id = s.user_id WHERE s.status = 'done' AND ${localDay('s.created_at')} >= ? GROUP BY s.user_id ORDER BY total DESC`,
    ).all(fromDays(days)).map((x) => ({ ...x, total: major(x.total), discounts: major(x.discounts) }));
    res.json({ days, dead_days: deadDays, best, worst, dead, staff });
  });

  // Monthly report for the accounts, as a spreadsheet (CSV opens in Excel).
  r.get('/export/month.csv', (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month ?? '') ? req.query.month : today().slice(0, 7);
    const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const out = [['Date', 'Type', 'Number', 'Item', 'Qty', 'Amount NPR', 'Payment', 'Staff / customer'].join(',')];
    const sales = db.prepare(
      `SELECT s.*, coalesce(nullif(u.name, ''), u.username, '') staff FROM sales s LEFT JOIN users u ON u.id = s.user_id
       WHERE substr(${localDay('s.created_at')}, 1, 7) = ? ORDER BY s.id`).all(month);
    let shop = 0, discounts = 0, refunds = 0, online = 0;
    for (const s of sales) {
      for (const l of db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(s.id)) {
        out.push([localDayOf(s.created_at), s.status === 'void' ? 'Shop sale (cancelled)' : 'Shop sale', s.number, `${l.name}${l.variant ? ` (${l.variant})` : ''}`, l.quantity, major(l.line_total), s.payment, s.staff].map(esc).join(','));
      }
      if (s.discount) out.push([localDayOf(s.created_at), 'Discount', s.number, s.discount_reason, '', -major(s.discount), s.payment, s.staff].map(esc).join(','));
      if (s.status === 'done') { shop += s.total; discounts += s.discount; }
    }
    for (const rt of db.prepare(`SELECT * FROM returns WHERE substr(${localDay('created_at')}, 1, 7) = ? ORDER BY id`).all(month)) {
      out.push([localDayOf(rt.created_at), 'Return', rt.number, rt.reason, '', -major(rt.refund), rt.method, ''].map(esc).join(','));
      refunds += rt.refund;
    }
    for (const o of db.prepare(`SELECT * FROM orders WHERE currency = 'NPR' AND status <> 'cancelled' AND substr(${localDay('created_at')}, 1, 7) = ? ORDER BY id`).all(month)) {
      out.push([localDayOf(o.created_at), 'Online order', o.number, '', '', major(o.total), o.payment_status, o.contact_name].map(esc).join(','));
      online += o.total;
    }
    out.push('', ['Summary', month].join(','), ['Shop sales (after discounts)', major(shop)].join(','), ['Discounts given', major(discounts)].join(','),
      ['Refunds', -major(refunds)].join(','), ['Online orders', major(online)].join(','), ['Total', major(shop - refunds + online)].join(','));
    audit(req, 'export.month', 'report', month, {});
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ronin-${month}.csv"`);
    res.send('\ufeff' + out.join('\r\n'));
  });

  // ---- Reorder list: what is low or out, with the last supplier ----
  r.get('/reorder', (_req, res) => {
    const rows = db.prepare(
      `SELECT i.*, (SELECT s.name FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id JOIN suppliers s ON s.id = d.supplier_id
                    WHERE di.item_id = i.id ORDER BY d.id DESC LIMIT 1) supplier,
              (SELECT s.phone FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id JOIN suppliers s ON s.id = d.supplier_id
                    WHERE di.item_id = i.id ORDER BY d.id DESC LIMIT 1) supplier_phone
       FROM items i WHERE i.active = 1 AND (i.quantity <= 0 OR (i.reorder_level > 0 AND i.quantity <= i.reorder_level))
       ORDER BY i.quantity, i.name`,
    ).all();
    res.json(rows.map((i) => ({ id: i.id, name: label(i), quantity: i.quantity, reorder_level: i.reorder_level,
      suggest: Math.max(1, (i.reorder_level || 2) * 2 - Math.max(0, i.quantity)), supplier: i.supplier ?? '', supplier_phone: i.supplier_phone ?? '' })));
  });

  // ---- Customers: everyone who bought, from shop sales (customer box) and online orders ----
  const keyOf = (name, phone) => {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.length >= 7) return 'p' + digits.slice(-10);
    const n = String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return n ? 'n' + n : null;
  };
  const splitCustomer = (text) => {
    const t = String(text ?? '');
    const phone = (t.match(/\+?\d[\d\s-]{6,}\d/) ?? [''])[0];
    return { name: t.replace(phone, '').replace(/[,;/]+/g, ' ').trim(), phone: phone.replace(/[\s-]/g, '') };
  };
  const allPurchases = () => {
    const out = [];
    for (const s of db.prepare("SELECT id, number, customer, total, status, created_at FROM sales WHERE customer <> ''").all()) {
      const c = splitCustomer(s.customer);
      out.push({ key: keyOf(c.name, c.phone), name: c.name, phone: c.phone, email: '', kind: 'shop', id: s.id, number: s.number, total: s.status === 'done' ? s.total : 0, status: s.status, at: s.created_at });
    }
    for (const o of db.prepare("SELECT id, number, contact_name, contact_phone, contact_email, total, currency, status, created_at FROM orders WHERE currency = 'NPR'").all()) {
      out.push({ key: keyOf(o.contact_name, o.contact_phone), name: o.contact_name, phone: o.contact_phone, email: o.contact_email, kind: 'online', id: o.id, number: o.number, total: o.status === 'cancelled' ? 0 : o.total, status: o.status, at: o.created_at });
    }
    return out.filter((x) => x.key);
  };
  r.get('/customers', (req, res) => {
    const q = str(req.query.q, 60).toLowerCase();
    const by = new Map();
    for (const p of allPurchases()) {
      const c = by.get(p.key) ?? { key: p.key, name: '', phone: '', email: '', visits: 0, spent: 0, last: '' };
      c.name ||= p.name; c.phone ||= p.phone; c.email ||= p.email;
      c.visits++; c.spent += p.total; if (p.at > c.last) c.last = p.at;
      by.set(p.key, c);
    }
    let list = [...by.values()];
    if (q) list = list.filter((c) => [c.name, c.phone, c.email].some((v) => String(v).toLowerCase().includes(q)));
    list.sort((a, b) => b.last.localeCompare(a.last));
    res.json(list.slice(0, 300).map((c) => ({ ...c, spent: major(c.spent) })));
  });
  r.get('/customers/:key', (req, res) => {
    const key = str(req.params.key, 80);
    const mine = allPurchases().filter((p) => p.key === key).sort((a, b) => b.at.localeCompare(a.at));
    if (!mine.length) throw new HttpError(404, 'Customer not found');
    const lines = (p) => p.kind === 'shop'
      ? db.prepare('SELECT name, variant, quantity FROM sale_items WHERE sale_id = ?').all(p.id)
      : db.prepare('SELECT name, variant, quantity FROM order_items WHERE order_id = ?').all(p.id);
    res.json({
      key, name: mine.find((p) => p.name)?.name ?? '', phone: mine.find((p) => p.phone)?.phone ?? '', email: mine.find((p) => p.email)?.email ?? '',
      spent: major(mine.reduce((n, p) => n + p.total, 0)),
      purchases: mine.map((p) => ({ kind: p.kind, id: p.id, number: p.number, total: major(p.total), status: p.status, at: p.at, items: lines(p) })),
    });
  });

  // ---- Returns and exchanges ----
  r.post('/returns', (req, res) => {
    const b = req.body ?? {};
    const ref = typeof b.client_ref === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.client_ref) ? b.client_ref : null;
    if (!PAY.includes(b.method)) throw new HttpError(400, 'Choose how the money goes back');
    if (!Array.isArray(b.items) || !b.items.length) throw new HttpError(400, 'Choose what is coming back');
    const out = tx(db, () => {
      const dup = ref && db.prepare('SELECT * FROM returns WHERE client_ref = ?').get(ref);
      if (dup) return { ret: dup, dup: true };
      const sale = getSale(parseId(b.sale_id));
      if (!sale) throw new HttpError(404, 'Sale not found');
      if (sale.status === 'void') throw new HttpError(409, 'This sale was cancelled; nothing to return');
      const lines = [];
      for (const raw of b.items) {
        const qty = Number(raw.quantity);
        if (!Number.isInteger(qty) || qty < 1) throw new HttpError(400, 'Quantity must be a whole number, 1 or more');
        const l = db.prepare('SELECT * FROM sale_items WHERE id = ? AND sale_id = ?').get(parseId(raw.sale_item_id), sale.id);
        if (!l) throw new HttpError(400, 'That item is not on this receipt');
        const back = db.prepare('SELECT COALESCE(SUM(quantity), 0) n FROM return_items WHERE sale_item_id = ?').get(l.id).n;
        if (qty > l.quantity - back) throw new HttpError(409, `Only ${l.quantity - back} of ${l.name} can still be returned`);
        // Refund what the customer actually paid for it (after the sale's discount).
        const paidEach = sale.subtotal > 0 ? Math.round((l.line_total * sale.total) / sale.subtotal / l.quantity) : 0;
        lines.push({ l, qty, refund: paidEach * qty, restock: raw.restock === false ? 0 : 1 });
      }
      const refund = lines.reduce((n, x) => n + x.refund, 0);
      const id = Number(db.prepare('INSERT INTO returns (number, sale_id, method, refund, reason, user_id, client_ref) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('TMP-' + crypto.randomUUID(), sale.id, b.method, refund, str(b.reason, 200), req.user.id, ref).lastInsertRowid);
      const number = `RT-${String(id).padStart(6, '0')}`;
      db.prepare('UPDATE returns SET number = ? WHERE id = ?').run(number, id);
      for (const x of lines) {
        db.prepare('INSERT INTO return_items (return_id, sale_item_id, item_id, name, variant, quantity, refund, unit_cost, restock) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, x.l.id, x.l.item_id, x.l.name, x.l.variant, x.qty, x.refund, x.l.unit_cost, x.restock);
        if (x.restock && x.l.item_id && getItem.get(x.l.item_id)) {
          db.prepare(`UPDATE items SET quantity = quantity + ?, updated_at = ${NOW} WHERE id = ?`).run(x.qty, x.l.item_id);
          db.prepare('INSERT INTO stock_movements (item_id, delta, reason, sale_id) VALUES (?, ?, ?, ?)').run(x.l.item_id, x.qty, `Return ${number} (${sale.number})`, sale.id);
        }
      }
      return { ret: db.prepare('SELECT * FROM returns WHERE id = ?').get(id), dup: false };
    });
    if (!out.dup) audit(req, 'sale.return', 'sale', out.ret.sale_id, { number: out.ret.number, refund: major(out.ret.refund) });
    res.status(out.dup ? 200 : 201).json({ ...out.ret, refund: major(out.ret.refund), sale: saleOut(getSale(out.ret.sale_id)) });
  });

  // ---- Deliveries from suppliers ----
  r.get('/suppliers', (_req, res) => res.json(db.prepare(
    `SELECT s.*, (SELECT COUNT(*) FROM deliveries d WHERE d.supplier_id = s.id) deliveries,
            (SELECT MAX(created_at) FROM deliveries d WHERE d.supplier_id = s.id) last_delivery
     FROM suppliers s ORDER BY name`).all()));
  const deliveryOut = (d, admin) => d && {
    ...d, total_cost: admin ? major(d.total_cost) : undefined,
    supplier: db.prepare('SELECT name FROM suppliers WHERE id = ?').get(d.supplier_id)?.name ?? '',
    staff: db.prepare("SELECT coalesce(nullif(name, ''), username) n FROM users WHERE id = ?").get(d.user_id)?.n ?? '',
    items: db.prepare('SELECT item_id, name, variant, quantity, unit_cost FROM delivery_items WHERE delivery_id = ? ORDER BY id').all(d.id)
      .map((l) => ({ ...l, unit_cost: admin ? major(l.unit_cost) : undefined })),
  };
  r.get('/deliveries', (req, res) => {
    const admin = req.user.role === 'admin';
    res.json(db.prepare('SELECT * FROM deliveries ORDER BY id DESC LIMIT 50').all().map((d) => deliveryOut(d, admin)));
  });
  r.post('/deliveries', (req, res) => {
    const b = req.body ?? {};
    const admin = req.user.role === 'admin';
    const ref = typeof b.client_ref === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.client_ref) ? b.client_ref : null;
    if (!Array.isArray(b.items) || !b.items.length) throw new HttpError(400, 'Add at least one item');
    if (b.items.length > 300) throw new HttpError(400, 'Too many lines in one delivery');
    const supplierName = str(b.supplier, 100);
    const out = tx(db, () => {
      const dup = ref && db.prepare('SELECT * FROM deliveries WHERE client_ref = ?').get(ref);
      if (dup) return { d: dup, dup: true };
      let supplierId = null;
      if (supplierName) {
        db.prepare('INSERT OR IGNORE INTO suppliers (name, phone) VALUES (?, ?)').run(supplierName, str(b.supplier_phone, 40));
        supplierId = db.prepare('SELECT id FROM suppliers WHERE name = ?').get(supplierName).id;
      }
      const id = Number(db.prepare('INSERT INTO deliveries (number, supplier_id, invoice, note, user_id, client_ref) VALUES (?, ?, ?, ?, ?, ?)')
        .run('TMP-' + crypto.randomUUID(), supplierId, str(b.invoice, 80), str(b.note, 300), req.user.id, ref).lastInsertRowid);
      const number = `D-${String(id).padStart(6, '0')}`;
      db.prepare('UPDATE deliveries SET number = ? WHERE id = ?').run(number, id);
      let total = 0, anyCost = false;
      for (const raw of b.items) {
        const qty = Number(raw.quantity);
        if (!Number.isInteger(qty) || qty < 1 || qty > 100_000) throw new HttpError(400, 'Quantity must be a whole number, 1 or more');
        const item = getItem.get(parseId(raw.item_id));
        if (!item) throw new HttpError(400, 'An item in this delivery no longer exists');
        const cost = admin && raw.unit_cost !== undefined && raw.unit_cost !== null && raw.unit_cost !== '' ? toMinor(raw.unit_cost) : null;
        db.prepare('INSERT INTO delivery_items (delivery_id, item_id, name, variant, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, item.id, item.name, variantOf(item), qty, cost);
        // Cost price becomes the average of what is on the shelf and what just came in.
        let newCost = item.cost;
        if (cost !== null) {
          anyCost = true; total += cost * qty;
          newCost = item.cost == null || item.quantity <= 0 ? cost : Math.round((item.cost * item.quantity + cost * qty) / (item.quantity + qty));
        }
        db.prepare(`UPDATE items SET quantity = quantity + ?, cost = ?, updated_at = ${NOW} WHERE id = ?`).run(qty, newCost ?? null, item.id);
        db.prepare('INSERT INTO stock_movements (item_id, delta, reason) VALUES (?, ?, ?)').run(item.id, qty, `Delivery ${number}${supplierName ? ` from ${supplierName}` : ''}`);
      }
      if (anyCost) db.prepare('UPDATE deliveries SET total_cost = ? WHERE id = ?').run(total, id);
      return { d: db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id), dup: false };
    });
    if (!out.dup) audit(req, 'delivery.create', 'delivery', out.d.id, { number: out.d.number, lines: b.items.length });
    res.status(out.dup ? 200 : 201).json(deliveryOut(out.d, admin));
  });

  return r;
}
