import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

let app, server, base, dir;

// Smallest valid PNG (1x1 pixel).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-test-'));
  app = createApp({ dataDir: dir });
  await new Promise((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  app.locals.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const json = (method, url, body) =>
  fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function form(fields, photo) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (photo) fd.append('photo', new Blob([photo.data], { type: photo.type }), 'p' + (photo.ext ?? '.png'));
  return fd;
}

test('creates a manual item without photo or barcode', async () => {
  const res = await fetch(base + '/api/items', {
    method: 'POST', body: form({ name: ' Classic hoodie ', category: 'Hoodie', size: 'M', color: 'Black', quantity: '5' }),
  });
  assert.equal(res.status, 201);
  const item = await res.json();
  assert.equal(item.name, 'Classic hoodie');
  assert.equal(item.quantity, 5);
  assert.equal(item.barcode, null);
  assert.equal(item.photo_url, null);
});

test('two manual items with no barcode can coexist', async () => {
  for (const name of ['Tee A', 'Tee B']) {
    const res = await fetch(base + '/api/items', { method: 'POST', body: form({ name, barcode: '' }) });
    assert.equal(res.status, 201);
  }
});

test('creates an item with a photo and serves it back', async () => {
  const res = await fetch(base + '/api/items', {
    method: 'POST', body: form({ name: 'Photo tee', category: 'T-shirt', quantity: '2' }, { data: PNG, type: 'image/png' }),
  });
  assert.equal(res.status, 201);
  const item = await res.json();
  assert.match(item.photo_url, /^\/uploads\/[0-9a-f-]+\.png$/);
  const img = await fetch(base + item.photo_url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
});

test('rejects non-image uploads and cleans up', async () => {
  const before = fs.readdirSync(path.join(dir, 'uploads')).length;
  const res = await fetch(base + '/api/items', {
    method: 'POST', body: form({ name: 'Bad' }, { data: Buffer.from('<script>'), type: 'text/html', ext: '.html' }),
  });
  assert.equal(res.status, 415);
  assert.equal(fs.readdirSync(path.join(dir, 'uploads')).length, before);
});

test('validates name and quantity, and removes the photo on failure', async () => {
  const before = fs.readdirSync(path.join(dir, 'uploads')).length;
  let res = await fetch(base + '/api/items', { method: 'POST', body: form({ name: '  ' }, { data: PNG, type: 'image/png' }) });
  assert.equal(res.status, 400);
  assert.equal(fs.readdirSync(path.join(dir, 'uploads')).length, before);
  res = await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'X', quantity: '-3' }) });
  assert.equal(res.status, 400);
  res = await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'X', quantity: '1.5' }) });
  assert.equal(res.status, 400);
});

test('barcode lookup, and duplicate barcodes are rejected', async () => {
  let res = await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'Scanned', barcode: '5012345678900', quantity: '1' }) });
  assert.equal(res.status, 201);
  const { id } = await res.json();

  res = await fetch(base + '/api/items/barcode/5012345678900');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, id);

  res = await fetch(base + '/api/items/barcode/0000000000000');
  assert.equal(res.status, 404);

  res = await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'Dup', barcode: '5012345678900' }) });
  assert.equal(res.status, 409);
});

test('stock adjustments update quantity, record history and cannot go negative', async () => {
  const { id } = await (await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'Adj', quantity: '2' }) })).json();

  let res = await json('POST', `/api/items/${id}/adjust`, { delta: 3, reason: 'Delivery' });
  assert.equal((await res.json()).quantity, 5);

  res = await json('POST', `/api/items/${id}/adjust`, { delta: -6 });
  assert.equal(res.status, 409);

  res = await json('POST', `/api/items/${id}/adjust`, { delta: 0 });
  assert.equal(res.status, 400);
  res = await json('POST', `/api/items/${id}/adjust`, { delta: 'abc' });
  assert.equal(res.status, 400);

  const detail = await (await fetch(base + `/api/items/${id}`)).json();
  assert.equal(detail.quantity, 5);
  assert.deepEqual(detail.movements.map((m) => m.delta), [3, 2]); // newest first
  assert.equal(detail.movements[0].reason, 'Delivery');
});

test('PATCH edits fields, ignores quantity, and replaces the photo file', async () => {
  const created = await (await fetch(base + '/api/items', {
    method: 'POST', body: form({ name: 'Edit me', quantity: '4' }, { data: PNG, type: 'image/png' }),
  })).json();
  const oldFile = path.join(dir, 'uploads', path.basename(created.photo_url));
  assert.ok(fs.existsSync(oldFile));

  const res = await fetch(base + `/api/items/${created.id}`, {
    method: 'PATCH', body: form({ name: 'Edited', color: 'Red', quantity: '999' }, { data: PNG, type: 'image/png' }),
  });
  assert.equal(res.status, 200);
  const updated = await res.json();
  assert.equal(updated.name, 'Edited');
  assert.equal(updated.color, 'Red');
  assert.equal(updated.quantity, 4);
  assert.notEqual(updated.photo_url, created.photo_url);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(oldFile), 'old photo should be removed');
});

test('search, category filter, and LIKE wildcards are escaped', async () => {
  await fetch(base + '/api/items', { method: 'POST', body: form({ name: '100% cotton cap', category: 'Cap' }) });
  let list = await (await fetch(base + '/api/items?q=' + encodeURIComponent('100%'))).json();
  assert.ok(list.some((i) => i.name === '100% cotton cap'));
  list = await (await fetch(base + '/api/items?q=' + encodeURIComponent('%'))).json();
  assert.ok(list.every((i) => i.name.includes('%')));
  list = await (await fetch(base + '/api/items?category=cap')).json();
  assert.ok(list.length >= 1 && list.every((i) => i.category === 'Cap'));
  const cats = await (await fetch(base + '/api/categories')).json();
  assert.ok(cats.includes('Hoodie') && cats.includes('Cap'));
});

test('delete removes the item and its photo', async () => {
  const item = await (await fetch(base + '/api/items', { method: 'POST', body: form({ name: 'Gone' }, { data: PNG, type: 'image/png' }) })).json();
  const file = path.join(dir, 'uploads', path.basename(item.photo_url));
  let res = await fetch(base + `/api/items/${item.id}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  res = await fetch(base + `/api/items/${item.id}`);
  assert.equal(res.status, 404);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(file));
});

test('serves the app shell and vendored scanner library', async () => {
  for (const p of ['/', '/app.js', '/manifest.webmanifest', '/vendor/zxing/index.min.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
  }
  const res = await fetch(base + '/api/nope');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'Not found');
});
