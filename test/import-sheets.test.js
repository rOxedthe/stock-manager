import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startApp } from './helpers.js';

// Google Sheets: the app only ever calls docs.google.com's export address.
const calls = [];
const SHEET = fs.readFileSync(new URL('../public/stock-import-template.csv', import.meta.url), 'utf8');
const fetchFn = async (url) => {
  calls.push(String(url));
  if (String(url).includes('PRIVATEPRIVATEPRIVATE1')) return new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } });
  if (String(url).startsWith('https://docs.google.com/spreadsheets/d/')) return new Response(SHEET, { headers: { 'content-type': 'text/csv' } });
  return new Response('no', { status: 404 });
};

let t, admin, staff;
before(async () => { t = await startApp({ fetchFn }); admin = await t.login('admin'); staff = await t.login('staff'); });
after(() => t.stop());

const send = (who, fields) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); return who.raw('POST', '/api/import', fd); };

test('Google Sheets link: reads the linked tab, saves the cost for admins', async () => {
  const link = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=12345';
  const pre = await send(admin, { dry: '1', sheet_url: link });
  assert.equal(pre.status, 200, JSON.stringify(pre.data));
  assert.equal(pre.data.summary.new, 3);
  assert.equal(pre.data.rows[0].cost, 1800);
  assert.ok(pre.data.summary.columns.includes('cost'));
  assert.equal(calls.at(-1), 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=csv&gid=12345');
  const r = await send(admin, { sheet_url: link });
  assert.equal(r.data.summary.added, 3);
  const items = (await admin.get('/api/items')).data;
  assert.equal(items.find((i) => i.name === 'Ronin Tee').cost, 600);
  assert.equal(items.filter((i) => i.name === 'Ronin Hoodie' && i.cost === 1800).length, 2);
  const p = (await admin.get('/api/store/profit')).data;
  assert.equal(p.stock.at_cost, 5 * 1800 + 3 * 1800 + 10 * 600);
});

test('Staff import drops the cost column and never sees it', async () => {
  const csv = 'Name,Size,Quantity,Price NPR,Cost NPR\nStaff Cap,Free size,4,900,400\n';
  const pre = await send(staff, { dry: '1', text: csv });
  assert.equal(pre.status, 200);
  assert.equal('cost' in pre.data.rows[0], false);
  await send(staff, { text: csv });
  const it = (await admin.get('/api/items')).data.find((i) => i.name === 'Staff Cap');
  assert.equal(it.cost, null);
});

test('Google Sheets link: bad link and private sheet give clear errors; other sites are never fetched', async () => {
  const n = calls.length;
  const bad = await send(admin, { dry: '1', sheet_url: 'https://evil.example/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /not a Google Sheets link/);
  assert.equal(calls.length, n);
  const priv = await send(admin, { dry: '1', sheet_url: 'https://docs.google.com/spreadsheets/d/PRIVATEPRIVATEPRIVATE1/edit' });
  assert.equal(priv.status, 400);
  assert.match(priv.data.error, /Anyone with the link/);
  assert.match(calls.at(-1), /format=xlsx$/);
});
