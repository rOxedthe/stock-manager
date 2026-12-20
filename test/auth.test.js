import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';

let t;
before(async () => { t = await startApp(); });
after(() => t.stop());

test('stock, orders and reports are closed to signed-out visitors', async () => {
  const anon = t.anon();
  for (const url of ['/api/items', '/api/orders', '/api/products', '/api/reports/summary', '/api/users', '/api/tracking/issues']) {
    assert.equal((await anon.get(url)).status, 401, url);
  }
  assert.equal((await anon.post('/api/items', {})).status, 401);
  // ...but the public storefront and health check are open.
  assert.equal((await anon.get('/api/shop/products')).status, 200);
  assert.equal((await anon.get('/api/health')).status, 200);
});

test('wrong password and unknown email give the same generic error', async () => {
  const anon = t.anon();
  const a = await anon.post('/api/auth/login', { email: 'admin@test.local', password: 'nope-nope-1' });
  const b = await anon.post('/api/auth/login', { email: 'ghost@test.local', password: 'nope-nope-1' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.deepEqual(a.data, b.data);
});

test('login sets an HttpOnly SameSite cookie and /me returns the user without secrets', async () => {
  const c = t.anon();
  const r = await c.post('/api/auth/login', { email: 'ADMIN@test.local', password: 'admin-pass-1' });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.equal(JSON.stringify(r.data).includes('password'), false);
  const me = await c.get('/api/auth/me');
  assert.equal(me.data.user.role, 'admin');
});

test('passwords are stored hashed, not in plain text', () => {
  const row = t.db.prepare("SELECT password_hash FROM users WHERE email = 'admin@test.local'").get();
  assert.match(row.password_hash, /^scrypt\$/);
  assert.equal(row.password_hash.includes('admin-pass-1'), false);
});

test('cross-site POSTs are blocked', async () => {
  const c = await t.login('admin');
  const r = await c.post('/api/items/1/adjust', { delta: 1 }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('roles: customers cannot touch stock, staff cannot manage users', async () => {
  const cust = await t.login('customer');
  const staff = await t.login('staff');
  const admin = await t.login('admin');
  assert.equal((await cust.get('/api/items')).status, 403);
  assert.equal((await cust.get('/api/orders')).status, 403);
  assert.equal((await staff.get('/api/items')).status, 200);
  assert.equal((await staff.get('/api/users')).status, 403);
  assert.equal((await admin.get('/api/users')).status, 200);
});

test('admin can create staff; deactivating a user kills their session', async () => {
  const admin = await t.login('admin');
  const created = await admin.post('/api/users', { email: 'new@test.local', password: 'new-pass-123', role: 'staff', name: 'New' });
  assert.equal(created.status, 201);
  const c = t.anon();
  assert.equal((await c.post('/api/auth/login', { email: 'new@test.local', password: 'new-pass-123' })).status, 200);
  assert.equal((await c.get('/api/items')).status, 200);
  assert.equal((await admin.patch(`/api/users/${created.data.id}`, { active: false })).status, 200);
  assert.equal((await c.get('/api/items')).status, 401);
  assert.equal((await t.anon().post('/api/auth/login', { email: 'new@test.local', password: 'new-pass-123' })).status, 401);
});

test('the last active admin cannot be demoted or disabled', async () => {
  const admin = await t.login('admin');
  const me = (await admin.get('/api/auth/me')).data.user;
  assert.equal((await admin.patch(`/api/users/${me.id}`, { role: 'staff' })).status, 409);
  assert.equal((await admin.patch(`/api/users/${me.id}`, { active: false })).status, 409);
});

test('weak passwords and duplicate emails are rejected', async () => {
  const admin = await t.login('admin');
  assert.equal((await admin.post('/api/users', { email: 'a@b.co', password: 'short', role: 'staff' })).status, 400);
  assert.equal((await admin.post('/api/users', { email: 'not-an-email', password: 'long-enough-1', role: 'staff' })).status, 400);
  assert.equal((await admin.post('/api/users', { email: 'staff@test.local', password: 'long-enough-1', role: 'staff' })).status, 409);
});

test('customers can self-register but only as customers', async () => {
  const c = t.anon();
  const r = await c.post('/api/auth/register', { email: 'shopper@test.local', password: 'shopper-pass-1', name: 'Shopper', role: 'admin' });
  assert.equal(r.status, 201);
  assert.equal(r.data.role, 'customer');
  assert.equal((await c.get('/api/items')).status, 403);
});

test('changing password signs out other sessions', async () => {
  const a = await t.login('customer');
  const b = await t.login('customer');
  assert.equal((await a.post('/api/auth/password', { current: 'wrong-pass-1', next: 'brand-new-pass-1' })).status, 403);
  assert.equal((await a.post('/api/auth/password', { current: 'cust-pass-1', next: 'brand-new-pass-1' })).status, 204);
  assert.equal((await a.get('/api/auth/me')).data.user.role, 'customer');
  assert.equal((await b.get('/api/auth/me')).data.user, null);
});

test('repeated failed logins are rate limited', async () => {
  const c = t.anon();
  let last;
  for (let i = 0; i < 10; i++) last = await c.post('/api/auth/login', { email: 'ratelimit@test.local', password: 'bad-bad-bad' });
  assert.equal(last.status, 429);
});

test('admin adds staff with a username; they sign in with username + password', async () => {
  const admin = await t.login('admin');
  const r = await admin.post('/api/users', { name: 'Ram', username: 'Ram.Shop', password: 'counter-pass-1', role: 'staff' });
  assert.equal(r.status, 201);
  assert.equal(r.data.username, 'ram.shop');
  assert.equal(r.data.email, '');
  assert.equal((await admin.post('/api/users', { username: 'ram.shop', password: 'another-pass-1', role: 'staff' })).status, 409);
  assert.equal((await admin.post('/api/users', { username: 'a b', password: 'another-pass-1', role: 'staff' })).status, 400);
  const c = t.anon();
  assert.equal((await c.post('/api/auth/login', { username: 'RAM.SHOP', password: 'counter-pass-1' })).status, 200);
  assert.equal((await c.get('/api/items')).status, 200);
  assert.equal((await t.anon().post('/api/auth/login', { username: 'ram.shop', password: 'wrong-pass-123' })).status, 401);
  // Admin changes the password: old one stops working.
  await admin.patch(`/api/users/${r.data.id}`, { password: 'new-counter-pass' });
  assert.equal((await t.anon().post('/api/auth/login', { username: 'ram.shop', password: 'counter-pass-1' })).status, 401);
  assert.equal((await t.anon().post('/api/auth/login', { username: 'ram.shop', password: 'new-counter-pass' })).status, 200);
});
