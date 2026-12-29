import { $, el, api, toast, showError, signOut, when } from '/common.js';

const call = (url, opts) => api(url, { redirectOn401: true, ...opts });
let me = null;

$('#signOut').addEventListener('click', signOut);

async function load() {
  me = (await call('/api/auth/me')).user;
  if (!me) { location.href = '/login.html?next=/team.html'; return; }
  const admin = me.role === 'admin';
  $('#addSection').hidden = !admin;
  $('#notAdmin').hidden = admin;
  if (!admin) { $('#people').replaceChildren(el('li', { className: 'muted', textContent: `Signed in as ${me.username || me.email}` })); return; }
  const users = await call('/api/users');
  $('#people').replaceChildren(...users.filter((u) => u.role !== 'customer').map(row));
}

function row(u) {
  const self = u.id === me.id;
  const act = async (body, msg) => {
    try { await call(`/api/users/${u.id}`, { method: 'PATCH', body }); toast(msg); load(); }
    catch (e) { toast(e.message); load(); }
  };
  const role = el('select', { ariaLabel: `Role for ${u.username || u.email}` },
    ['staff', 'admin'].map((r) => el('option', { value: r, textContent: r === 'admin' ? 'Admin' : 'Staff', selected: r === u.role })));
  role.addEventListener('change', () => act({ role: role.value }, 'Role changed'));

  const setPw = el('button', { type: 'button', className: 'btn', textContent: 'Set password' });
  setPw.addEventListener('click', () => {
    const pw = prompt(`New password for ${u.name || u.username} (8+ characters)`);
    if (pw) act({ password: pw }, 'Password changed. They are signed out everywhere.');
  });
  const rename = el('button', { type: 'button', className: 'btn', textContent: 'Change username' });
  rename.addEventListener('click', () => {
    const v = prompt('New username', u.username || '');
    if (v && v !== u.username) act({ username: v }, 'Username changed');
  });
  const toggle = el('button', { type: 'button', className: `btn ${u.active ? 'danger-ghost' : ''}`, textContent: u.active ? 'Disable' : 'Enable' });
  toggle.addEventListener('click', () => {
    if (u.active && !confirm(`Disable ${u.name || u.username}? They will be signed out and cannot sign in.`)) return;
    act({ active: !u.active }, u.active ? 'Disabled' : 'Enabled');
  });

  // Permission switches for staff (admins can always do everything).
  const LABELS = { sell: 'Sell and returns', adjust: 'Change stock', edit_items: 'Add / edit items', delete: 'Delete', orders: 'Orders', reports: 'Dashboard' };
  const perms = u.role === 'staff' ? el('div', { className: 'perm-box' }, el('strong', { textContent: 'Can:' }),
    ...Object.entries(LABELS).map(([k, label]) => {
      const box = el('input', { type: 'checkbox', checked: !!u.perms?.[k] });
      box.addEventListener('change', () => act({ perms: { ...u.perms, [k]: box.checked } }, `${u.name || u.username}: ${label} ${box.checked ? 'allowed' : 'not allowed'}`));
      return el('label', {}, box, label);
    })) : el('div', { className: 'perm-box muted', textContent: 'Admin: can do everything' });

  return el('li', { className: 'person' + (u.active ? '' : ' dim') },
    el('div', { className: 'avatar', textContent: (u.name || u.username || '?').slice(0, 1).toUpperCase() }),
    el('div', { className: 'grow' },
      el('strong', { textContent: u.name || u.username }),
      el('div', { className: 'muted', textContent: `@${u.username || u.email}${self ? ' (you)' : ''}${u.active ? '' : ' · disabled'} · added ${when(u.created_at)}` }),
      perms),
    el('div', { className: 'person-actions' }, role, setPw, rename, self ? null : toggle));
}

$('#addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#addError'), '');
  const btn = $('#addBtn');
  btn.disabled = true;
  try {
    const u = await call('/api/users', { method: 'POST', body: {
      name: $('#nName').value.trim(), username: $('#nUser').value.trim(), password: $('#nPass').value, role: $('#nRole').value,
    } });
    $('#addForm').reset();
    toast(`Added. ${u.name || u.username} can sign in as "${u.username}".`);
    load();
  } catch (err) { showError($('#addError'), err.message); }
  finally { btn.disabled = false; }
});

$('#pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#pwError'), '');
  try {
    await call('/api/auth/password', { method: 'POST', body: { current: $('#pwCur').value, next: $('#pwNew').value } });
    $('#pwForm').reset();
    toast('Your password was changed');
  } catch (err) { showError($('#pwError'), err.message); }
});

window.addEventListener('live-change', () => load().catch(() => {}));
load().catch((e) => toast(e.message));
