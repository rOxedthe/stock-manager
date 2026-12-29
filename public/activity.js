import { $, el, api, toast, signOut } from '/common.js';

$('#signOut')?.addEventListener('click', signOut);
let last = null;
const day = (iso) => new Date(iso).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function query(before) {
  const q = new URLSearchParams();
  if ($('#acType').value) q.set('type', $('#acType').value);
  if ($('#acUser').value) q.set('user', $('#acUser').value);
  if ($('#acDay').value) q.set('day', $('#acDay').value);
  if ($('#acImportant').checked) q.set('important', '1');
  if (before) q.set('before', before);
  return `/api/activity?${q}`;
}
async function load(more = false) {
  let rows;
  try { rows = await api(query(more ? last : null)); } catch (e) { return toast(e.message); }
  const list = $('#acList');
  if (!more) list.replaceChildren();
  let prevDay = list.dataset.day || '';
  if (!more) prevDay = '';
  for (const a of rows) {
    const d = day(a.at);
    if (d !== prevDay) { list.append(el('li', { className: 'ac-day', textContent: d })); prevDay = d; }
    list.append(el('li', { className: 'ac-row' + (a.important ? ' important' : '') },
      el('span', { className: 'ac-time', textContent: time(a.at) }),
      el('span', {}, el('strong', { textContent: a.who }), ' ', a.text)));
  }
  list.dataset.day = prevDay;
  if (!more && !rows.length) list.replaceChildren(el('li', { className: 'muted', textContent: 'Nothing here.' }));
  last = rows.at(-1)?.id ?? last;
  $('#acMore').hidden = rows.length < 100;
}
['#acType', '#acUser', '#acDay', '#acImportant'].forEach((s) => $(s).addEventListener('change', () => load()));
$('#acMore').addEventListener('click', () => load(true));
window.addEventListener('live-change', () => load());
api('/api/activity/people').then((ps) => $('#acUser').append(...ps.map((p) => el('option', { value: p.id, textContent: p.name })))).catch(() => {});
load();
