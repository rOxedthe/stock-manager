import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem } from './helpers.js';

let t, staff, admin;
before(async () => { t = await startApp(); staff = await t.login('staff'); admin = await t.login('admin'); });
after(() => t.stop());
const qty = async (id) => (await staff.get(`/api/items/${id}`)).data.quantity;

test('quick sale: stock goes down, discount and change, retry safe, all-or-nothing', async () => {
  const a = await seedItem(staff, { name: 'Sale hoodie', quantity: 5, prices: { NPR: 3500 } });
  const b = await seedItem(staff, { name: 'Sale cap', quantity: 1, prices: { NPR: 900 } });
  const body = { items: [{ item_id: a.id, quantity: 2 }, { item_id: b.id, quantity: 1 }], payment: 'cash', cash_given: 8000,
    discount: { type: 'percent', value: 10, reason: 'Regular customer' }, client_ref: 'sale-ref-0001' };
  const r = await staff.post('/api/store/sales', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual([r.data.subtotal, r.data.discount, r.data.total, r.data.change], [7900, 790, 7110, 890]);
  assert.match(r.data.number, /^S-\d{6}$/);
  assert.equal((await staff.post('/api/store/sales', body)).status, 200, 'same sale twice is saved once');
  assert.deepEqual([await qty(a.id), await qty(b.id)], [3, 0]);
  // Not enough of the second line: nothing changes.
  const bad = await staff.post('/api/store/sales', { items: [{ item_id: a.id, quantity: 1 }, { item_id: b.id, quantity: 1 }], payment: 'qr' });
  assert.equal(bad.status, 409);
  assert.equal(await qty(a.id), 3);
  assert.equal((await staff.post('/api/store/sales', { items: [{ item_id: a.id, quantity: 1 }], payment: 'cash', cash_given: 10 })).status, 400);
  // Cancel (admin only) puts stock back.
  assert.equal((await staff.post(`/api/store/sales/${r.data.id}/void`, {})).status, 403);
  assert.equal((await admin.post(`/api/store/sales/${r.data.id}/void`, {})).data.status, 'void');
  assert.deepEqual([await qty(a.id), await qty(b.id)], [5, 1]);
});

test('end of day: expected cash from cash sales plus float', async () => {
  const it = await seedItem(staff, { name: 'Day tee', quantity: 9, prices: { NPR: 1000 } });
  await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 2 }], payment: 'cash' });
  await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 1 }], payment: 'qr' });
  const before = (await staff.get('/api/store/day')).data;
  const r = await staff.post('/api/store/day/close', { counted: 2400 + before.cash - 2000, float: 500 });
  const c = r.data.closes[0];
  assert.equal(c.expected, before.cash + 500);
  assert.equal(c.difference, -100);
});

test('cost price: admins only; profit report', async () => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: 'Cost tee', quantity: '10', prices: '{"NPR":1500}', cost: '600' })) fd.append(k, v);
  const it = (await admin.raw('POST', '/api/items', fd)).data;
  assert.equal(it.cost, 600);
  assert.equal('cost' in (await staff.get(`/api/items/${it.id}`)).data, false, 'staff never see cost');
  const f2 = new FormData(); f2.append('cost', '1');
  await staff.raw('PATCH', `/api/items/${it.id}`, f2);
  assert.equal((await admin.get(`/api/items/${it.id}`)).data.cost, 600, 'staff cannot change cost');
  await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 3 }], payment: 'card' });
  assert.equal((await staff.get('/api/store/profit')).status, 403);
  const p = (await admin.get('/api/store/profit?days=1')).data;
  const row = p.by_class.find((x) => x.class === 'Hoodie');
  assert.ok(p.total.profit >= 2700 && row);
  assert.equal(p.total.revenue >= 0, true);
  assert.ok(p.stock.at_cost >= 7 * 600);
});

test('stock count: saved as you go, apply changes only what differs', async () => {
  const a = await seedItem(staff, { name: 'Count A', quantity: 5 });
  const b = await seedItem(staff, { name: 'Count B', quantity: 4 });
  const c = (await staff.post('/api/store/counts', {})).data;
  assert.equal((await staff.post('/api/store/counts', {})).data.id, c.id, 'one open count at a time');
  await staff.put(`/api/store/counts/${c.id}/lines/${a.id}`, { counted: 3 });
  await staff.put(`/api/store/counts/${c.id}/lines/${b.id}`, { counted: 4 });
  assert.equal((await staff.get('/api/store/counts/open')).data.lines.length, 2);
  const r = await staff.post(`/api/store/counts/${c.id}/apply`, { reason: 'Damaged' });
  assert.equal(r.data.changed, 1);
  assert.deepEqual([await qty(a.id), await qty(b.id)], [3, 4]);
  const hist = (await staff.get(`/api/items/${a.id}`)).data.movements[0];
  assert.deepEqual([hist.delta, hist.reason], [-2, 'Stock count: Damaged']);
  assert.equal((await staff.put(`/api/store/counts/${c.id}/lines/${a.id}`, { counted: 1 })).status, 409);
  assert.equal((await staff.get('/api/store/counts/open')).data, null);
});
