import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { startApp, seedItem, PNG } from './helpers.js';
import { openDb } from '../src/db.js';

let t, staff;
before(async () => { t = await startApp(); staff = await t.login('staff'); });
after(() => t.stop());

const form = (fields, photo) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (photo) fd.append('photo', new Blob([photo.data], { type: photo.type }), 'p' + (photo.ext ?? '.png'));
  return fd;
};
const uploadsDir = () => path.join(t.ctx.db.prepare('PRAGMA database_list').get().file, '..', 'uploads');

test('creates a manual item without photo or barcode, and it gets a product', async () => {
  const r = await staff.raw('POST', '/api/items', form({ name: ' Classic hoodie ', category: 'Hoodie', size: 'M', color: 'Black', quantity: '5' }));
  assert.equal(r.status, 201);
  assert.equal(r.data.name, 'Classic hoodie');
  assert.equal(r.data.quantity, 5);
  assert.equal(r.data.barcode, null);
  assert.ok(r.data.product_id);
});

test('two manual items with no barcode can coexist', async () => {
  for (const name of ['Tee A', 'Tee B']) assert.equal((await staff.raw('POST', '/api/items', form({ name, barcode: '' }))).status, 201);
});

test('photo upload is served back; non-images are refused and cleaned up', async () => {
  const ok = await staff.raw('POST', '/api/items', form({ name: 'Photo tee' }, { data: PNG, type: 'image/png' }));
  assert.equal(ok.status, 201);
  const img = await fetch(t.base + ok.data.photo_url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');

  const before = fs.readdirSync(uploadsDir()).length;
  const bad = await staff.raw('POST', '/api/items', form({ name: 'Bad' }, { data: Buffer.from('<script>'), type: 'text/html', ext: '.html' }));
  assert.equal(bad.status, 415);
  const invalid = await staff.raw('POST', '/api/items', form({ name: '  ' }, { data: PNG, type: 'image/png' }));
  assert.equal(invalid.status, 400);
  assert.equal(fs.readdirSync(uploadsDir()).length, before, 'failed uploads leave no files behind');
});

test('validates quantity', async () => {
  for (const q of ['-3', '1.5', 'abc']) assert.equal((await staff.raw('POST', '/api/items', form({ name: 'X', quantity: q }))).status, 400, q);
});

test('barcode lookup works and duplicate barcodes are rejected', async () => {
  const a = await staff.raw('POST', '/api/items', form({ name: 'Scanned', barcode: '5012345678900', quantity: '1' }));
  assert.equal(a.status, 201);
  assert.equal((await staff.get('/api/items/barcode/5012345678900')).data.id, a.data.id);
  assert.equal((await staff.get('/api/items/barcode/0000000000000')).status, 404);
  assert.equal((await staff.raw('POST', '/api/items', form({ name: 'Dup', barcode: '5012345678900' }))).status, 409);
});

test('stock adjustments are recorded and cannot go negative', async () => {
  const item = await seedItem(staff, { name: 'Adj', quantity: 2 });
  assert.equal((await staff.post(`/api/items/${item.id}/adjust`, { delta: 3, reason: 'Delivery' })).data.quantity, 5);
  assert.equal((await staff.post(`/api/items/${item.id}/adjust`, { delta: -6 })).status, 409);
  assert.equal((await staff.post(`/api/items/${item.id}/adjust`, { delta: 0 })).status, 400);
  const d = (await staff.get(`/api/items/${item.id}`)).data;
  assert.deepEqual(d.movements.map((m) => m.delta), [3, 2]);
});

test('prices are stored per currency in minor units and returned in major units', async () => {
  const item = await seedItem(staff, { name: 'Priced', prices: { NPR: 1499.5, USD: 12 } });
  assert.deepEqual(item.prices, { NPR: 1499.5, USD: 12 });
  const row = t.db.prepare("SELECT amount FROM item_prices WHERE item_id = ? AND currency = 'NPR'").get(item.id);
  assert.equal(row.amount, 149950);
  const upd = await staff.put(`/api/items/${item.id}/prices`, { prices: { NPR: 1600, USD: null } });
  assert.deepEqual(upd.data.prices, { NPR: 1600 });
  assert.equal((await staff.put(`/api/items/${item.id}/prices`, { prices: { EUR: 5 } })).status, 400);
  assert.equal((await staff.put(`/api/items/${item.id}/prices`, { prices: { NPR: -5 } })).status, 400);
});

test('PATCH edits fields, ignores quantity and replaces the photo file', async () => {
  const c = (await staff.raw('POST', '/api/items', form({ name: 'Edit me', quantity: '4' }, { data: PNG, type: 'image/png' }))).data;
  const old = path.join(uploadsDir(), path.basename(c.photo_url));
  assert.ok(fs.existsSync(old));
  const r = await staff.raw('PATCH', `/api/items/${c.id}`, form({ name: 'Edited', color: 'Red', quantity: '999' }, { data: PNG, type: 'image/png' }));
  assert.equal(r.status, 200);
  assert.equal(r.data.name, 'Edited');
  assert.equal(r.data.quantity, 4);
  assert.ok(!fs.existsSync(old), 'old photo removed');
});

test('search treats LIKE wildcards literally; category filter is case-insensitive', async () => {
  await staff.raw('POST', '/api/items', form({ name: '100% cotton cap', category: 'Cap' }));
  assert.ok((await staff.get('/api/items?q=' + encodeURIComponent('100%'))).data.some((i) => i.name === '100% cotton cap'));
  assert.ok((await staff.get('/api/items?q=%25')).data.every((i) => i.name.includes('%')));
  assert.ok((await staff.get('/api/items?category=cap')).data.every((i) => i.category === 'Cap'));
});

test('delete removes the item and its photo', async () => {
  const it = (await staff.raw('POST', '/api/items', form({ name: 'Gone' }, { data: PNG, type: 'image/png' }))).data;
  const file = path.join(uploadsDir(), path.basename(it.photo_url));
  assert.equal((await staff.del(`/api/items/${it.id}`)).status, 204);
  assert.equal((await staff.get(`/api/items/${it.id}`)).status, 404);
  assert.ok(!fs.existsSync(file));
});

test('products group variants; storefront shows only active, priced, in-currency variants and hides exact stock', async () => {
  const hoodie = await seedItem(staff, { name: 'Storefront hoodie', size: 'S', quantity: 50, prices: { NPR: 2000 } });
  await seedItem(staff, { name: 'Storefront hoodie', size: 'L', quantity: 0, prices: { NPR: 2100 }, extra: { product_id: String(hoodie.product_id) } });
  await seedItem(staff, { name: 'Storefront hoodie', size: 'XL', quantity: 5, prices: { USD: 20 }, extra: { product_id: String(hoodie.product_id) } });
  await seedItem(staff, { name: 'Hidden tee', prices: { NPR: 500 }, extra: { active: 'false' } });
  await seedItem(staff, { name: 'Unpriced tee', prices: {} });

  const npr = (await t.anon().get('/api/shop/products?currency=NPR')).data.products;
  const p = npr.find((x) => x.name === 'Storefront hoodie');
  assert.deepEqual(p.variants.map((v) => v.label), ['S / Black', 'L / Black']);
  assert.equal(p.variants[0].max_qty, 20, 'stock is capped, not exact');
  assert.equal(p.variants[1].in_stock, false);
  assert.equal(JSON.stringify(npr).includes('"quantity"'), false);
  assert.ok(!npr.some((x) => x.name === 'Hidden tee' || x.name === 'Unpriced tee'));
  const usd = (await t.anon().get('/api/shop/products?currency=USD')).data.products;
  assert.deepEqual(usd.find((x) => x.name === 'Storefront hoodie').variants.map((v) => v.size), ['XL']);

  await staff.patch(`/api/products/${hoodie.product_id}`, { active: false });
  assert.ok(!(await t.anon().get('/api/shop/products')).data.products.some((x) => x.name === 'Storefront hoodie'));
});

test('upgrading a database from the original single-table version keeps every item', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-migrate-'));
  const old = new DatabaseSync(path.join(dir, 'stock.db'));
  old.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', sku TEXT NOT NULL DEFAULT '',
    barcode TEXT, size TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '', quantity INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', photo TEXT,
    created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT NOT NULL DEFAULT 'x');
    CREATE TABLE stock_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    delta INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT 'x');
    INSERT INTO items (name, category, quantity, barcode) VALUES ('Old hoodie', 'Hoodie', 7, '123'), ('Old tee', 'T-shirt', 2, NULL);
    INSERT INTO stock_movements (item_id, delta, reason) VALUES (1, 7, 'Initial stock');`);
  old.close();
  const db = openDb(dir);
  const items = db.prepare('SELECT i.name, i.quantity, i.barcode, i.active, p.name pname FROM items i JOIN products p ON p.id = i.product_id ORDER BY i.id').all();
  assert.deepEqual(items.map((i) => [i.name, i.quantity, i.barcode, i.active, i.pname]), [['Old hoodie', 7, '123', 1, 'Old hoodie'], ['Old tee', 2, null, 1, 'Old tee']]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n, 1);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 10);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('serves the app shell and vendored scanner library', async () => {
  for (const p of ['/', '/app.js', '/manifest.webmanifest', '/vendor/zxing/index.min.js']) assert.equal((await fetch(t.base + p)).status, 200, p);
  const csp = (await fetch(t.base + '/')).headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
});

test('a retried create or stock change (same client_ref) is saved once', async () => {
  const a = await staff.raw('POST', '/api/items', form({ name: 'Retry tee', quantity: '4', client_ref: 'retry-item-0001' }));
  const b = await staff.raw('POST', '/api/items', form({ name: 'Retry tee', quantity: '4', client_ref: 'retry-item-0001' }));
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.data.id, a.data.id);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM items WHERE name = 'Retry tee'").get().n, 1);
  for (let i = 0; i < 3; i++) await staff.post(`/api/items/${a.data.id}/adjust`, { delta: 2, client_ref: 'retry-adjust-01' });
  assert.equal((await staff.get(`/api/items/${a.data.id}`)).data.quantity, 6);
  assert.equal((await staff.raw('POST', '/api/items', form({ name: 'Bad ref', client_ref: 'x y' }))).status, 400);
});

test('low-stock level is saved and validated', async () => {
  const r = await staff.raw('POST', '/api/items', form({ name: 'Levelled', reorder_level: '5' }));
  assert.equal(r.data.reorder_level, 5);
  assert.equal((await staff.raw('POST', '/api/items', form({ name: 'Bad level', reorder_level: '-1' }))).status, 400);
});

test('an item on an open order cannot be deleted', async () => {
  const item = await seedItem(staff, { name: 'On order' });
  const o = await t.anon().post('/api/shop/orders', { items: [{ item_id: item.id, quantity: 1 }], currency: 'NPR', contact: { name: 'A', phone: '9800000000' }, shipping: { address: 'x', city: 'y' }, payment_method: 'cod' });
  assert.equal(o.status, 201);
  assert.equal((await staff.del(`/api/items/${item.id}`)).status, 409);
});

test('sizes/colours share a product; item detail lists them; whole product can be deleted', async () => {
  const a = await staff.raw('POST', '/api/items', form({ name: 'Var hoodie', size: 'M', color: 'Black', quantity: '3' }));
  const b = await staff.raw('POST', '/api/items', form({ name: 'Var hoodie', size: 'L', color: 'Black', quantity: '1', product_id: String(a.data.product_id) }));
  assert.equal(b.data.product_id, a.data.product_id);
  const d = (await staff.get(`/api/items/${a.data.id}`)).data;
  assert.deepEqual(d.variants.map((v) => [v.size, v.quantity]).sort(), [['L', 1], ['M', 3]]);
  assert.equal((await staff.del(`/api/products/${a.data.product_id}`)).status, 204);
  assert.equal((await staff.get(`/api/items/${a.data.id}`)).status, 404);
  assert.equal((await staff.get(`/api/items/${b.data.id}`)).status, 404);
  assert.equal((await staff.del(`/api/products/${a.data.product_id}`)).status, 404);
});

test('a file pretending to be a photo is refused and deleted', async () => {
  const before = fs.readdirSync(uploadsDir()).length;
  const r = await staff.raw('POST', '/api/items', form({ name: 'Fake' }, { data: Buffer.from('<html>not an image</html>'), type: 'image/png' }));
  assert.equal(r.status, 415);
  assert.equal(fs.readdirSync(uploadsDir()).length, before);
});

test('API responses are never cached', async () => {
  const r = await staff.get('/api/items');
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('stock CSV export works and neutralises spreadsheet formulas', async () => {
  await seedItem(staff, { name: '=HYPERLINK("http://evil")', quantity: 2 });
  const r = await staff.get('/api/reports/export/items.csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.ok(r.data.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.equal((await t.anon().get('/api/reports/export/items.csv')).status, 401);
});

test('classes and subclasses: create, used by items, filter, rename everywhere, delete only when empty', async () => {
  let tree = (await staff.post('/api/classes', { name: 'Clothing' })).data;
  const clothing = tree.find((c) => c.name === 'Clothing');
  tree = (await staff.post('/api/classes', { name: 'Hoodies', parent_id: clothing.id })).data;
  assert.equal((await staff.post('/api/classes', { name: 'clothing' })).status, 409);
  const hoodies = tree.find((c) => c.id === clothing.id).children[0];
  assert.equal((await staff.post('/api/classes', { name: 'X', parent_id: hoodies.id })).status, 400);
  const it = await seedItem(staff, { name: 'Class hoodie', extra: { category: 'Clothing', subclass: 'Hoodies' } });
  await seedItem(staff, { name: 'Typed new', extra: { category: 'Caps', subclass: 'Snapback' } });
  tree = (await staff.get('/api/classes')).data;
  assert.equal(tree.find((c) => c.name === 'Caps').children[0].name, 'Snapback', 'typed classes are added to the list');
  assert.equal((await staff.get('/api/items?category=Clothing&subclass=Hoodies')).data.length, 1);
  assert.equal((await staff.del(`/api/classes/${hoodies.id}`)).status, 409);
  await staff.patch(`/api/classes/${hoodies.id}`, { name: 'Sweatshirts' });
  assert.equal((await staff.get(`/api/items/${it.id}`)).data.subclass, 'Sweatshirts');
  await staff.del(`/api/items/${it.id}`);
  assert.equal((await staff.get('/api/products')).data.some((p) => p.id === it.product_id), false, 'empty product removed');
  assert.equal((await staff.del(`/api/classes/${clothing.id}`)).status, 200);
});

test('extra photos: add up to 10, make main, remove; files cleaned when the item goes', async () => {
  const { PNG } = await import('./helpers.js');
  const s = await t.login('staff');
  const it = await seedItem(s, { name: 'Gallery tee', quantity: 1 });
  const up = async () => { const fd = new FormData(); fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png'); return s.raw('POST', `/api/items/${it.id}/photos`, fd); };
  assert.equal((await up()).status, 201); // becomes the main photo
  assert.equal((await up()).status, 201);
  assert.equal((await up()).status, 201);
  let d = (await s.get(`/api/items/${it.id}`)).data;
  assert.ok(d.photo_url); assert.equal(d.photos.length, 2);
  const oldMain = d.photo_url;
  assert.equal((await s.post(`/api/items/${it.id}/photos/${d.photos[0].id}/main`, {})).status, 200);
  d = (await s.get(`/api/items/${it.id}`)).data;
  assert.notEqual(d.photo_url, oldMain); assert.ok(d.photos.some((p) => p.url === oldMain));
  assert.equal((await s.del(`/api/items/${it.id}/photos/${d.photos[1].id}`)).status, 204);
  d = (await s.get(`/api/items/${it.id}`)).data;
  assert.equal(d.photos.length, 1);
  const extra = d.photos[0].url;
  assert.equal((await s.get(extra)).status, 200);
  assert.equal((await s.del(`/api/items/${it.id}`)).status, 204);
  assert.equal((await s.get(extra)).status, 404, 'extra photo file removed with the item');
});
