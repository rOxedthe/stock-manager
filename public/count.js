// Stock count: enter what is really on the shelves, review the differences, apply in one go.
import { $, el, api, toast, showError, signOut } from '/common.js';
import { scanCode } from '/camera.js';

let count = null, items = [];
const counted = new Map(); // item_id -> number
$('#signOut')?.addEventListener('click', signOut);
const label = (i) => [i.name, [i.size, i.color].filter(Boolean).join(' / ')].filter(Boolean).join(' · ');

async function load() {
  try {
    [count, items] = await Promise.all([api('/api/store/counts/open'), api('/api/items')]);
  } catch (e) { return toast(e.message); }
  items.sort((a, b) => a.name.localeCompare(b.name) || String(a.size).localeCompare(String(b.size)));
  counted.clear();
  for (const l of count?.lines ?? []) counted.set(l.item_id, l.counted);
  $('#startBox').hidden = !!count; $('#countBox').hidden = !count;
  render();
}

const saving = new Map();
function save(item, value) {
  if (value === '' || value === null) counted.delete(item.id); else counted.set(item.id, Number(value));
  progress();
  clearTimeout(saving.get(item.id));
  saving.set(item.id, setTimeout(async () => {
    try { await api(`/api/store/counts/${count.id}/lines/${item.id}`, { method: 'PUT', body: { counted: value === '' ? null : Number(value) } }); saving.delete(item.id); }
    catch (e) { toast(`Not saved: ${e.message}. Check the connection and type it again.`); }
  }, 400));
}

function progress() {
  const diff = items.filter((i) => counted.has(i.id) && counted.get(i.id) !== i.quantity).length;
  $('#countProgress').textContent = `Counted ${counted.size} of ${items.length} items · ${diff} different from the system`;
}

function render() {
  if (!count) return;
  const q = $('#countSearch').value.trim().toLowerCase(), f = $('#countFilter').value;
  const list = items.filter((i) => (!q || [i.name, i.sku, i.barcode, i.size, i.color, i.category].some((v) => String(v ?? '').toLowerCase().includes(q)))
    && (f === 'all' || (f === 'todo' && !counted.has(i.id)) || (f === 'diff' && counted.has(i.id) && counted.get(i.id) !== i.quantity)));
  $('#countList').replaceChildren(...list.slice(0, 300).map((i) => {
    const input = el('input', { type: 'number', min: 0, step: 1, inputMode: 'numeric', value: counted.get(i.id) ?? '', placeholder: '-', ariaLabel: `Counted ${label(i)}`, className: 'count-input' });
    const state = el('span', { className: 'count-state' });
    const paint = () => {
      const c = counted.get(i.id);
      state.textContent = c === undefined ? 'not counted' : c === i.quantity ? 'matches' : `${c > i.quantity ? '+' : ''}${c - i.quantity}`;
      state.className = 'count-state ' + (c === undefined ? 'muted' : c === i.quantity ? 'ok' : 'off');
    };
    input.addEventListener('input', () => { save(i, input.value); paint(); });
    paint();
    return el('li', { className: 'count-row' },
      el('span', { className: 'count-name' }, el('strong', { textContent: i.name }), el('small', { className: 'muted', textContent: [[i.size, i.color].filter(Boolean).join(' / '), `system: ${i.quantity}`].filter(Boolean).join(' · ') })),
      state, input);
  }));
  progress();
}
$('#countSearch').addEventListener('input', render);
$('#countFilter').addEventListener('change', render);
// Scanner: Enter on a barcode adds 1 to that item's count.
$('#countSearch').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const q = $('#countSearch').value.trim().toLowerCase();
  const hit = items.find((i) => (i.barcode && i.barcode.toLowerCase() === q) || (i.sku && i.sku.toLowerCase() === q));
  if (!hit) return toast('No item with that code');
  save(hit, (counted.get(hit.id) ?? 0) + 1);
  toast(`${label(hit)}: ${counted.get(hit.id)}`);
  $('#countSearch').value = ''; render();
});

// Camera: each scan adds 1; the camera reopens for the next item until you close it.
$('#countScan').addEventListener('click', async function again() {
  const code = await scanCode();
  if (!code) return;
  const q = code.toLowerCase();
  const hit = items.find((i) => (i.barcode && i.barcode.toLowerCase() === q) || (i.sku && i.sku.toLowerCase() === q));
  if (!hit) toast(`No item with barcode ${code}`);
  else { save(hit, (counted.get(hit.id) ?? 0) + 1); toast(`${label(hit)}: ${counted.get(hit.id)}`); render(); }
  setTimeout(again, 700);
});
$('#startCount').addEventListener('click', async () => { try { await api('/api/store/counts', { method: 'POST', body: {} }); load(); } catch (e) { toast(e.message); } });
$('#cancelCount').addEventListener('click', async () => {
  if (!confirm('Cancel this count? What you entered is thrown away; stock does not change.')) return;
  try { await api(`/api/store/counts/${count.id}`, { method: 'DELETE' }); load(); } catch (e) { toast(e.message); }
});

function review() {
  const zero = $('#zeroUncounted').checked;
  const rows = items.map((i) => ({ i, c: counted.has(i.id) ? counted.get(i.id) : zero ? 0 : null }))
    .filter((r) => r.c !== null && r.c !== r.i.quantity);
  $('#reviewSummary').textContent = rows.length
    ? `${rows.length} item${rows.length === 1 ? '' : 's'} will change. ${items.length - counted.size} not counted${zero ? ' (set to 0)' : ' (left as they are)'}.`
    : 'Everything you counted matches the system. Applying just closes the count.';
  $('#reviewRows').replaceChildren(...rows.map(({ i, c }) => el('tr', { className: c < i.quantity ? 'st-error' : '' },
    el('td', { textContent: label(i) }), el('td', { textContent: i.quantity }), el('td', { textContent: c }),
    el('td', { textContent: `${c > i.quantity ? '+' : ''}${c - i.quantity}` }))));
}
$('#reviewCount').addEventListener('click', async () => {
  // Make sure the last typed numbers are saved, and compare with the latest stock.
  await new Promise((r) => setTimeout(r, 500));
  try { items = await api('/api/items'); } catch { /* use what we have */ }
  review(); showError($('#reviewError'), '');
  $('#reviewSheet').hidden = false;
});
$('#zeroUncounted').addEventListener('change', review);
$('#reviewSheet [data-close]').addEventListener('click', () => { $('#reviewSheet').hidden = true; render(); });
$('#applyCount').addEventListener('click', async () => {
  try {
    const r = await api(`/api/store/counts/${count.id}/apply`, { method: 'POST', body: { reason: $('#countReason').value, uncounted: $('#zeroUncounted').checked ? 'zero' : 'keep' } });
    $('#reviewSheet').hidden = true;
    toast(`Done: ${r.changed} item${r.changed === 1 ? '' : 's'} updated`);
    load();
  } catch (e) { showError($('#reviewError'), e.message); }
});
// Live: another phone counting or selling at the same time. Never redraw while someone is typing a number.
window.addEventListener('live-change', async () => {
  if (document.activeElement?.classList.contains('count-input') || saving.size && [...saving.values()].some(Boolean)) return;
  if (!$('#reviewSheet').hidden) return;
  await load();
});
load();
