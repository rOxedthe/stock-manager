import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem, orderBody } from './helpers.js';

let t, admin, staff;
before(async () => { t = await startApp(); admin = await t.login('admin'); staff = await t.login('staff'); });
after(() => t.stop());

test('discount codes: create, check, applied to the order total, limits', async () => {
  const it = await seedItem(staff, { name: 'Code tee', quantity: 10, prices: { NPR: 1000 } });
  assert.equal((await staff.post('/api/discounts', { code: 'DASHAIN10', kind: 'percent', value: 10, max_uses: 1 })).status, 201);
  assert.equal((await staff.post('/api/discounts', { code: 'dashain10', kind: 'percent', value: 5 })).status, 409, 'same code in other capitals');
  await staff.post('/api/discounts', { code: 'FLAT500', kind: 'amount', value: 500, min_total: 3000 });
  const shop = t.anon();
  const chk = await shop.get('/api/shop/discount?code=dashain10&currency=NPR&subtotal=2000');
  assert.deepEqual([chk.status, chk.data.discount, chk.data.label], [200, 200, '10% off']);
  assert.equal((await shop.get('/api/shop/discount?code=FLAT500&currency=NPR&subtotal=2000')).status, 400, 'below minimum');
  assert.equal((await shop.get('/api/shop/discount?code=NOPE&currency=NPR&subtotal=2000')).status, 400);
  const o = await shop.post('/api/shop/orders', orderBody([{ item_id: it.id, quantity: 2 }], { discount_code: 'dashain10', client_ref: 'disc-order-0001' }));
  assert.equal(o.status, 201, JSON.stringify(o.data));
  const full = (await admin.get(`/api/orders/${o.data.id ?? o.data.order?.id}`)).data;
  const ord = full.order ?? full;
  assert.equal(ord.discount, 20000); assert.equal(ord.discount_code, 'DASHAIN10');
  assert.equal(ord.total, ord.subtotal - 20000 + ord.shipping_fee);
  const again = await shop.post('/api/shop/orders', orderBody([{ item_id: it.id, quantity: 1 }], { discount_code: 'DASHAIN10', client_ref: 'disc-order-0002' }));
  assert.equal(again.status, 400, 'used up');
  const list = (await staff.get('/api/discounts')).data;
  assert.equal(list.find((d) => d.code === 'DASHAIN10').uses, 1);
  await staff.patch(`/api/discounts/${list.find((d) => d.code === 'FLAT500').id}`, { active: false });
  assert.equal((await shop.get('/api/shop/discount?code=FLAT500&currency=NPR&subtotal=5000')).status, 400, 'switched off');
});
