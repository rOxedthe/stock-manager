// Customers (points, store credit), gift cards, expenses and what is owed to suppliers.
import crypto from 'node:crypto';
import express from 'express';
import { HttpError, str, parseId, tx } from '../http.js';
import { requireStaff, requireAdmin } from '../auth.js';
import { toMinor, toMajor } from '../money.js';
import { phoneKey, splitCustomer, loyalty, ledger, findOrCreateCustomer } from '../customers.js';
import { settingsStore } from '../jobs.js';

const OFFSET_MIN = Number(globalThis.process?.env?.TZ_OFFSET_MINUTES ?? 345);
const today = () => new Date(Date.now() + OFFSET_MIN * 60_000).toISOString().slice(0, 10);
const major = (v) => (v == null ? null : toMajor(v));
const METHODS = ['cash', 'qr', 'card', 'bank'];
const refOf = (b) => (typeof b?.client_ref === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.client_ref) ? b.client_ref : null);
const money = (v, what) => {
  const n = toMinor(v);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, `${what} must be more than 0`);
  if (n > 100_000_000_00) throw new HttpError(400, `${what} is too large`);
  return n;
};
export const EXPENSE_CATEGORIES = ['Rent', 'Salaries', 'Delivery and courier', 'Electricity and internet', 'Marketing', 'Packaging', 'Repairs', 'Other'];

export function moneyRouter({ db, audit }) {
  const r = express.Router();
  r.use(requireStaff);

  // ---- What every page needs to know: date style and loyalty rules ----
  r.get('/display', (_req, res) => {
    const l = loyalty(db);
    res.json({ date_style: settingsStore(db).get('date_style') || 'ad', loyalty: { on: l.on, per: l.perMajor, value: l.valueMajor }, expense_categories: EXPENSE_CATEGORIES });
  });

  // ---- Customers ----
  const custOut = (c) => c && { ...c, credit: major(c.credit) };
  // Every purchase, tied to a customer record when there is one (phone), otherwise grouped by name.
  const allPurchases = () => {
    const byPhone = new Map(db.prepare('SELECT id, phone_key FROM customers WHERE phone_key IS NOT NULL').all().map((c) => [c.phone_key, c.id]));
    const keyFor = (customerId, name, phone) => {
      if (customerId) return 'c' + customerId;
      const k = phoneKey(phone);
      if (k) return byPhone.has(k) ? 'c' + byPhone.get(k) : 'p' + k;
      const n = String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      return n ? 'n' + n : null;
    };
    const out = [];
    for (const s of db.prepare("SELECT id, number, customer, customer_id, total, status, created_at FROM sales WHERE customer <> '' OR customer_id IS NOT NULL").all()) {
      const c = splitCustomer(s.customer);
      out.push({ key: keyFor(s.customer_id, c.name, c.phone), name: c.name, phone: c.phone, email: '', kind: 'shop', id: s.id, number: s.number, total: s.status === 'done' ? s.total : 0, status: s.status, at: s.created_at });
    }
    for (const o of db.prepare("SELECT id, number, contact_name, contact_phone, contact_email, total, status, created_at FROM orders WHERE currency = 'NPR'").all()) {
      out.push({ key: keyFor(null, o.contact_name, o.contact_phone), name: o.contact_name, phone: o.contact_phone, email: o.contact_email, kind: 'online', id: o.id, number: o.number, total: o.status === 'cancelled' ? 0 : o.total, status: o.status, at: o.created_at });
    }
    return out.filter((x) => x.key);
  };
  r.get('/customers', (req, res) => {
    const q = str(req.query.q, 60).toLowerCase();
    const by = new Map();
    for (const c of db.prepare('SELECT * FROM customers').all()) {
      by.set('c' + c.id, { key: 'c' + c.id, id: c.id, name: c.name, phone: c.phone, email: c.email, points: c.points, credit: c.credit, visits: 0, spent: 0, last: c.created_at });
    }
    for (const p of allPurchases()) {
      const c = by.get(p.key) ?? { key: p.key, id: null, name: '', phone: '', email: '', points: 0, credit: 0, visits: 0, spent: 0, last: '' };
      c.name ||= p.name; c.phone ||= p.phone; c.email ||= p.email;
      c.visits++; c.spent += p.total; if (p.at > c.last) c.last = p.at;
      by.set(p.key, c);
    }
    let list = [...by.values()];
    if (q) list = list.filter((c) => [c.name, c.phone, c.email].some((v) => String(v).toLowerCase().includes(q)) || (q.replace(/\D/g, '').length >= 4 && String(c.phone).replace(/\D/g, '').includes(q.replace(/\D/g, ''))));
    list.sort((a, b) => b.last.localeCompare(a.last));
    res.json(list.slice(0, 300).map((c) => ({ ...c, spent: major(c.spent), credit: major(c.credit) })));
  });
  // Quick look-up for the Sell page: type a phone number, get the customer and what they can use.
  r.get('/customers/find', (req, res) => {
    const k = phoneKey(req.query.phone);
    if (!k) return res.json(null);
    res.json(custOut(db.prepare('SELECT * FROM customers WHERE phone_key = ?').get(k)) ?? null);
  });
  r.post('/customers', (req, res) => {
    const b = req.body ?? {};
    if (!phoneKey(b.phone)) throw new HttpError(400, 'Type a phone number (7 digits or more)');
    const c = findOrCreateCustomer(db, { name: str(b.name, 100), phone: str(b.phone, 25), email: str(b.email, 200) });
    audit(req, 'customer.update', 'customer', c.id, { name: c.name });
    res.status(201).json(custOut(c));
  });
  r.get('/customers/:key', (req, res) => {
    const key = str(req.params.key, 80);
    const id = /^c\d+$/.test(key) ? Number(key.slice(1)) : null;
    const rec = id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(id) : null;
    const mine = allPurchases().filter((p) => p.key === key).sort((a, b) => b.at.localeCompare(a.at));
    if (!mine.length && !rec) throw new HttpError(404, 'Customer not found');
    const lines = (p) => p.kind === 'shop'
      ? db.prepare('SELECT name, variant, quantity FROM sale_items WHERE sale_id = ?').all(p.id)
      : db.prepare('SELECT name, variant, quantity FROM order_items WHERE order_id = ?').all(p.id);
    res.json({
      key, id: rec?.id ?? null,
      name: rec?.name || (mine.find((p) => p.name)?.name ?? ''), phone: rec?.phone || (mine.find((p) => p.phone)?.phone ?? ''),
      email: rec?.email || (mine.find((p) => p.email)?.email ?? ''), note: rec?.note ?? '',
      points: rec?.points ?? 0, credit: major(rec?.credit ?? 0),
      spent: major(mine.reduce((n, p) => n + p.total, 0)),
      history: rec ? db.prepare(`SELECT l.kind, l.delta, l.reason, l.created_at, coalesce(nullif(u.name, ''), u.username, '') who FROM customer_ledger l
        LEFT JOIN users u ON u.id = l.user_id WHERE l.customer_id = ? ORDER BY l.id DESC LIMIT 100`).all(rec.id)
        .map((x) => ({ ...x, delta: x.kind === 'credit' ? major(x.delta) : x.delta })) : [],
      purchases: mine.map((p) => ({ kind: p.kind, id: p.id, number: p.number, total: major(p.total), status: p.status, at: p.at, items: lines(p) })),
    });
  });
  r.patch('/customers/:id', (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(parseId(req.params.id));
    if (!c) throw new HttpError(404, 'Customer not found');
    const b = req.body ?? {};
    const phone = b.phone !== undefined ? str(b.phone, 25) : c.phone;
    const key = phoneKey(phone);
    if (!key) throw new HttpError(400, 'Type a phone number (7 digits or more)');
    const other = db.prepare('SELECT id FROM customers WHERE phone_key = ? AND id <> ?').get(key, c.id);
    if (other) throw new HttpError(409, 'Another customer already has that phone number');
    db.prepare('UPDATE customers SET name = ?, phone = ?, phone_key = ?, email = ?, note = ? WHERE id = ?').run(
      b.name !== undefined ? str(b.name, 100) : c.name, phone, key, b.email !== undefined ? str(b.email, 200) : c.email, b.note !== undefined ? str(b.note, 500) : c.note, c.id);
    audit(req, 'customer.update', 'customer', c.id, { name: b.name ?? c.name });
    res.json(custOut(db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id)));
  });
  // Managers: add or remove points / credit by hand (a gift, a correction). Always with a reason.
  r.post('/customers/:id/adjust', requireAdmin, (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(parseId(req.params.id));
    if (!c) throw new HttpError(404, 'Customer not found');
    const b = req.body ?? {};
    const kind = b.kind === 'credit' ? 'credit' : 'points';
    const delta = kind === 'credit' ? toMinor(b.delta) : Math.trunc(Number(b.delta));
    if (!Number.isFinite(delta) || !delta) throw new HttpError(400, 'Type how much to add (or minus to remove)');
    const reason = str(b.reason, 200);
    if (!reason) throw new HttpError(400, 'Type a reason');
    tx(db, () => ledger(db, c.id, kind, delta, reason, { userId: req.user.id }));
    audit(req, 'customer.adjust', 'customer', c.id, { name: c.name, kind, delta: kind === 'credit' ? major(delta) : delta, reason });
    res.json(custOut(db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id)));
  });

  // ---- Gift cards ----
  const giftOut = (g) => g && { ...g, initial: major(g.initial), balance: major(g.balance), active: !!g.active };
  const newCode = () => {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I: easy to read out and type
    for (;;) {
      const bytes = crypto.randomBytes(8);
      const code = 'GC-' + [...bytes].map((x) => A[x % A.length]).join('').replace(/(.{4})(.{4})/, '$1-$2');
      if (!db.prepare('SELECT 1 FROM gift_cards WHERE code = ?').get(code)) return code;
    }
  };
  r.get('/gift-cards', (_req, res) => res.json(db.prepare('SELECT * FROM gift_cards ORDER BY id DESC LIMIT 300').all().map(giftOut)));
  r.get('/gift-cards/:code', (req, res) => {
    const g = db.prepare('SELECT * FROM gift_cards WHERE code = ? OR id = ?').get(str(req.params.code, 40).toUpperCase().replace(/\s/g, ''), Number(req.params.code) || -1);
    if (!g) throw new HttpError(404, 'Gift card not found');
    res.json({ ...giftOut(g), used_on: db.prepare("SELECT number, gift_used, created_at, status FROM sales WHERE gift_card_id = ? ORDER BY id").all(g.id).map((s) => ({ ...s, gift_used: major(s.gift_used) })) });
  });
  r.post('/gift-cards', (req, res) => {
    const b = req.body ?? {};
    const amount = money(b.amount, 'The amount');
    const method = ['cash', 'qr', 'card', 'free'].includes(b.method) ? b.method : null;
    if (!method) throw new HttpError(400, 'Choose how it was paid');
    if (method === 'free' && req.user.role !== 'admin') throw new HttpError(403, 'Only a manager can give a free gift card');
    const ref = refOf(b);
    const out = tx(db, () => {
      const dup = ref && db.prepare('SELECT * FROM gift_cards WHERE client_ref = ?').get(ref);
      if (dup) return { g: dup, dup: true };
      const id = Number(db.prepare('INSERT INTO gift_cards (code, initial, balance, method, buyer, note, user_id, client_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(newCode(), amount, amount, method, str(b.buyer, 100), str(b.note, 200), req.user.id, ref).lastInsertRowid);
      return { g: db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(id), dup: false };
    });
    if (!out.dup) audit(req, 'gift.create', 'gift', out.g.id, { code: out.g.code, amount: major(amount), method });
    res.status(out.dup ? 200 : 201).json(giftOut(out.g));
  });
  r.patch('/gift-cards/:id', requireAdmin, (req, res) => {
    const g = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(parseId(req.params.id));
    if (!g) throw new HttpError(404, 'Gift card not found');
    db.prepare('UPDATE gift_cards SET active = ? WHERE id = ?').run(req.body?.active ? 1 : 0, g.id);
    audit(req, 'gift.update', 'gift', g.id, { code: g.code, active: !!req.body?.active });
    res.json(giftOut(db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(g.id)));
  });

  // ---- Expenses (managers) ----
  const expOut = (e) => ({ ...e, amount: major(e.amount), from_till: !!e.from_till });
  r.get('/expenses', requireAdmin, (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month ?? '') ? req.query.month : today().slice(0, 7);
    const rows = db.prepare(`SELECT e.*, coalesce(nullif(u.name, ''), u.username, '') who FROM expenses e LEFT JOIN users u ON u.id = e.user_id
      WHERE substr(e.day, 1, 7) = ? ORDER BY e.day DESC, e.id DESC`).all(month);
    const by = {};
    for (const e of rows) by[e.category] = (by[e.category] ?? 0) + e.amount;
    res.json({ month, total: major(rows.reduce((n, e) => n + e.amount, 0)), by_category: Object.entries(by).sort((a, b) => b[1] - a[1]).map(([category, t]) => ({ category, total: major(t) })), expenses: rows.map(expOut) });
  });
  r.post('/expenses', requireAdmin, (req, res) => {
    const b = req.body ?? {};
    const amount = money(b.amount, 'The amount');
    const category = str(b.category, 60);
    if (!category) throw new HttpError(400, 'Choose what it was for');
    const method = METHODS.includes(b.method) ? b.method : 'cash';
    const day = /^\d{4}-\d{2}-\d{2}$/.test(b.day ?? '') ? b.day : today();
    if (day > today()) throw new HttpError(400, 'The date is in the future');
    const ref = refOf(b);
    const out = tx(db, () => {
      const dup = ref && db.prepare('SELECT * FROM expenses WHERE client_ref = ?').get(ref);
      if (dup) return { e: dup, dup: true };
      const id = Number(db.prepare('INSERT INTO expenses (day, category, amount, method, from_till, note, user_id, client_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(day, category, amount, method, method === 'cash' && b.from_till ? 1 : 0, str(b.note, 300), req.user.id, ref).lastInsertRowid);
      return { e: db.prepare('SELECT * FROM expenses WHERE id = ?').get(id), dup: false };
    });
    if (!out.dup) audit(req, 'expense.create', 'expense', out.e.id, { category, amount: major(amount) });
    res.status(out.dup ? 200 : 201).json(expOut(out.e));
  });
  r.delete('/expenses/:id', requireAdmin, (req, res) => {
    const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(parseId(req.params.id));
    if (!e) throw new HttpError(404, 'Expense not found');
    db.prepare('DELETE FROM expenses WHERE id = ?').run(e.id);
    audit(req, 'expense.delete', 'expense', e.id, { category: e.category, amount: major(e.amount) });
    res.status(204).end();
  });

  // ---- Suppliers: what each delivery cost, what was paid, what is still owed (managers) ----
  const balances = () => db.prepare(
    `SELECT s.*, COALESCE((SELECT SUM(total_cost) FROM deliveries d WHERE d.supplier_id = s.id), 0) bought,
            COALESCE((SELECT SUM(amount) FROM supplier_payments p WHERE p.supplier_id = s.id), 0) paid,
            (SELECT COUNT(*) FROM deliveries d WHERE d.supplier_id = s.id AND d.total_cost IS NULL) no_cost,
            (SELECT MAX(created_at) FROM deliveries d WHERE d.supplier_id = s.id) last_delivery
     FROM suppliers s ORDER BY s.name`).all()
    .map((s) => ({ ...s, bought: major(s.bought), paid: major(s.paid), owed: major(s.bought - s.paid) }));
  r.get('/supplier-balances', requireAdmin, (_req, res) => res.json(balances()));
  r.get('/suppliers/:id/history', requireAdmin, (req, res) => {
    const s = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(parseId(req.params.id));
    if (!s) throw new HttpError(404, 'Supplier not found');
    const deliveries = db.prepare('SELECT id, number, invoice, total_cost, created_at FROM deliveries WHERE supplier_id = ? ORDER BY id DESC').all(s.id)
      .map((d) => ({ kind: 'delivery', id: d.id, number: d.number, note: d.invoice ? `Invoice ${d.invoice}` : '', amount: major(d.total_cost), at: d.created_at }));
    const payments = db.prepare(`SELECT p.*, coalesce(nullif(u.name, ''), u.username, '') who FROM supplier_payments p LEFT JOIN users u ON u.id = p.user_id
      WHERE p.supplier_id = ? ORDER BY p.id DESC`).all(s.id)
      .map((p) => ({ kind: 'payment', id: p.id, number: '', note: [p.method + (p.from_till ? ' from till' : ''), p.note, p.who].filter(Boolean).join(' · '), amount: major(p.amount), at: p.created_at }));
    res.json({ supplier: balances().find((x) => x.id === s.id), history: [...deliveries, ...payments].sort((a, b) => b.at.localeCompare(a.at)) });
  });
  r.patch('/suppliers/:id', requireAdmin, (req, res) => {
    const s = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(parseId(req.params.id));
    if (!s) throw new HttpError(404, 'Supplier not found');
    db.prepare('UPDATE suppliers SET phone = ?, note = ? WHERE id = ?').run(req.body?.phone !== undefined ? str(req.body.phone, 25) : s.phone, req.body?.note !== undefined ? str(req.body.note, 300) : s.note, s.id);
    res.json(balances().find((x) => x.id === s.id));
  });
  r.post('/suppliers/:id/payments', requireAdmin, (req, res) => {
    const s = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(parseId(req.params.id));
    if (!s) throw new HttpError(404, 'Supplier not found');
    const b = req.body ?? {};
    const amount = money(b.amount, 'The amount');
    const method = METHODS.includes(b.method) ? b.method : 'cash';
    const ref = refOf(b);
    const out = tx(db, () => {
      const dup = ref && db.prepare('SELECT * FROM supplier_payments WHERE client_ref = ?').get(ref);
      if (dup) return { p: dup, dup: true };
      const id = Number(db.prepare('INSERT INTO supplier_payments (supplier_id, amount, method, from_till, note, user_id, client_ref) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(s.id, amount, method, method === 'cash' && b.from_till ? 1 : 0, str(b.note, 300), req.user.id, ref).lastInsertRowid);
      return { p: db.prepare('SELECT * FROM supplier_payments WHERE id = ?').get(id), dup: false };
    });
    if (!out.dup) audit(req, 'supplier.pay', 'supplier', s.id, { name: s.name, amount: major(amount) });
    res.status(out.dup ? 200 : 201).json(balances().find((x) => x.id === s.id));
  });
  r.delete('/supplier-payments/:id', requireAdmin, (req, res) => {
    const p = db.prepare('SELECT p.*, s.name FROM supplier_payments p JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = ?').get(parseId(req.params.id));
    if (!p) throw new HttpError(404, 'Payment not found');
    db.prepare('DELETE FROM supplier_payments WHERE id = ?').run(p.id);
    audit(req, 'supplier.pay_delete', 'supplier', p.supplier_id, { name: p.name, amount: major(p.amount) });
    res.status(204).end();
  });

  return r;
}
