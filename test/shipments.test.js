import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startApp, seedItem, orderBody, fakeProviders } from './helpers.js';

let t, staff, anon, fp, item;
before(async () => {
  fp = fakeProviders();
  t = await startApp({ fetchFn: fp.fetchFn });
  staff = await t.login('staff');
  anon = t.anon();
  item = await seedItem(staff, { quantity: 500, prices: { NPR: 1000 } });
});
after(() => t.stop());

const stockOf = () => t.db.prepare('SELECT quantity FROM items WHERE id = ?').get(item.id).quantity;
const orderRow = (id) => t.db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const buy = async (method = 'cod', qty = 1) => (await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: qty }], { payment_method: method }))).data;
const ship = (orderId, body = { courier: 'Pathao', tracking_number: `TRK${Math.random().toString(36).slice(2, 8)}` }) => staff.post(`/api/orders/${orderId}/shipments`, body);

// Send the exact signed bytes with fetch directly.
async function hookRaw(body, opts = {}) {
  const raw = JSON.stringify(body);
  const sig = opts.signature ?? crypto.createHmac('sha256', opts.secret ?? 'whsec_test').update(raw).digest('hex');
  const res = await fetch(`${t.base}/api/shipments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sig }, body: raw });
  return { status: res.status, data: await res.json().catch(() => null) };
}

test('an unpaid online order cannot be shipped; a COD or paid one can', async () => {
  const online = await buy('khalti');
  assert.equal((await ship(online.order.id)).status, 409);
  const cod = await buy('cod');
  const s = await ship(cod.order.id);
  assert.equal(s.status, 201);
  assert.equal(s.data.cod_amount, cod.order.total, 'courier must collect the full total');
  assert.equal(orderRow(cod.order.id).status, 'packed');
});

test('shipment needs a courier and only one can be active at a time', async () => {
  const o = await buy('cod');
  assert.equal((await ship(o.order.id, { tracking_number: 'X' })).status, 400);
  assert.equal((await ship(o.order.id)).status, 201);
  assert.equal((await ship(o.order.id)).status, 409);
});

test('paid orders ship with nothing to collect', async () => {
  const o = await buy('manual_qr');
  const pay = t.db.prepare('SELECT id FROM payments WHERE order_id = ?').get(o.order.id);
  await staff.post(`/api/payments/${pay.id}/confirm`, {});
  const s = await ship(o.order.id);
  assert.equal(s.data.cod_amount, 0);
});

test('full COD journey: ship, deliver, cash collected, courier remits', async () => {
  const o = await buy('cod', 2);
  const s = (await ship(o.order.id, { courier: 'NCM', tracking_number: 'NCM-1', cost: 120 })).data;
  assert.equal(s.cost, 12000);

  assert.equal((await staff.patch(`/api/shipments/${s.id}`, { status: 'in_transit' })).status, 200);
  assert.equal(orderRow(o.order.id).status, 'shipped');
  assert.equal(orderRow(o.order.id).payment_status, 'cod', 'not paid until the courier hands over the parcel');

  await staff.patch(`/api/shipments/${s.id}`, { status: 'delivered', note: 'Received by customer' });
  const done = orderRow(o.order.id);
  assert.equal(done.status, 'delivered');
  assert.equal(done.payment_status, 'paid', 'COD cash is collected on delivery');

  const owed = (await staff.get('/api/reports/cod')).data;
  assert.ok(owed.shipments.some((x) => x.id === s.id));
  assert.ok(owed.owed_by_courier.NCM >= o.order.total);

  assert.equal((await staff.post(`/api/shipments/${s.id}/cod-remitted`, {})).status, 200);
  assert.ok(!(await staff.get('/api/reports/cod')).data.shipments.some((x) => x.id === s.id));
  assert.equal((await staff.get('/api/shipments?cod=pending')).data.some((x) => x.id === s.id), false);

  const track = (await anon.get(`/api/shop/orders/${o.order.number}?token=${o.token}`)).data.order;
  assert.deepEqual(track.shipments[0].events.map((e) => e.status), ['booked', 'in_transit', 'delivered']);
  assert.equal(track.shipments[0].cost, undefined, 'courier cost is internal');
});

test('a failed delivery can be re-shipped; a return with restock puts items back', async () => {
  const before = stockOf();
  const o = await buy('cod', 3);
  assert.equal(stockOf(), before - 3);
  const s1 = (await ship(o.order.id)).data;
  await staff.patch(`/api/shipments/${s1.id}`, { status: 'out_for_delivery' });
  await staff.patch(`/api/shipments/${s1.id}`, { status: 'failed', note: 'Not home' });
  const s2 = await ship(o.order.id);
  assert.equal(s2.status, 201, 'a new attempt is allowed after a failed one');
  await staff.patch(`/api/shipments/${s2.data.id}`, { status: 'returned', restock: true });
  assert.equal(orderRow(o.order.id).status, 'returned');
  assert.equal(stockOf(), before, 'resellable stock goes back on the shelf');
  assert.equal(orderRow(o.order.id).payment_status, 'cod', 'no cash was ever collected');
});

test('cannot cancel an order while a shipment is in progress', async () => {
  const o = await buy('cod');
  const s = (await ship(o.order.id)).data;
  assert.equal((await staff.post(`/api/orders/${o.order.id}/cancel`, {})).status, 409);
  await staff.patch(`/api/shipments/${s.id}`, { status: 'cancelled' });
  assert.equal(orderRow(o.order.id).status, 'confirmed');
  assert.equal((await staff.post(`/api/orders/${o.order.id}/cancel`, {})).status, 200);
});

test('courier webhook: signature required, statuses mapped, late updates ignored', async () => {
  const o = await buy('cod');
  const s = (await ship(o.order.id, { courier: 'Pathao', tracking_number: 'PTH-777' })).data;

  assert.equal((await hookRaw({ tracking_number: 'PTH-777', status: 'delivered' }, { signature: 'deadbeef' })).status, 401);
  assert.equal((await hookRaw({ tracking_number: 'PTH-777', status: 'delivered' }, { secret: 'wrong' })).status, 401);
  assert.equal(orderRow(o.order.id).status, 'packed', 'bad signatures change nothing');

  assert.equal((await hookRaw({ tracking_number: 'PTH-777', status: 'Out For Delivery' })).status, 200);
  assert.equal(orderRow(o.order.id).status, 'shipped');
  assert.equal((await hookRaw({ tracking_number: 'PTH-777', courier: 'pathao', status: 'DELIVERY_COMPLETE' })).status, 200);
  assert.equal(orderRow(o.order.id).status, 'delivered');
  assert.equal(orderRow(o.order.id).payment_status, 'paid');

  // A delayed "in transit" arriving after delivery must not undo it.
  const late = await hookRaw({ tracking_number: 'PTH-777', status: 'in_transit' });
  assert.equal(late.status, 200);
  assert.equal(late.data.ignored, true, 'acknowledged to the courier, but changes nothing');
  assert.equal(t.db.prepare('SELECT status FROM shipments WHERE id = ?').get(s.id).status, 'delivered');
  assert.equal(orderRow(o.order.id).status, 'delivered');
});

test('courier webhook: unknown tracking number, unknown status and missing fields', async () => {
  const o = await buy('cod');
  const s = (await ship(o.order.id, { courier: 'NCM', tracking_number: 'NCM-555' })).data;
  assert.equal((await hookRaw({ tracking_number: 'NOPE', status: 'delivered' })).status, 404);
  assert.equal((await hookRaw({ status: 'delivered' })).status, 400);
  const odd = await hookRaw({ tracking_number: 'NCM-555', status: 'customs hold' });
  assert.equal(odd.status, 200);
  assert.equal(odd.data.ignored, true);
  assert.equal(t.db.prepare('SELECT status FROM shipments WHERE id = ?').get(s.id).status, 'booked');
  const ev = t.db.prepare('SELECT note FROM shipment_events WHERE shipment_id = ? ORDER BY id DESC').get(s.id);
  assert.match(ev.note, /customs hold/);
});

test('webhooks are disabled when no secret is configured', async () => {
  const bare = await startApp({ env: { COURIER_WEBHOOK_SECRET: '' } });
  const res = await fetch(`${bare.base}/api/shipments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'x' }, body: '{}' });
  assert.equal(res.status, 404);
  await bare.stop();
});

test('shipment management needs a staff login', async () => {
  assert.equal((await anon.get('/api/shipments')).status, 401);
  assert.equal((await anon.patch('/api/shipments/1', { status: 'delivered' })).status, 401);
  assert.equal((await (await t.login('customer')).patch('/api/shipments/1', { status: 'delivered' })).status, 403);
});
