import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, seedItem } from './helpers.js';

let t, admin;
before(async () => { t = await startApp(); admin = await t.login('admin'); });
after(() => t.stop());

test('staff permissions: defaults, admin can switch them, every saving route checked on the server', async () => {
  const u = (await admin.post('/api/users', { username: 'newstaff', password: 'newstaff-pass-1', name: 'New', role: 'staff' })).data;
  assert.deepEqual(u.perms, { sell: true, adjust: true, edit_items: true, delete: false, orders: true, reports: true });
  const s = t.anon();
  assert.equal((await s.post('/api/auth/login', { username: 'newstaff', password: 'newstaff-pass-1' })).status, 200);
  const it = await seedItem(s, { name: 'Perm tee', quantity: 5, prices: { NPR: 500 } });
  assert.equal((await s.del(`/api/items/${it.id}`)).status, 403, 'delete is off by default');
  // Admin turns off selling and stock changes, turns on delete.
  const p = await admin.patch(`/api/users/${u.id}`, { perms: { sell: false, adjust: false, delete: true } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.perms.sell, false);
  const again = t.anon(); await again.post('/api/auth/login', { username: 'newstaff', password: 'newstaff-pass-1' });
  assert.equal((await again.post('/api/store/sales', { items: [{ item_id: it.id, quantity: 1 }], payment: 'cash' })).status, 403);
  assert.equal((await again.post(`/api/items/${it.id}/adjust`, { delta: 1, reason: 'x' })).status, 403);
  assert.equal((await again.post('/api/store/deliveries', { items: [{ item_id: it.id, quantity: 1 }] })).status, 403);
  assert.equal((await again.get('/api/items')).status, 200, 'can still look');
  assert.equal((await again.get('/api/auth/me')).data.user.perms.delete, true);
  assert.equal((await again.del(`/api/items/${it.id}`)).status, 204);
  // Admin is never limited
  assert.equal((await admin.post('/api/store/counts', {})).status, 201);
});

test('activity: readable who did what, admins only, filters', async () => {
  const staff = await t.login('staff');
  const it = await seedItem(staff, { name: 'Activity tee', quantity: 2 });
  await staff.post(`/api/items/${it.id}/adjust`, { delta: 3, reason: 'Found in back' });
  const del = await staff.del(`/api/items/${it.id}`);
  assert.equal(del.status, 204, JSON.stringify(del.data));
  assert.equal((await staff.get('/api/activity')).status, 403);
  const all = (await admin.get('/api/activity')).data;
  const texts = all.map((a) => `${a.who} ${a.text}`);
  assert.ok(texts.some((x) => /staff added 3 of Activity tee .*Found in back/.test(x)), texts.join('\n'));
  assert.ok(texts.some((x) => /staff DELETED Activity tee/.test(x)), texts.slice(0, 6).join(' / '));
  const imp = (await admin.get('/api/activity?important=1')).data;
  assert.ok(imp.length && imp.every((a) => a.important));
  const stockOnly = (await admin.get('/api/activity?type=stock')).data;
  assert.ok(stockOnly.every((a) => /^(stock|count|delivery)\./.test(a.action)));
});

test('highlighter: colour + note saved for everyone, removable, in activity', async () => {
  const staff = await t.login('staff');
  const it = await seedItem(staff, { name: 'Highlight cap', quantity: 1 });
  const h = await staff.put(`/api/items/${it.id}/highlight`, { color: 'red', note: 'Check stitching' });
  assert.equal(h.status, 200, JSON.stringify(h.data));
  const seen = (await admin.get(`/api/items/${it.id}`)).data;
  assert.deepEqual([seen.highlight, seen.highlight_note, seen.highlight_by_name], ['red', 'Check stitching', 'staff']);
  assert.equal((await staff.del(`/api/items/${it.id}/highlight`)).data.highlight, null);
  const log = (await admin.get('/api/activity')).data.map((a) => a.text);
  assert.ok(log.some((x) => /highlighted Highlight cap \(red\): Check stitching/.test(x)));
  assert.ok(log.some((x) => /removed the highlight on Highlight cap/.test(x)));
});
