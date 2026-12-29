import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem, orderBody, PNG } from './helpers.js';

const text = { 'Content-Type': 'text/plain' };

test('backup restores into another installation: stock, photos, orders, logins', async () => {
  const a = await startApp(), b = await startApp();
  try {
    const staff = await a.login('staff'), admin = await a.login('admin');
    const fd = new FormData();
    for (const [k, v] of Object.entries({ name: 'Backup "tee", é नेपाल', size: 'M', quantity: '7', prices: '{"NPR":500}' })) fd.append(k, v);
    fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'x.png');
    const item = (await staff.raw('POST', '/api/items', fd)).data;
    await a.anon().post('/api/shop/orders', orderBody([{ item_id: item.id, quantity: 2 }]));
    assert.equal((await staff.get('/api/backup')).status, 403, 'staff cannot take the logins');

    const file = (await admin.get('/api/backup')).data;
    const lines = file.trim().split('\n');
    const photos = lines.filter((l) => l.startsWith('{"p":')).map((l) => JSON.parse(l));
    const data = lines.filter((l) => !l.startsWith('{"p":')).join('\n');
    assert.equal(photos.length, 1);

    const other = await b.login('admin');
    await seedItem(await b.login('staff'), { name: 'Old stock' });
    // Damaged or cut-off files change nothing.
    for (const bad of ['', 'hello', data.split('\n').slice(0, -1).join('\n'), data.replace(/\n\{"t":"items".*/, '')]) {
      assert.equal((await fetchRestore(b, bad)).status, 400);
    }
    assert.equal((await other.get('/api/items')).data[0].name, 'Old stock');

    const cookie = await cookieFor(b);
    const put = await fetch(`${b.base}/api/backup/photos/${photos[0].p}`, { method: 'PUT', headers: { cookie, 'Content-Type': 'application/octet-stream' }, body: Buffer.from(photos[0].d, 'base64') });
    assert.equal(put.status, 204);
    assert.equal((await fetch(`${b.base}/api/backup/photos/..%2Fx.png`, { method: 'PUT', headers: { cookie }, body: PNG })).status, 400);
    const ok = await fetchRestore(b, data);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal((await other.get('/api/items')).status, 401, 'everyone signs in again');
    const again = await b.login('admin');
    const items = (await again.get('/api/items')).data;
    assert.deepEqual(items.map((i) => [i.name, i.quantity, i.prices.NPR]), [['Backup "tee", é नेपाल', 5, 500]]);
    assert.equal((await again.raw('GET', items[0].photo_url)).status, 200);
    assert.equal((await again.get('/api/orders')).data.length ?? 1, 1);
    // New stock keeps working after a restore.
    assert.ok((await seedItem(again, { name: 'After' })).id > item.id);
  } finally { await a.stop(); await b.stop(); }
});

async function cookieFor(t) {
  const r = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(t.accounts.admin) });
  return r.headers.get('set-cookie').split(';')[0];
}
async function fetchRestore(t, body) {
  const r = await fetch(t.base + '/api/backup/restore', { method: 'POST', headers: { ...text, cookie: await cookieFor(t) }, body });
  return { status: r.status, data: await r.json() };
}

test('search finds text anywhere and repeated stock changes apply once', async () => {
  const t = await startApp();
  try {
    const staff = await t.login('staff');
    const it = await seedItem(staff, { name: 'Alpha 100% Hoodie', color: 'Navy', quantity: 3 });
    for (const q of ['100%', 'navy', 'ALPHA']) assert.equal((await staff.get('/api/items?q=' + encodeURIComponent(q))).data.length, 1, q);
    assert.equal((await staff.get('/api/items?q=_')).data.length, 0);
    const body = { delta: 2, client_ref: 'same-ref-12345' };
    await staff.post(`/api/items/${it.id}/adjust`, body);
    const r = await staff.post(`/api/items/${it.id}/adjust`, body);
    assert.deepEqual([r.status, r.data.quantity], [200, 5]);
  } finally { await t.stop(); }
});

test('backup covers every table (a new table must be added to the backup list)', async () => {
  const { openDb } = await import('../src/db.js');
  const { TABLES } = await import('../src/backup.js');
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const db = openDb(dir);
  const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  db.close?.();
  const skip = ['sessions', 'schema_version', 'photo_chunks', 'rate_limits'];
  const missing = all.filter((t) => !TABLES.includes(t) && !skip.includes(t));
  assert.deepEqual(missing, [], `not in backup: ${missing.join(', ')}`);
});
