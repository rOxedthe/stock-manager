// Customers who come back: loyalty points and store credit, kept in one ledger so every change can be traced and undone.
import { HttpError } from './http.js';
import { settingsStore } from './jobs.js';

/** Same phone number = same customer: the last 10 digits, ignoring spaces, dashes and +977. */
export const phoneKey = (phone) => {
  const d = String(phone ?? '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-10) : null;
};

/** "Sita Rai 9800000001" -> { name: 'Sita Rai', phone: '9800000001' } */
export const splitCustomer = (text) => {
  const t = String(text ?? '');
  const phone = (t.match(/\+?\d[\d\s-]{6,}\d/) ?? [''])[0];
  return { name: t.replace(phone, '').replace(/[,;/]+/g, ' ').replace(/\s+/g, ' ').trim(), phone: phone.replace(/[\s-]/g, '') };
};

/** Loyalty settings, in minor units: earn 1 point per `per` spent; 1 point is worth `value` when used. */
export function loyalty(db) {
  const s = settingsStore(db);
  const per = Number(s.get('loyalty_per')) || 100;
  const value = Number(s.get('loyalty_value')) || 1;
  return { on: s.get('loyalty_on') === '1', per: Math.round(per * 100), value: Math.round(value * 100), perMajor: per, valueMajor: value };
}

/** Find a customer by phone, or make one. Fills in a missing name or email. Returns null when there is no usable phone. */
export function findOrCreateCustomer(db, { name = '', phone = '', email = '' }) {
  const key = phoneKey(phone);
  if (!key) return null;
  const c = db.prepare('SELECT * FROM customers WHERE phone_key = ?').get(key);
  if (c) {
    if ((!c.name && name) || (!c.email && email)) {
      db.prepare('UPDATE customers SET name = ?, email = ? WHERE id = ?').run(c.name || name, c.email || email, c.id);
    }
    return db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id);
  }
  const id = Number(db.prepare('INSERT INTO customers (phone_key, name, phone, email) VALUES (?, ?, ?, ?)').run(key, name, phone, email).lastInsertRowid);
  return db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
}

/**
 * Change a customer's points or credit and record why. `clamp` lowers a removal to what is left
 * (used when cancelling points that were already spent) instead of refusing. Returns the real change.
 */
export function ledger(db, customerId, kind, delta, reason, { saleId = null, returnId = null, userId = null, clamp = false } = {}) {
  if (!delta) return 0;
  const col = kind === 'points' ? 'points' : 'credit';
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!c) throw new HttpError(404, 'Customer not found');
  let d = delta;
  if (c[col] + d < 0) {
    if (!clamp) throw new HttpError(409, kind === 'points' ? `Only ${c.points} points left` : `Only Rs ${c.credit / 100} store credit left`);
    d = -c[col];
  }
  if (!d) return 0;
  db.prepare(`UPDATE customers SET ${col} = ${col} + ? WHERE id = ?`).run(d, customerId);
  db.prepare('INSERT INTO customer_ledger (customer_id, kind, delta, reason, sale_id, return_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(customerId, kind, d, reason, saleId, returnId, userId);
  return d;
}
