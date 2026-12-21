// Backup section of the Team page (admins) and the daily copy on the shop's backup PC.
import { $, api, toast, showError } from '/common.js';

const FLAG = 'backup-pc', LAST = 'backup-last', DAY = 24 * 3600_000;
const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } };

/** Downloads the file and checks it arrived whole before calling it a backup. */
export async function downloadBackup() {
  const res = await fetch('/api/backup');
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || 'Backup failed');
  const blob = await res.blob();
  const tail = (await blob.slice(-300).text()).trim().split('\n').at(-1);
  let end; try { end = JSON.parse(tail); } catch { /* cut off */ }
  if (end?.end !== true) throw new Error('The backup did not download completely. Try again.');
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'ronin-stock-backup.jsonl';
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  save(LAST, String(Date.now()));
  return name;
}

/** On the backup PC: one automatic copy a day, whichever page is open. */
let running = false;
async function daily() {
  if (running || read(FLAG) !== '1' || Date.now() - Number(read(LAST) || 0) < DAY) return;
  running = true;
  try {
    const { user } = await api('/api/auth/me');
    if (user?.role === 'admin') { await downloadBackup(); toast('Daily backup saved to Downloads'); status(); }
    else toast('Backup PC: sign in as an admin to save today’s backup');
  } catch { /* tried again in 15 minutes */ } finally { running = false; }
}

function status() {
  const node = $('#backupStatus');
  if (!node) return;
  const last = Number(read(LAST) || 0);
  node.textContent = last ? `Last backup on this device: ${new Date(last).toLocaleString()}` : 'No backup saved on this device yet.';
}

async function restore(file) {
  const say = (t) => { $('#backupStatus').textContent = t; };
  const lines = (await file.text()).split('\n').filter((l) => l.trim());
  let head, end;
  try { head = JSON.parse(lines[0]); end = JSON.parse(lines.at(-1)); } catch { /* handled below */ }
  if (head?.format !== 'ronin-stock-backup' || end?.end !== true) throw new Error('This is not a complete Ronin stock backup file.');
  if (!confirm(`Replace EVERYTHING in the system with the backup from ${new Date(head.created_at).toLocaleString()}?\n\nA copy of the current data is downloaded first. Everyone will have to sign in again.`)) return;
  say('Saving a copy of the current data…');
  await downloadBackup();
  const isPhoto = (l) => l.startsWith('{"p":');
  const photos = lines.filter(isPhoto);
  if (photos.length !== end.photos) throw new Error('This backup file is incomplete: photos are missing.');
  const have = new Set(await api('/api/backup/photos'));
  let n = 0;
  for (const l of photos) {
    const { p, d } = JSON.parse(l);
    say(`Restoring photos ${++n} of ${photos.length}…`);
    if (have.has(p)) continue;
    const bytes = Uint8Array.from(atob(d), (c) => c.charCodeAt(0));
    await api(`/api/backup/photos/${encodeURIComponent(p)}`, { method: 'PUT', body: new Blob([bytes]), headers: { 'Content-Type': 'application/octet-stream' } });
  }
  say('Restoring stock and orders…');
  const r = await api('/api/backup/restore', { method: 'POST', body: lines.filter((l) => !isPhoto(l)).join('\n'), headers: { 'Content-Type': 'text/plain' } });
  alert(`Restored ${r.items} stock items and ${r.orders} orders. Please sign in again.`);
  location.href = '/login.html';
}

if ($('#backupSection')) {
  api('/api/auth/me').then(({ user }) => { $('#backupSection').hidden = user?.role !== 'admin'; }).catch(() => {});
  status();
  const run = async (fn) => {
    showError($('#backupError'), '');
    $('#backupBtn').disabled = true;
    try { await fn(); } catch (e) { status(); showError($('#backupError'), e.message); } finally { $('#backupBtn').disabled = false; }
  };
  $('#backupBtn').addEventListener('click', () => run(async () => { toast(`Saved ${await downloadBackup()}`); status(); }));
  $('#restoreFile').addEventListener('change', (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (f) run(() => restore(f));
  });
  $('#backupPc').checked = read(FLAG) === '1';
  $('#backupPc').addEventListener('change', (e) => { save(FLAG, e.target.checked ? '1' : null); if (e.target.checked) daily(); });
}
daily();
setInterval(daily, 15 * 60_000);
