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

export function storeRouter({ db, audit, getItem }) {
  const r = express.Router();
  r.use(requireStaff);

  const saleOut = (s) => s && {
    ...s, subtotal: major(s.subtotal), discount: major(s.discount), total: major(s.total), cash_given: major(s.cash_given),
    change: s.cash_given != null ? major(s.cash_given - s.total) : null,
    items: db.prepare('SELECT id, item_id, name, variant, unit_price, quantity, line_total FROM sale_items WHERE sale_id = ? ORDER BY id').all(s.id)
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
    return {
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
    const expected = Math.round(s.cash * 100) + float;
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
       SELECT i.category, l.quantity, l.line_total, l.unit_cost FROM order_items l
         JOIN orders o ON o.id = l.order_id LEFT JOIN items i ON i.id = l.item_id
         WHERE o.status <> 'cancelled' AND o.currency = 'NPR' AND ${localDay('o.created_at')} >= ?`,
    ).all(from, from);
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

  return r;
}
