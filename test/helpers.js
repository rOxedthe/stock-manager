import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createUser } from '../src/auth.js';

export const ESEWA_TEST_SECRET = '8gBm/:&EnhH.1/q(';

// Smallest valid PNG (1x1 pixel).
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** In-memory stand-ins for eSewa and Khalti, so tests never touch the network. */
export function fakeProviders() {
  const state = { esewa: new Map(), khalti: new Map(), down: false, calls: [], seq: 0 };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(String(url));
    state.calls.push(`${opts.method ?? 'GET'} ${u.hostname}${u.pathname}`);
    if (state.down) throw new Error('network down');
    if (u.hostname === 'uat.esewa.com.np') {
      const rec = state.esewa.get(u.searchParams.get('transaction_uuid'));
      return json(rec
        ? { status: rec.status, ref_id: rec.ref, total_amount: rec.total ?? u.searchParams.get('total_amount'), transaction_uuid: u.searchParams.get('transaction_uuid') }
        : { status: 'NOT_FOUND' });
    }
    if (u.hostname === 'dev.khalti.com') {
      if (!/^Key /.test(opts.headers?.Authorization ?? '')) return json({ detail: 'Invalid token.' }, 401);
      const body = JSON.parse(opts.body);
      if (u.pathname.endsWith('/epayment/initiate/')) {
        if (state.khaltiInitiateFails) return json({ detail: 'nope' }, 400);
        const pidx = `pidx-${++state.seq}`;
        state.khalti.set(pidx, { status: 'Initiated', amount: body.amount, order: body.purchase_order_id });
        return json({ pidx, payment_url: `https://test-pay.khalti.com/?pidx=${pidx}`, expires_in: 1800 });
      }
      if (u.pathname.endsWith('/epayment/lookup/')) {
        const rec = state.khalti.get(body.pidx);
        if (!rec) return json({ detail: 'Not found.' }, 404);
        const bad = ['Expired', 'User canceled'].includes(rec.status);
        return json({ pidx: body.pidx, total_amount: rec.amount, status: rec.status, transaction_id: rec.status === 'Completed' ? `KT-${body.pidx}` : null, fee: 0, refunded: false }, bad ? 400 : 200);
      }
    }
    return json({ error: 'unexpected host in test' }, 500);
  };
  return { state, fetchFn };
}

/** What eSewa redirects the browser back with: base64 JSON, signed with the merchant secret. */
export function esewaRedirectData({ uuid, total, status = 'COMPLETE', secret = ESEWA_TEST_SECRET, code = 'EPAYTEST' }) {
  const d = {
    transaction_code: '000TEST', status, total_amount: total, transaction_uuid: uuid, product_code: code,
    signed_field_names: 'transaction_code,status,total_amount,transaction_uuid,product_code,signed_field_names',
  };
  d.signature = crypto.createHmac('sha256', secret).update(d.signed_field_names.split(',').map((n) => `${n}=${d[n]}`).join(',')).digest('base64');
  return Buffer.from(JSON.stringify(d)).toString('base64');
}

export const TEST_ENV = {
  PUBLIC_URL: 'http://localhost', ESEWA_ENV: 'test', KHALTI_SECRET_KEY: 'test_secret_key', KHALTI_ENV: 'test',
  MANUAL_QR_IMAGE_URL: 'https://example.com/qr.png', COURIER_WEBHOOK_SECRET: 'whsec_test', SHIPPING_FEES: '{"NPR":150}',
};

/** Cookie-aware API client. */
function makeClient(base) {
  let cookie = '';
  async function call(method, url, body, headers = {}) {
    const isForm = body instanceof FormData;
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [pair] = c.split(';');
      cookie = /Max-Age=0/i.test(c) ? '' : pair;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  return {
    get: (u, h) => call('GET', u, undefined, h), post: (u, b, h) => call('POST', u, b ?? {}, h),
    patch: (u, b, h) => call('PATCH', u, b, h), put: (u, b, h) => call('PUT', u, b, h), del: (u) => call('DELETE', u),
    raw: call,
  };
}

export async function startApp({ env = {}, overrides = {}, fetchFn } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-test-'));
  const config = loadConfig({ ...TEST_ENV, ...env }, { orderRateMax: 1000, lookupRateMax: 1000, ...overrides });
  const app = createApp({ dataDir: dir, config, fetchFn });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { db } = app.locals.ctx;

  const accounts = {
    admin: { email: 'admin@test.local', password: 'admin-pass-1', role: 'admin' },
    staff: { email: 'staff@test.local', password: 'staff-pass-1', role: 'staff' },
    customer: { email: 'cust@test.local', password: 'cust-pass-1', role: 'customer' },
  };
  for (const a of Object.values(accounts)) await createUser(db, { ...a, name: a.role });
  // The shared test staff login may do everything; permission limits are tested separately.
  db.prepare("UPDATE users SET perms = ? WHERE email = 'staff@test.local'").run(JSON.stringify({ delete: true }));

  async function login(who) {
    const c = makeClient(base);
    const r = await c.post('/api/auth/login', { email: accounts[who].email, password: accounts[who].password });
    if (r.status !== 200) throw new Error(`login ${who} failed: ${r.status}`);
    return c;
  }

  return {
    app, ctx: app.locals.ctx, db, base, config, accounts,
    anon: () => makeClient(base), login,
    async stop() {
      await new Promise((r) => server.close(r));
      app.locals.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Create a priced, stocked item through the API; returns the item. */
export async function seedItem(staff, { name = 'Classic hoodie', size = 'M', color = 'Black', quantity = 10, prices = { NPR: 1000, USD: 8 }, extra = {} } = {}) {
  const fd = new FormData();
  Object.entries({ name, size, color, quantity: String(quantity), category: 'Hoodie', prices: JSON.stringify(prices), ...extra })
    .forEach(([k, v]) => fd.append(k, v));
  const r = await staff.raw('POST', '/api/items', fd);
  if (r.status !== 201) throw new Error(`seedItem failed: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

export const orderBody = (items, extra = {}) => ({
  items,
  currency: 'NPR',
  contact: { name: 'Sita Rai', phone: '9800000000', email: 'sita@example.com' },
  shipping: { address: 'Baneshwor', city: 'Kathmandu', district: 'Kathmandu' },
  payment_method: 'cod',
  ...extra,
});
