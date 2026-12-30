// Activity: a readable "who did what, when" from the audit log (admins only).
import express from 'express';
import { requireAdmin } from '../auth.js';
import { str } from '../http.js';

const rs = (n) => (n == null ? '' : `Rs ${Number(n).toLocaleString('en-IN')}`);
const GROUPS = {
  sales: ['sale.', 'day.', 'gift.', 'customer.'],
  stock: ['stock.', 'count.', 'delivery.', 'supplier.'],
  items: ['item.', 'product.', 'class.', 'discount.'],
  orders: ['order.', 'payment.', 'shipment.'],
  people: ['user.', 'auth.'],
  backup: ['backup.', 'export.', 'settings.', 'expense.'],
};

const IMPORTANT = ['item.delete', 'product.delete', 'class.delete', 'sale.void', 'backup.restore', 'count.apply', 'order.cancel', 'user.update'];

export function activityRouter({ db }) {
  const r = express.Router();
  r.use(requireAdmin);
  const itemName = db.prepare("SELECT name || CASE WHEN coalesce(size,'') || coalesce(color,'') <> '' THEN ' (' || trim(coalesce(size,'') || ' ' || coalesce(color,'')) || ')' ELSE '' END n FROM items WHERE id = ?");
  const userName = db.prepare("SELECT coalesce(nullif(name, ''), username, email) n FROM users WHERE id = ?");

  const describe = (a, d) => {
    const item = () => (a.entity === 'item' && a.entity_id ? itemName.get(a.entity_id)?.n : null) || d.name || `item #${a.entity_id}`;
    switch (a.action) {
      case 'item.create': return `added ${d.name ?? item()}${d.quantity != null ? ` (${d.quantity} in stock)` : ''}`;
      case 'item.update': return `edited ${item()}${d.fields?.length ? `: ${d.fields.filter((f) => f !== 'client_ref').join(', ')}` : ''}`;
      case 'item.prices': return `changed the price of ${item()}${d.prices?.NPR != null ? ` to ${rs(d.prices.NPR)}` : ''}`;
      case 'item.highlight': return `highlighted ${d.name ?? item()} (${d.color})${d.note ? `: ${d.note}` : ''}`;
      case 'item.unhighlight': return `removed the highlight on ${d.name ?? item()}${d.note ? ` (${d.note})` : ''}`;
      case 'item.bulk': return `bulk edit on ${d.count} items: ${({ price_set: 'price set to Rs ', price_percent: 'price changed by ', move: 'moved to ', reorder_level: 'low stock level ', online: 'online shop ', cost_set: 'cost set to Rs ' })[d.action] ?? d.action}${d.value}${d.action === 'price_percent' ? '%' : ''}`;
      case 'export.month': return `downloaded the monthly report (${a.entity_id})`;
      case 'backup.supabase': return `sent a backup to Supabase (${d.name})`;
      case 'item.photo_add': return `added a photo to ${d.name ?? item()}`;
      case 'item.photo_remove': return `removed a photo from ${d.name ?? item()}`;
      case 'item.delete': return `DELETED ${d.name ?? item()}`;
      case 'product.delete': return `DELETED ${d.name ?? 'a product'} with all its sizes/colours (${d.items ?? '?'})`;
      case 'item.assign_barcodes': return `gave barcodes to ${d.count} items`;
      case 'stock.adjust': return `${d.delta > 0 ? 'added' : 'removed'} ${Math.abs(d.delta)} of ${item()}${d.reason ? ` (${d.reason})` : ''}`;
      case 'stock.import': return `imported from Excel: ${d.added} added${d.skipped ? `, ${d.skipped} already there` : ''}`;
      case 'class.create': return `created class ${d.parent ? `${d.parent} › ` : ''}${d.name}`;
      case 'class.rename': return `renamed class ${d.from} to ${d.to}`;
      case 'class.delete': return `deleted class ${d.name}`;
      case 'sale.create': return `sold ${d.number}: ${rs(d.total)} by ${d.payment}`;
      case 'sale.void': return `CANCELLED sale #${a.entity_id}${d.reason ? ` (${d.reason})` : ''}`;
      case 'sale.return': return `took a return ${d.number}: refund ${rs(d.refund)}`;
      case 'day.close': return `closed the day: expected ${rs(d.expected)}, counted ${rs(d.counted)}`;
      case 'count.start': return 'started a stock count';
      case 'count.apply': return `applied a stock count: ${d.changed} items changed (${d.reason})`;
      case 'count.cancel': return 'cancelled a stock count';
      case 'delivery.create': return `received delivery ${d.number} (${d.lines} lines)`;
      case 'user.create': return `added login ${a.entity_id ? userName.get(a.entity_id)?.n ?? '' : ''} (${d.role})`;
      case 'user.update': return `changed login ${userName.get(a.entity_id)?.n ?? ''}${d.fields ? `: ${[].concat(d.fields).join(', ')}` : ''}`;
      case 'auth.login': return 'signed in';
      case 'auth.logout': return 'signed out';
      case 'auth.login_failed': return 'typed a wrong password';
      case 'backup.download': return 'downloaded a backup';
      case 'backup.restore': return 'RESTORED a backup (replaced all data)';
      case 'export.items': return 'downloaded the stock list';
      case 'export.orders': return 'downloaded the orders list';
      case 'order.create': return `new online order ${d.number ?? ''}`;
      case 'order.status': return `changed order #${a.entity_id} to ${d.to ?? d.status ?? ''}`;
      case 'order.cancel': return `cancelled order #${a.entity_id}`;
      case 'gift.create': return `sold gift card ${d.code} for Rs ${d.amount}${d.method === 'free' ? ' (free)' : ''}`;
      case 'gift.update': return `${d.active ? 'turned on' : 'turned off'} gift card ${d.code}`;
      case 'expense.create': return `added expense: ${d.category}, Rs ${d.amount}`;
      case 'expense.delete': return `deleted expense: ${d.category}, Rs ${d.amount}`;
      case 'supplier.pay': return `paid ${d.name} Rs ${d.amount}`;
      case 'supplier.pay_delete': return `deleted a payment of Rs ${d.amount} to ${d.name}`;
      case 'customer.update': return `saved customer ${d.name || ''}`.trim();
      case 'customer.adjust': return `${d.delta > 0 ? 'gave' : 'took'} ${d.kind === 'credit' ? `Rs ${Math.abs(d.delta)} store credit` : `${Math.abs(d.delta)} points`} ${d.delta > 0 ? 'to' : 'from'} ${d.name || 'a customer'}: ${d.reason}`;
      case 'discount.create': return `created discount code ${d.code}`;
      case 'discount.update': return `changed discount code ${d.code}`;
      case 'settings.update': return `changed settings: ${[].concat(d.keys ?? []).join(', ')}`;
      default: return a.action.replace(/[._]/g, ' ');
    }
  };

  r.get('/', (req, res) => {
    const where = [], params = [];
    const g = GROUPS[req.query.type];
    if (g) { where.push(`(${g.map(() => 'substr(action, 1, ?) = ?').join(' OR ')})`); for (const p of g) params.push(p.length, p); }
    if (req.query.user) { where.push('user_id = ?'); params.push(Number(req.query.user)); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.day ?? '')) { where.push("substr(datetime(at, '+345 minutes'), 1, 10) = ?"); params.push(req.query.day); }
    if (req.query.before) { where.push('id < ?'); params.push(Number(req.query.before)); }
    if (req.query.important === '1') { where.push(`action IN (${IMPORTANT.map(() => '?').join(', ')})`); params.push(...IMPORTANT); }
    const rows = db.prepare(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 100`).all(...params);
    res.json(rows.map((a) => {
      let d = {}; try { d = JSON.parse(a.detail || '{}') ?? {}; } catch { /* keep {} */ }
      return {
        id: a.id, at: a.at, action: a.action, user_id: a.user_id,
        who: (a.user_id && userName.get(a.user_id)?.n) || (a.user_email ? a.user_email.split('@')[0] : 'System / customer'),
        text: describe(a, d),
        important: IMPORTANT.includes(a.action),
      };
    }));
  });
  r.get('/people', (_req, res) => res.json(db.prepare("SELECT id, coalesce(nullif(name, ''), username) name FROM users WHERE role <> 'customer' ORDER BY name").all()));
  return r;
}
