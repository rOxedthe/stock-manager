// What a staff login may do. Admins can do everything. Stored per user as JSON in users.perms.
export const PERMS = {
  sell: 'Sell, returns and closing the day',
  adjust: 'Change stock (stock changes, deliveries, applying a stock count)',
  edit_items: 'Add and edit items, prices, classes and Excel import',
  delete: 'Delete items and classes',
  orders: 'See and manage online orders',
  reports: 'See the Dashboard and reports',
};
export const DEFAULT_STAFF = { sell: true, adjust: true, edit_items: true, delete: false, orders: true, reports: true };

export function permsOf(user) {
  if (!user) return {};
  if (user.role === 'admin') return Object.fromEntries(Object.keys(PERMS).map((k) => [k, true]));
  let saved = {};
  try { saved = user.perms ? JSON.parse(user.perms) : {}; } catch { /* bad value: defaults */ }
  return Object.fromEntries(Object.keys(PERMS).map((k) => [k, typeof saved[k] === 'boolean' ? saved[k] : DEFAULT_STAFF[k]]));
}

// Which permission a request needs (null = no extra check). Covers every saving route in one place.
export function permFor(method, path) {
  const p = path.replace(/\/+$/, '');
  const write = method !== 'GET' && method !== 'HEAD';
  if (/^\/(reports|store\/insights|store\/export|activity)(\/|$)/.test(p)) return 'reports';
  if (/^\/(orders|shipments)(\/|$)/.test(p)) return 'orders';
  if (/^\/payments\/\d+\/confirm$/.test(p)) return 'orders';
  if (!write) return null;
  if (/^\/items\/\d+\/highlight$/.test(p)) return null; // anyone may highlight
  if (/^\/items\/\d+\/photos(\/|$)/.test(p)) return 'edit_items';
  if (method === 'DELETE' && /^\/(items|products|classes)\//.test(p)) return 'delete';
  if (/^\/items\/\d+\/adjust$/.test(p)) return 'adjust';
  if (/^\/store\/(deliveries|counts\/\d+\/apply)$/.test(p)) return 'adjust';
  if (/^\/store\/(sales|returns|day\/close|gift-cards|customers)(\/|$)/.test(p)) return /\/void$/.test(p) ? null : 'sell';
  if (/^\/(items|import|classes|products|discounts)(\/|$)/.test(p)) return 'edit_items';
  return null;
}
