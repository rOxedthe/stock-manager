import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startApp, seedItem, orderBody, fakeProviders, esewaRedirectData, ESEWA_TEST_SECRET } from './helpers.js';

let t, staff, anon, fp, item;
before(async () => {
  fp = fakeProviders();
  t = await startApp({ fetchFn: fp.fetchFn });
  staff = await t.login('staff');
  anon = t.anon();
  item = await seedItem(staff, { quantity: 500, prices: { NPR: 1000 } });
});
after(() => t.stop());

const buy = (method, qty = 1) => anon.post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: qty }], { payment_method: method }));
const orderRow = (id) => t.db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const payRow = (orderId) => t.db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY id DESC').get(orderId);
const issues = () => t.db.prepare('SELECT message FROM issues').all().map((i) => i.message);

// ---------------------------------------------------------------- eSewa
test('eSewa: the form sent to the customer is correctly signed and totals match', async () => {
  const r = await buy('esewa');
  const ins = r.data.instruction;
  assert.equal(ins.type, 'redirect');
  assert.equal(ins.method, 'POST');
  assert.equal(ins.url, 'https://rc-epay.esewa.com.np/api/epay/main/v2/form');
  const f = ins.fields;
  assert.equal(f.total_amount, '1150.00', 'rupees 1000 + 150 shipping');
  assert.equal(f.amount, f.total_amount);
  assert.equal(f.product_code, 'EPAYTEST');
  assert.equal(f.signed_field_names, 'total_amount,transaction_uuid,product_code');
  const sig = crypto.createHmac('sha256', ESEWA_TEST_SECRET).update(`total_amount=1150.00,transaction_uuid=${f.transaction_uuid},product_code=EPAYTEST`).digest('base64');
  assert.equal(f.signature, sig);
  assert.match(f.transaction_uuid, /^[A-Za-z0-9-]+$/, 'eSewa allows letters, digits and hyphens only');
  assert.match(f.success_url, /\/api\/payments\/esewa\/return\/ORD-\d+-[0-9a-f]+$/);
  assert.equal(JSON.stringify(r.data).includes(ESEWA_TEST_SECRET), false, 'secret never leaves the server');
  assert.equal(r.data.order.status, 'pending');
});

test('eSewa: a genuine success redirect confirms the order (and is idempotent)', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields;
  fp.state.esewa.set(f.transaction_uuid, { status: 'COMPLETE', ref: '0001XYZ' });
  const path = new URL(f.success_url).pathname;
  const data = esewaRedirectData({ uuid: f.transaction_uuid, total: '1150.0' });
  const cb = await anon.get(`${path}?data=${encodeURIComponent(data)}`);
  assert.equal(cb.status, 303);
  assert.match(cb.headers.get('location'), new RegExp(`^/shop/order\\.html\\?o=${r.data.order.number}&t=${r.data.token}$`));
  const o = orderRow(r.data.order.id);
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.status, 'confirmed');
  assert.equal(o.expires_at, null);
  assert.equal(payRow(o.id).provider_ref, '0001XYZ');
  await anon.get(`${path}?data=${encodeURIComponent(data)}`); // browser refresh / replay
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM payments WHERE order_id = ? AND status = 'paid'").get(o.id).n, 1);
});

test('eSewa: a forged redirect (bad signature) does not mark the order paid', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields;
  fp.state.esewa.set(f.transaction_uuid, { status: 'COMPLETE', ref: 'X' }); // even if eSewa would say complete
  const forged = esewaRedirectData({ uuid: f.transaction_uuid, total: '1150.0', secret: 'attacker-guess' });
  await anon.get(`${new URL(f.success_url).pathname}?data=${encodeURIComponent(forged)}`);
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');
  assert.equal(payRow(r.data.order.id).status, 'failed');
});

test('eSewa: a correctly signed redirect is still not enough if eSewa itself says not paid', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields; // eSewa has no record of this transaction
  const data = esewaRedirectData({ uuid: f.transaction_uuid, total: '1150.0' });
  await anon.get(`${new URL(f.success_url).pathname}?data=${encodeURIComponent(data)}`);
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');
});

test('eSewa: a valid response for a different amount or transaction is rejected', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields;
  fp.state.esewa.set(f.transaction_uuid, { status: 'COMPLETE', ref: 'Y' });
  const cheap = esewaRedirectData({ uuid: f.transaction_uuid, total: '10.0' }); // signed correctly, paid far less
  await anon.get(`${new URL(f.success_url).pathname}?data=${encodeURIComponent(cheap)}`);
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');

  const other = await buy('esewa');
  const replay = esewaRedirectData({ uuid: f.transaction_uuid, total: '1150.0' }); // another order's genuine receipt
  await anon.get(`${new URL(other.data.instruction.fields.success_url).pathname}?data=${encodeURIComponent(replay)}`);
  assert.equal(orderRow(other.data.order.id).payment_status, 'unpaid');
});

test('eSewa: if the status API reports a different amount than we asked for, it is not paid', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields;
  fp.state.esewa.set(f.transaction_uuid, { status: 'COMPLETE', ref: 'Z', total: '500.00' });
  const data = esewaRedirectData({ uuid: f.transaction_uuid, total: '1150.0' });
  await anon.get(`${new URL(f.success_url).pathname}?data=${encodeURIComponent(data)}`);
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');
});

test('eSewa: failure URL marks the attempt failed, leaves the order open for a retry', async () => {
  const r = await buy('esewa');
  const f = r.data.instruction.fields;
  const cb = await anon.get(new URL(f.failure_url).pathname);
  assert.equal(cb.status, 303);
  assert.equal(payRow(r.data.order.id).status, 'failed');
  assert.equal(orderRow(r.data.order.id).status, 'pending');
  const retry = await anon.post(`/api/shop/orders/${r.data.order.number}/pay`, { token: r.data.token, method: 'khalti' });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.instruction.method, 'GET');
});

// ---------------------------------------------------------------- Khalti
test('Khalti: amount is sent in paisa, pidx stored, payment succeeds only when Khalti says Completed', async () => {
  const r = await buy('khalti');
  assert.match(r.data.instruction.url, /^https:\/\/test-pay\.khalti\.com\/\?pidx=pidx-\d+$/);
  const pay = payRow(r.data.order.id);
  assert.ok(pay.provider_ref.startsWith('pidx-'));
  assert.equal(fp.state.khalti.get(pay.provider_ref).amount, 115000);
  assert.equal(fp.state.khalti.get(pay.provider_ref).order, pay.reference);

  // Customer returns before paying: still pending.
  const path = `/api/payments/khalti/return/${pay.reference}`;
  await anon.get(`${path}?pidx=${pay.provider_ref}&status=Completed`); // URL claims success, Khalti disagrees
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid', 'URL status is never trusted');

  fp.state.khalti.get(pay.provider_ref).status = 'Completed';
  const cb = await anon.get(`${path}?pidx=${pay.provider_ref}&status=Completed`);
  assert.equal(cb.status, 303);
  const o = orderRow(r.data.order.id);
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.status, 'confirmed');
  assert.equal(payRow(o.id).provider_ref, `KT-${pay.provider_ref}`);
});

test('Khalti: cancelled/expired payments fail; a mismatched amount is never accepted', async () => {
  const a = await buy('khalti');
  const pa = payRow(a.data.order.id);
  fp.state.khalti.get(pa.provider_ref).status = 'User canceled';
  await anon.get(`/api/payments/khalti/return/${pa.reference}?pidx=${pa.provider_ref}`);
  assert.equal(payRow(a.data.order.id).status, 'failed');
  assert.equal(orderRow(a.data.order.id).payment_status, 'unpaid');

  const b = await buy('khalti');
  const pb = payRow(b.data.order.id);
  Object.assign(fp.state.khalti.get(pb.provider_ref), { status: 'Completed', amount: 1000 });
  await anon.get(`/api/payments/khalti/return/${pb.reference}?pidx=${pb.provider_ref}`);
  assert.equal(orderRow(b.data.order.id).payment_status, 'unpaid');
  assert.ok(issues().some((m) => /amount mismatch/i.test(m)), 'mismatch is recorded as an issue');
});

test('Khalti: a pidx from another payment is rejected', async () => {
  const a = await buy('khalti'), b = await buy('khalti');
  const pa = payRow(a.data.order.id), pb = payRow(b.data.order.id);
  fp.state.khalti.get(pb.provider_ref).status = 'Completed';
  await anon.get(`/api/payments/khalti/return/${pa.reference}?pidx=${pb.provider_ref}`);
  assert.equal(orderRow(a.data.order.id).payment_status, 'unpaid');
});

test('Khalti is not offered below its Rs 10 minimum', async () => {
  const cheap = await seedItem(staff, { name: 'Sticker', quantity: 10, prices: { NPR: 1 } });
  const free = await t.ctx.payments.availableMethods({ currency: 'NPR', total: 100 + 15000 });
  assert.ok(free.some((m) => m.id === 'khalti'));
  const tiny = t.ctx.payments.availableMethods({ currency: 'NPR', total: 500 });
  assert.ok(!tiny.some((m) => m.id === 'khalti'));
  const r = await anon.post('/api/shop/orders', orderBody([{ item_id: cheap.id, quantity: 1 }], { payment_method: 'khalti', fulfilment: 'pickup', shipping: {} }));
  assert.equal(r.status, 201);
  assert.match(r.data.payment_error, /larger order total/);
});

// ---------------------------------------------------------------- failures & edge cases
test('if the provider is down when starting, the order is kept and the customer is told', async () => {
  fp.state.khaltiInitiateFails = true;
  const r = await buy('khalti');
  fp.state.khaltiInitiateFails = false;
  assert.equal(r.status, 201);
  assert.match(r.data.payment_error, /not responding/i);
  assert.equal(r.data.instruction, null);
  assert.equal(r.data.order.status, 'pending');
  const retry = await anon.post(`/api/shop/orders/${r.data.order.number}/pay`, { token: r.data.token, method: 'khalti' });
  assert.equal(retry.status, 200);
  assert.ok(issues().some((m) => /khalti could not start/i.test(m)));
});

test('if verification fails because the provider is unreachable, the order stays pending for the sweep', async () => {
  const r = await buy('khalti');
  const p = payRow(r.data.order.id);
  fp.state.khalti.get(p.provider_ref).status = 'Completed';
  fp.state.down = true;
  const cb = await anon.get(`/api/payments/khalti/return/${p.reference}?pidx=${p.provider_ref}`);
  fp.state.down = false;
  assert.equal(cb.status, 303, 'customer still lands on their order page');
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');
  assert.equal(await t.ctx.payments.reconcileOrder(r.data.order.id), true, 'later reconciliation completes it');
  assert.equal(orderRow(r.data.order.id).status, 'confirmed');
});

test('paying after the order was cancelled is recorded and flagged for refund', async () => {
  const r = await buy('khalti');
  const p = payRow(r.data.order.id);
  await staff.post(`/api/orders/${r.data.order.id}/cancel`, {});
  fp.state.khalti.get(p.provider_ref).status = 'Completed';
  await anon.get(`/api/payments/khalti/return/${p.reference}?pidx=${p.provider_ref}`);
  const o = orderRow(r.data.order.id);
  assert.equal(o.status, 'cancelled');
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.flag, 'refund_needed');
  assert.ok(issues().some((m) => /refund needed/i.test(m)));
  const q = (await staff.get('/api/orders?flag=refund_needed')).data;
  assert.ok(q.some((x) => x.id === o.id));
  const done = await staff.post(`/api/orders/${o.id}/refunded`, { note: 'Refunded in Khalti portal' });
  assert.equal(done.data.payment_status, 'refunded');
  assert.equal(done.data.flag, null);
});

test('unknown provider, wrong provider for a reference, and unknown reference go nowhere harmful', async () => {
  const r = await buy('esewa');
  const ref = payRow(r.data.order.id).reference;
  assert.equal((await anon.get(`/api/payments/khalti/return/${ref}`)).headers.get('location'), '/shop/', 'wrong provider for this reference');
  assert.equal((await anon.get('/api/payments/esewa/return/NOPE-123')).headers.get('location'), '/shop/');
  assert.equal(orderRow(r.data.order.id).payment_status, 'unpaid');
});

// ---------------------------------------------------------------- QR / manual
test('QR/bank payment: customer sees the QR; only staff can confirm it', async () => {
  const r = await buy('manual_qr');
  assert.equal(r.data.instruction.type, 'manual');
  assert.equal(r.data.instruction.imageUrl, 'https://example.com/qr.png');
  assert.equal(r.data.instruction.remarks, r.data.order.number);
  assert.equal(r.data.instruction.amount, 115000);
  const pay = payRow(r.data.order.id);
  assert.equal((await anon.post(`/api/payments/${pay.id}/confirm`, {})).status, 401);
  assert.equal((await (await t.login('customer')).post(`/api/payments/${pay.id}/confirm`, {})).status, 403);
  assert.equal((await staff.post(`/api/payments/${pay.id}/confirm`, { reference: 'FP-8891' })).status, 200);
  const o = orderRow(r.data.order.id);
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.status, 'confirmed');
  assert.equal(payRow(o.id).provider_ref, 'FP-8891');
  const hold = (await buy('manual_qr')).data.order;
  const mins = (Date.parse(orderRow(hold.id).expires_at) - Date.now()) / 60000;
  assert.ok(mins > 100 && mins <= 121, `QR orders are held ~2h, got ${mins}`);
});

test('the order page lists only the methods that still make sense', async () => {
  const r = await buy('khalti');
  const view = await anon.get(`/api/shop/orders/${r.data.order.number}?token=${r.data.token}`);
  assert.ok(view.data.methods.some((m) => m.id === 'esewa'));
  assert.ok(!view.data.methods.some((m) => m.id === 'cash'), 'cash is staff-only');
  const cod = await buy('cod');
  assert.deepEqual((await anon.get(`/api/shop/orders/${cod.data.order.number}?token=${cod.data.token}`)).data.methods, []);
  assert.equal((await anon.post(`/api/shop/orders/${cod.data.order.number}/pay`, { token: cod.data.token, method: 'esewa' })).status, 409);
});

test('provider secrets and raw provider data never appear in customer responses', async () => {
  const r = await buy('khalti');
  const view = JSON.stringify((await anon.get(`/api/shop/orders/${r.data.order.number}?token=${r.data.token}`)).data);
  for (const bad of ['test_secret_key', 'provider_ref', '"raw"', 'password']) assert.equal(view.includes(bad), false, bad);
});

test('providers are off unless configured', async () => {
  const bare = await startApp({ env: { ESEWA_ENV: '', KHALTI_SECRET_KEY: '', MANUAL_QR_IMAGE_URL: '', COD_ENABLED: 'false' } });
  const m = (await bare.anon().get('/api/shop/config')).data.methods;
  assert.deepEqual(m, []);
  await bare.stop();
});
