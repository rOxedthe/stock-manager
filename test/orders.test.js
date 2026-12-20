import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem, orderBody, fakeProviders } from './helpers.js';
import { sweepExpired } from '../src/orders.js';

let t, staff, anon, providers;
before(async () => {
  providers = fakeProviders();
  t = await startApp({ fetchFn: providers.fetchFn });
  staff = await t.login('staff');
  anon = t.anon();
});
after(() => t.stop());

const stockOf = (id) => t.db.prepare('SELECT quantity FROM items WHERE id = ?').get(id).quantity;

test('a COD order reserves stock, adds shipping, and is confirmed straight away', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 1000 } });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }]));
  assert.equal(r.status, 201);
  assert.equal(r.data.order.total, 2 * 100000 + 15000, 'rupees 2000 + 150 shipping, in paisa');
  assert.equal(r.data.order.status, 'confirmed');
  assert.equal(r.data.order.payment_status, 'cod');
  assert.match(r.data.order.number, /^ORD-\d{6}$/);
  assert.equal(stockOf(item.id), 3);
  const moves = (await staff.get(`/api/items/${item.id}`)).data.movements;
  assert.equal(moves[0].delta, -2);
  assert.equal(moves[0].reason, r.data.order.number.replace(/^/, 'Order '));
  assert.equal(JSON.stringify(r.data).includes('public_token'), false, 'token only in the dedicated field');
});

test('cannot order more than is in stock, and the last unit goes to only one buyer', async () => {
  const item = await seedItem(staff, { quantity: 1 });
  const a = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }]));
  assert.equal(a.status, 409);
  assert.equal(stockOf(item.id), 1, 'a failed order takes nothing');
  const first = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  const second = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  assert.equal(first.status, 201);
  assert.equal(second.status, 409);
  assert.equal(stockOf(item.id), 0);
});

test('a multi-line order is all-or-nothing', async () => {
  const ok = await seedItem(staff, { name: 'Plenty', quantity: 10 });
  const scarce = await seedItem(staff, { name: 'Scarce', quantity: 1 });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: ok.id, quantity: 3 }, { item_id: scarce.id, quantity: 5 }]));
  assert.equal(r.status, 409);
  assert.equal(stockOf(ok.id), 10, 'first line must be rolled back');
});

test('rejects bad input: quantities, missing contact, unknown or hidden items, unpriced currency', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 100 } });
  const hidden = await seedItem(staff, { name: 'Hidden', quantity: 5, extra: { active: 'false' } });
  const post = (b) => anon.post('/api/shop/orders', b);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 0 }]))).status, 400);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 1.5 }]))).status, 400);
  assert.equal((await post(orderBody([]))).status, 400);
  assert.equal((await post(orderBody([{ item_id: 99999, quantity: 1 }]))).status, 400);
  assert.equal((await post(orderBody([{ item_id: hidden.id, quantity: 1 }]))).status, 400);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 1 }], { contact: { name: '', phone: '98' } }))).status, 400);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 1 }], { shipping: {} }))).status, 400);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 1 }], { currency: 'EUR' }))).status, 400);
  assert.equal((await post(orderBody([{ item_id: item.id, quantity: 1 }], { payment_method: 'bitcoin' }))).status, 400);
  assert.equal(stockOf(item.id), 5);
});

test('the browser cannot set prices: only the stored price is used', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 1000 } });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1, price: 1, unit_price: 1 }], { total: 1, subtotal: 1 }));
  assert.equal(r.data.order.subtotal, 100000);
});

test('the same item on two lines is merged', async () => {
  const item = await seedItem(staff, { quantity: 5 });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }, { item_id: item.id, quantity: 1 }]));
  assert.equal(r.data.order.items.length, 1);
  assert.equal(r.data.order.items[0].quantity, 3);
});

test('pickup orders need no address and carry no shipping fee', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 500 } });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }], { fulfilment: 'pickup', shipping: {} }));
  assert.equal(r.status, 201);
  assert.equal(r.data.order.shipping_fee, 0);
});

test('customers need the secret link or their own login to view an order', async () => {
  const item = await seedItem(staff, { quantity: 5 });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  const { number } = r.data.order;
  assert.equal((await anon.get(`/api/shop/orders/${number}`)).status, 404);
  assert.equal((await anon.get(`/api/shop/orders/${number}?token=wrong`)).status, 404);
  const ok = await anon.get(`/api/shop/orders/${number}?token=${r.data.token}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.order.contact_phone, '9800000000');
  assert.equal(ok.data.order.public_token, undefined);

  const cust = await t.login('customer');
  const mine = await cust.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  assert.equal((await cust.get(`/api/shop/orders/${mine.data.order.number}`)).status, 200, 'owner needs no token');
  assert.equal((await anon.get(`/api/shop/orders/${mine.data.order.number}`)).status, 404);
  assert.equal((await cust.get('/api/shop/my-orders')).data.length >= 1, true);
});

test('cancelling returns stock once, and is safe to repeat', async () => {
  const item = await seedItem(staff, { quantity: 5 });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 3 }]));
  assert.equal(stockOf(item.id), 2);
  const id = r.data.order.id;
  assert.equal((await staff.post(`/api/orders/${id}/cancel`, { reason: 'Customer asked' })).data.status, 'cancelled');
  assert.equal(stockOf(item.id), 5);
  assert.equal((await staff.post(`/api/orders/${id}/cancel`, {})).status, 200);
  assert.equal(stockOf(item.id), 5, 'second cancel must not restock again');
});

test('a customer can cancel an unpaid online order themselves, but not a COD one', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 1000 } });
  const online = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }], { payment_method: 'khalti' }));
  const c1 = await anon.post(`/api/shop/orders/${online.data.order.number}/cancel`, { token: online.data.token });
  assert.equal(c1.status, 200);
  assert.equal(stockOf(item.id), 5);
  const cod = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  assert.equal((await anon.post(`/api/shop/orders/${cod.data.order.number}/cancel`, { token: cod.data.token })).status, 409);
});

test('expired unpaid orders are cancelled and restocked; the provider is asked first', async () => {
  const item = await seedItem(staff, { quantity: 4, prices: { NPR: 1000 } });
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }], { payment_method: 'khalti' }));
  const id = r.data.order.id;
  const expire = () => t.db.prepare("UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(id);

  // Provider unreachable: do NOT cancel (the customer might have paid).
  expire();
  providers.state.down = true;
  await sweepExpired(t.ctx);
  providers.state.down = false;
  assert.equal(t.db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'pending');
  assert.equal(stockOf(item.id), 2);

  // Provider says the customer did pay: order is settled instead of cancelled.
  const pidx = t.db.prepare("SELECT provider_ref FROM payments WHERE order_id = ?").get(id).provider_ref;
  providers.state.khalti.get(pidx).status = 'Completed';
  const res = await sweepExpired(t.ctx);
  assert.equal(res.settled, 1);
  assert.equal(t.db.prepare('SELECT status, payment_status FROM orders WHERE id = ?').get(id).payment_status, 'paid');

  // A genuinely unpaid one is cancelled and restocked.
  const r2 = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }], { payment_method: 'khalti' }));
  assert.equal(stockOf(item.id), 0);
  t.db.prepare("UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(r2.data.order.id);
  const res2 = await sweepExpired(t.ctx);
  assert.equal(res2.cancelled, 1);
  assert.equal(stockOf(item.id), 2);
  assert.equal(t.db.prepare('SELECT status FROM orders WHERE id = ?').get(r2.data.order.id).status, 'cancelled');
});

test('orders in USD: no online/COD method for customers, but staff can take cash', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 1000, USD: 8 } });
  const usd = orderBody([{ item_id: item.id, quantity: 1 }], { currency: 'USD', payment_method: 'cod' });
  assert.equal((await anon.post('/api/shop/orders', usd)).status, 400);
  const cfg = (await anon.get('/api/shop/config?currency=USD')).data;
  assert.deepEqual(cfg.methods, [], 'no customer-facing methods for USD yet');
  const r = await staff.post('/api/orders', { ...usd, payment_method: 'cash' });
  assert.equal(r.status, 201);
  assert.equal(r.data.order.currency, 'USD');
  assert.equal(r.data.order.subtotal, 800);
  assert.equal(r.data.order.payment_status, 'paid');
  assert.equal(r.data.order.status, 'confirmed');
});

test('staff counter sale: cash and pickup completes in two steps', async () => {
  const item = await seedItem(staff, { quantity: 5, prices: { NPR: 700 } });
  const r = await staff.post('/api/orders', orderBody([{ item_id: item.id, quantity: 1 }], { fulfilment: 'pickup', shipping: {}, payment_method: 'cash' }));
  assert.equal(r.data.order.payment_status, 'paid');
  const done = await staff.post(`/api/orders/${r.data.order.id}/status`, { status: 'delivered' });
  assert.equal(done.data.status, 'delivered');
  assert.equal((await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }], { payment_method: 'cash' }))).status, 400, 'cash is staff-only');
});

test('reports: sales summary, stock levels and attention counters add up', async () => {
  const item = await seedItem(staff, { name: 'Reportable', quantity: 3, prices: { NPR: 1000 } });
  const sold = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  const cancelled = await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]));
  await staff.post(`/api/orders/${cancelled.data.order.id}/cancel`, {});

  const s = (await staff.get('/api/reports/summary')).data;
  const npr = s.by_currency.find((c) => c.currency === 'NPR');
  assert.ok(npr.orders >= 1 && npr.gross >= 115000);
  assert.ok(s.by_status.some((x) => x.status === 'cancelled'));
  assert.ok(s.top_items.some((x) => x.name === 'Reportable' && x.units >= 1), 'cancelled sales are not counted');
  const rep = s.top_items.find((x) => x.name === 'Reportable');
  assert.equal(rep.units, 1);

  const stock = (await staff.get('/api/reports/stock?low=2')).data;
  assert.equal(stock.threshold, 2);
  assert.ok(stock.low_stock.some((i) => i.name === 'Reportable' && i.quantity === 2));
  assert.ok(stock.retail_value_npr > 0);
  assert.equal((await staff.get('/api/reports/summary?from=bad')).status, 400);
  assert.equal((await anon.get('/api/reports/stock')).status, 401);
});

test('a re-sent checkout (same client_ref) returns the first order and holds stock once', async () => {
  const staff2 = await t.login('staff');
  const item = await seedItem(staff2, { name: 'Dup guard', quantity: 5 });
  const body = orderBody([{ item_id: item.id, quantity: 2 }], { client_ref: 'checkout-ref-0001' });
  const a = await t.anon().post('/api/shop/orders', body);
  const b = await t.anon().post('/api/shop/orders', body);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.data.order.number, a.data.order.number);
  assert.equal(b.data.token, a.data.token);
  assert.equal((await staff2.get(`/api/items/${item.id}`)).data.quantity, 3);
});
