import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem } from './helpers.js';

let t, admin, staff;
before(async () => { t = await startApp(); admin = await t.login('admin'); staff = await t.login('staff'); });
after(() => t.stop());

const sale = (body) => staff.post('/api/store/sales', { payment: 'cash', ...body });

test('loyalty: points earned, used as a discount, given back when the sale is cancelled', async () => {
  await admin.put('/api/settings', { loyalty_on: '1', loyalty_per: '100', loyalty_value: '1' });
  const it = await seedItem(staff, { name: 'Loyal tee', quantity: 50, prices: { NPR: 1000 } });
  const s1 = await sale({ items: [{ item_id: it.id, quantity: 2 }], customer: 'Ram Thapa 9811000001' });
  assert.equal(s1.status, 201, JSON.stringify(s1.data));
  assert.equal(s1.data.points_earned, 20);
  const c = (await staff.get('/api/store/customers/find?phone=981-100-0001')).data;
  assert.equal(c.points, 20);
  const s2 = await sale({ items: [{ item_id: it.id, quantity: 1 }], customer_id: c.id, use_points: 15 });
  assert.equal(s2.status, 201, JSON.stringify(s2.data));
  assert.deepEqual([s2.data.discount, s2.data.total, s2.data.points_earned], [15, 985, 9]);
  assert.equal((await staff.get('/api/store/customers/find?phone=9811000001')).data.points, 14);
  assert.equal((await sale({ items: [{ item_id: it.id, quantity: 1 }], customer_id: c.id, use_points: 99 })).status, 409);
  assert.equal((await admin.post(`/api/store/sales/${s2.data.id}/void`, {})).status, 200);
  assert.equal((await staff.get('/api/store/customers/find?phone=9811000001')).data.points, 20, 'used points back, earned ones taken');
  const detail = (await staff.get(`/api/store/customers/c${c.id}`)).data;
  assert.ok(detail.history.length >= 4);
  assert.equal(detail.purchases.length, 2);
});

test('store credit from a return pays a later sale; the till only counts real cash', async () => {
  const it = await seedItem(staff, { name: 'Credit tee', quantity: 50, prices: { NPR: 1000 } });
  const before = (await staff.get('/api/store/day')).data;
  const s = await sale({ items: [{ item_id: it.id, quantity: 1 }], customer: 'Gita 9822000002' });
  const ret = await staff.post('/api/store/returns', { sale_id: s.data.id, method: 'credit', items: [{ sale_item_id: s.data.items[0].id, quantity: 1 }] });
  assert.equal(ret.status, 201, JSON.stringify(ret.data));
  assert.equal(ret.data.method, 'credit');
  let c = (await staff.get('/api/store/customers/find?phone=9822000002')).data;
  assert.equal(c.credit, 1000);
  const s2 = await sale({ items: [{ item_id: it.id, quantity: 2 }], customer_id: c.id, use_credit: 1000, cash_given: 1000 });
  assert.equal(s2.status, 201, JSON.stringify(s2.data));
  assert.deepEqual([s2.data.total, s2.data.credit_used, s2.data.to_pay, s2.data.change], [2000, 1000, 1000, 0]);
  c = (await staff.get('/api/store/customers/find?phone=9822000002')).data;
  assert.equal(c.credit, 0);
  const after = (await staff.get('/api/store/day')).data;
  // Cash in: 1000 (first sale) + 1000 (second sale's cash part); nothing refunded in cash.
  assert.equal(after.cash_in_drawer - before.cash_in_drawer, 2000);
  assert.equal(after.credit_refunds - before.credit_refunds, 1000);
});

test('gift cards: sold (money in, not a sale), spent in parts, cancelled sale gives the balance back', async () => {
  const it = await seedItem(staff, { name: 'Gift tee', quantity: 50, prices: { NPR: 1500 } });
  const before = (await staff.get('/api/store/day')).data;
  const g = await staff.post('/api/store/gift-cards', { amount: 2000, method: 'cash', buyer: 'Hari', client_ref: 'gift-test-0001' });
  assert.equal(g.status, 201);
  assert.match(g.data.code, /^GC-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal((await staff.post('/api/store/gift-cards', { amount: 2000, method: 'cash', client_ref: 'gift-test-0001' })).status, 200, 'sent twice = one card');
  assert.equal((await staff.post('/api/store/gift-cards', { amount: 500, method: 'free' })).status, 403, 'staff cannot give free cards');
  const s = await sale({ items: [{ item_id: it.id, quantity: 1 }], gift_code: g.data.code.toLowerCase() });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  assert.deepEqual([s.data.gift_used, s.data.to_pay], [1500, 0]);
  const s2 = await sale({ items: [{ item_id: it.id, quantity: 1 }], gift_code: g.data.code });
  assert.deepEqual([s2.data.gift_used, s2.data.to_pay], [500, 1000]);
  assert.equal((await staff.get(`/api/store/gift-cards/${g.data.code}`)).data.balance, 0);
  await admin.post(`/api/store/sales/${s2.data.id}/void`, {});
  assert.equal((await staff.get(`/api/store/gift-cards/${g.data.code}`)).data.balance, 500);
  const after = (await staff.get('/api/store/day')).data;
  assert.equal(after.gift_cards_sold - before.gift_cards_sold, 2000);
  assert.equal(after.cash_in_drawer - before.cash_in_drawer, 2000, 'card money in; gift-paid sales add no cash');
});

test('expenses and supplier payments: managers only, profit after expenses, till cash', async () => {
  assert.equal((await staff.post('/api/store/expenses', { amount: 100, category: 'Rent' })).status, 403);
  const before = (await admin.get('/api/store/day')).data;
  assert.equal((await admin.post('/api/store/expenses', { amount: 30000, category: 'Rent', method: 'bank' })).status, 201);
  assert.equal((await admin.post('/api/store/expenses', { amount: 200, category: 'Delivery and courier', method: 'cash', from_till: true })).status, 201);
  const list = (await admin.get('/api/store/expenses')).data;
  assert.equal(list.total, 30200);
  const profit = (await admin.get('/api/store/profit?days=30')).data;
  assert.equal(profit.expenses.total, 30200);
  assert.equal(profit.net_profit, Math.round((profit.total.profit - 30200) * 100) / 100);
  // Supplier: a delivery with a cost, then a part payment.
  const it = await seedItem(staff, { name: 'Sup tee', quantity: 0 });
  const d = await admin.post('/api/store/deliveries', { supplier: 'Nepal Prints', items: [{ item_id: it.id, quantity: 10, unit_cost: 400 }] });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  let bal = (await admin.get('/api/store/supplier-balances')).data.find((s) => s.name === 'Nepal Prints');
  assert.deepEqual([bal.bought, bal.owed], [4000, 4000]);
  assert.equal((await admin.post(`/api/store/suppliers/${bal.id}/payments`, { amount: 1500, method: 'cash', from_till: true })).status, 201);
  bal = (await admin.get('/api/store/supplier-balances')).data.find((s) => s.name === 'Nepal Prints');
  assert.equal(bal.owed, 2500);
  const after = (await admin.get('/api/store/day')).data;
  assert.equal(before.cash_in_drawer - after.cash_in_drawer, 1700, 'cash expense + supplier cash out of the till');
  const hist = (await admin.get(`/api/store/suppliers/${bal.id}/history`)).data.history;
  assert.equal(hist.length, 2);
});
