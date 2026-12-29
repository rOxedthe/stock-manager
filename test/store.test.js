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

test('returns: refund what was paid, stock back, cannot return more than sold, cash drawer adjusts', async () => {
  const it = await seedItem(staff, { name: 'Return tee', quantity: 5, prices: { NPR: 1000 } });
  const s = (await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 2 }], payment: 'cash', discount: { type: 'amount', value: 200 } })).data;
  const day0 = (await staff.get('/api/store/day')).data;
  const line = s.items[0];
  const r = await staff.post('/api/store/returns', { sale_id: s.id, method: 'cash', reason: 'Too small', items: [{ sale_item_id: line.id, quantity: 1 }], client_ref: 'ret-ref-00001' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.refund, 900, 'refund is the price after the discount');
  assert.match(r.data.number, /^RT-\d{6}$/);
  assert.equal((await staff.post('/api/store/returns', { sale_id: s.id, method: 'cash', items: [{ sale_item_id: line.id, quantity: 1 }], client_ref: 'ret-ref-00001' })).status, 200, 'saved once');
  assert.equal(await qty(it.id), 4);
  assert.equal(r.data.sale.items[0].returned, 1);
  // Damaged: refund but not back on the shelf.
  await staff.post('/api/store/returns', { sale_id: s.id, method: 'qr', items: [{ sale_item_id: line.id, quantity: 1, restock: false }] });
  assert.equal(await qty(it.id), 4);
  assert.equal((await staff.post('/api/store/returns', { sale_id: s.id, method: 'cash', items: [{ sale_item_id: line.id, quantity: 1 }] })).status, 409);
  const day1 = (await staff.get('/api/store/day')).data;
  assert.equal(day1.cash_in_drawer, day0.cash_in_drawer - 900);
  assert.equal((await staff.get(`/api/store/sales?q=${s.number}`)).data[0].id, s.id);
});

test('deliveries: stock up, supplier saved, average cost for admins, staff cannot set cost', async () => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: 'Delivery cap', quantity: '10', cost: '100' })) fd.append(k, v);
  const it = (await admin.raw('POST', '/api/items', fd)).data;
  const d = await admin.post('/api/store/deliveries', { supplier: 'KTM Nepal', invoice: 'INV-7', items: [{ item_id: it.id, quantity: 10, unit_cost: 200 }], client_ref: 'del-ref-00001' });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  assert.equal(d.data.total_cost, 2000);
  assert.equal((await admin.post('/api/store/deliveries', { items: [{ item_id: it.id, quantity: 10 }], client_ref: 'del-ref-00001' })).status, 200);
  const after = (await admin.get(`/api/items/${it.id}`)).data;
  assert.deepEqual([after.quantity, after.cost], [20, 150]);
  const s = await staff.post('/api/store/deliveries', { supplier: 'ktm nepal', items: [{ item_id: it.id, quantity: 1, unit_cost: 1 }] });
  assert.equal(s.data.total_cost, undefined);
  assert.equal((await admin.get(`/api/items/${it.id}`)).data.cost, 150, 'staff cost ignored');
  const sup = (await staff.get('/api/store/suppliers')).data;
  assert.equal(sup.filter((x) => x.name.toLowerCase() === 'ktm nepal').length, 1);
  assert.equal(sup.find((x) => x.name === 'KTM Nepal').deliveries, 2);
});

test('assign barcodes: shop EAN-13 codes, only to items without one', async () => {
  const a = await seedItem(staff, { name: 'No code', quantity: 1 });
  const r = await staff.post('/api/items/assign-barcodes', { ids: [a.id] });
  assert.equal(r.data.assigned, 1);
  const code = (await staff.get(`/api/items/${a.id}`)).data.barcode;
  assert.match(code, /^20\d{11}$/);
  assert.equal((await staff.post('/api/items/assign-barcodes', { ids: [a.id] })).data.assigned, 0);
});

test('insights, monthly report, reorder list, bulk edit', async () => {
  const a = await seedItem(staff, { name: 'Ins best', quantity: 20, prices: { NPR: 1000 }, extra: { category: 'InsClass', reorder_level: '5' } });
  const b = await seedItem(staff, { name: 'Ins slow', quantity: 3, prices: { NPR: 2000 }, extra: { category: 'InsClass', reorder_level: '5' } });
  await staff.post('/api/store/sales', { items: [{ item_id: a.id, quantity: 4 }], payment: 'cash' });
  const ins = (await staff.get('/api/store/insights?days=30')).data;
  assert.equal(ins.best.find((x) => x.id === a.id).units, 4);
  assert.ok(ins.worst.some((x) => x.id === b.id));
  assert.ok(ins.staff.length >= 1);
  const csv = await staff.raw('GET', '/api/store/export/month.csv');
  assert.equal(csv.status, 200);
  assert.match(String(csv.data), /Shop sale.*Ins best/);
  const ro = (await staff.get('/api/store/reorder')).data;
  assert.ok(ro.some((x) => x.id === b.id) && !ro.some((x) => x.id === a.id));
  const up = await staff.post('/api/items/bulk', { ids: [a.id, b.id], action: 'price_percent', value: 10 });
  assert.equal(up.data.changed, 2, JSON.stringify(up.data));
  assert.equal((await staff.get(`/api/items/${b.id}`)).data.prices.NPR, 2200);
  await staff.post('/api/items/bulk', { ids: [a.id, b.id], action: 'move', value: { category: 'Moved', subclass: 'Sub' } });
  assert.equal((await staff.get(`/api/items/${a.id}`)).data.subclass, 'Sub');
  assert.ok((await staff.get('/api/classes')).data.some((c) => c.name === 'Moved' && c.children.some((s) => s.name === 'Sub')));
  assert.equal((await staff.post('/api/items/bulk', { ids: [a.id], action: 'cost_set', value: 5 })).status, 403);
});

test('customers: shop and online purchases grouped by phone, with history', async () => {
  const it = await seedItem(staff, { name: 'Cust tee', quantity: 20, prices: { NPR: 1000 } });
  await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 1 }], payment: 'cash', customer: 'Sita Rai 9800000001' });
  await staff.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 2 }], payment: 'qr', customer: '980-000-0001' });
  const list = (await staff.get('/api/store/customers?q=sita')).data;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].visits, list[0].spent], ['Sita Rai', 2, 3000]);
  const one = (await staff.get(`/api/store/customers/${list[0].key}`)).data;
  assert.equal(one.purchases.length, 2);
  assert.equal(one.purchases[0].items[0].name, 'Cust tee');
});
