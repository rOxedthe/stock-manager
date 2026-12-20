import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem, orderBody, fakeProviders } from './helpers.js';
import { redact } from '../src/tracking.js';

let t, staff, admin, anon, item;
before(async () => {
  t = await startApp({ fetchFn: fakeProviders().fetchFn });
  staff = await t.login('staff');
  admin = await t.login('admin');
  anon = t.anon();
  item = await seedItem(staff, { quantity: 50, prices: { NPR: 1000 } });
});
after(() => t.stop());

test('staff actions are written to an audit log that only admins can read', async () => {
  await staff.post(`/api/items/${item.id}/adjust`, { delta: 5, reason: 'Delivery' });
  const mine = (await admin.get('/api/tracking/audit?action=stock.adjust')).data;
  assert.equal(mine[0].action, 'stock.adjust');
  assert.equal(mine[0].user_email, 'staff@test.local');
  assert.equal(mine[0].entity_id, String(item.id));
  assert.equal(mine[0].detail.delta, 5);
  assert.equal((await staff.get('/api/tracking/audit')).status, 403);
  assert.equal((await anon.get('/api/tracking/audit')).status, 401);
});

test('order, payment and shipment actions are all audited', async () => {
  const o = (await anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 1 }]))).data.order;
  await staff.post(`/api/orders/${o.id}/shipments`, { courier: 'NCM', tracking_number: 'A1' });
  await staff.post(`/api/orders/${o.id}/cancel`, {}); // refused (active shipment) - still not logged as done
  const actions = (await admin.get(`/api/tracking/audit?limit=50`)).data.map((a) => a.action);
  for (const a of ['order.create', 'shipment.create']) assert.ok(actions.includes(a), a);
  assert.ok(!actions.includes('order.cancel'), 'a refused action is not recorded as done');
});

test('passwords and tokens are never written to the audit log', async () => {
  await admin.post('/api/users', { email: 'audited@test.local', password: 'super-secret-pw-1', role: 'staff' });
  const raw = JSON.stringify((await admin.get('/api/tracking/audit?limit=200')).data);
  assert.equal(raw.includes('super-secret-pw-1'), false);
  assert.deepEqual(redact({ a: 1, password: 'x', nested: { apiToken: 'y', ok: 'z' } }), { a: 1, password: '[redacted]', nested: { apiToken: '[redacted]', ok: 'z' } });
});

test('anyone can report a problem; repeats are counted, staff can resolve', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await anon.post('/api/tracking/issues/report', { message: 'Checkout button does nothing', url: '/shop/' })).status, 201);
  assert.equal((await anon.post('/api/tracking/issues/report', { message: '   ' })).status, 400);
  const open = (await staff.get('/api/tracking/issues')).data;
  const mine = open.find((i) => i.message === 'Checkout button does nothing');
  assert.equal(mine.count, 3);
  assert.equal(mine.kind, 'user_report');
  assert.equal((await staff.patch(`/api/tracking/issues/${mine.id}`, { status: 'resolved' })).data.status, 'resolved');
  assert.ok(!(await staff.get('/api/tracking/issues')).data.some((i) => i.id === mine.id));
  await anon.post('/api/tracking/issues/report', { message: 'Checkout button does nothing', url: '/shop/' });
  assert.ok((await staff.get('/api/tracking/issues')).data.some((i) => i.id === mine.id), 'a recurring problem re-opens');
  assert.equal((await anon.get('/api/tracking/issues')).status, 401, 'reading issues needs staff');
});

test('browser errors are recorded', async () => {
  assert.equal((await anon.post('/api/tracking/issues/client', { message: 'TypeError: x is undefined', stack: 'at app.js:1', url: '/' })).status, 204);
  assert.ok((await staff.get('/api/tracking/issues')).data.some((i) => i.kind === 'client_error' && /TypeError/.test(i.message)));
});

test('unexpected server errors are tracked without leaking details to the caller', async () => {
  t.ctx.db.exec('DROP TABLE item_prices'); // force a genuine failure inside a handler
  const r = await anon.get('/api/shop/products');
  assert.equal(r.status, 500);
  assert.deepEqual(r.data, { error: 'Something went wrong' });
  const issue = (await staff.get('/api/tracking/issues')).data.find((i) => i.kind === 'server_error');
  assert.ok(issue, 'recorded for staff');
  assert.match(issue.detail, /item_prices/);
  assert.equal(issue.url, 'GET /api/shop/products');
});

test('the AI usage report totals calls, tokens and cost by feature (admin only)', async () => {
  const { tracker } = t.ctx;
  tracker.aiUsage({ feature: 'photo-identify', model: 'claude-sonnet-5-5', inputTokens: 1200, outputTokens: 80, costMicros: 5000, durationMs: 900 });
  tracker.aiUsage({ feature: 'photo-identify', model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 60, costMicros: 4000 });
  tracker.aiUsage({ feature: 'describe-product', model: 'claude-haiku-5-5', inputTokens: 300, outputTokens: 200, costMicros: 700, ok: false });
  const r = (await admin.get('/api/reports/ai-usage')).data;
  assert.equal(r.totals.calls, 3);
  assert.equal(r.totals.input_tokens, 2500);
  assert.equal(r.totals.cost_micros, 9700);
  assert.equal(r.totals.failures, 1);
  assert.equal(r.by_feature.find((f) => f.feature === 'photo-identify').calls, 2);
  assert.equal(r.by_day.length, 1);
  assert.equal((await staff.get('/api/reports/ai-usage')).status, 403);
  assert.equal((await admin.get('/api/reports/ai-usage?from=not-a-date')).status, 400);
  const empty = (await admin.get('/api/reports/ai-usage?from=2000-01-01&to=2000-01-02')).data;
  assert.equal(empty.totals.calls, 0);
});
