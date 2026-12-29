// Receive a delivery: pick items, how many came in, cost each (admins), supplier.
import { $, el, api, toast, showError, newRef, signOut, autocomplete } from '/common.js';
import { scanCode } from '/camera.js';

let items = [], suppliers = [], ref = newRef();
const lines = []; // { item, qty, cost }
const isAdmin = () => document.body.dataset.role === 'admin';
const label = (i) => [i.name, [i.size, i.color].filter(Boolean).join(' / ')].filter(Boolean).join(' · ');
const rs = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
$('#signOut')?.addEventListener('click', signOut);
autocomplete($('#rvSupplier'), () => suppliers.map((s) => s.name));

async function load() {
  try {
    [items, suppliers] = await Promise.all([api('/api/items'), api('/api/store/suppliers')]);
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const l of lines) { const fresh = items.find((i) => i.id === l.item.id); if (fresh) l.item = fresh; }
    if (!restored) restoreDraft();
    render();
    loadPast(); renderSuppliers();
  } catch (e) { toast(e.message); }
}
function add(item) {
  const l = lines.find((x) => x.item.id === item.id);
  if (l) l.qty++; else lines.push({ item, qty: 1, cost: item.cost ?? '' });
  render();
  $('#rvSearch').value = ''; $('#rvResults').hidden = true;
}
const DRAFT = 'delivery-draft';
let restored = false;
function saveDraft() {
  if (!restored) return;
  try {
    localStorage.setItem(DRAFT, JSON.stringify({ ref, supplier: $('#rvSupplier').value, phone: $('#rvPhone').value, invoice: $('#rvInvoice').value, note: $('#rvNote').value,
      lines: lines.map((l) => ({ id: l.item.id, qty: l.qty, cost: l.cost })) }));
  } catch { /* storage full */ }
}
function restoreDraft() {
  restored = true;
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT) || 'null');
    if (!d) return;
    ref = d.ref || ref;
    $('#rvSupplier').value = d.supplier || ''; $('#rvPhone').value = d.phone || ''; $('#rvInvoice').value = d.invoice || ''; $('#rvNote').value = d.note || '';
    for (const x of d.lines || []) { const it = items.find((i) => i.id === x.id); if (it) lines.push({ item: it, qty: x.qty, cost: x.cost }); }
    if (lines.length) toast('Your unfinished delivery is back');
  } catch { /* ignore */ }
}
['#rvSupplier', '#rvPhone', '#rvInvoice', '#rvNote'].forEach((s) => $(s).addEventListener('input', () => saveDraft()));
function render() {
  saveDraft();
  $('#rvLines').replaceChildren(...lines.map((l, idx) => {
    const q = el('input', { type: 'number', min: 1, step: 1, value: l.qty, inputMode: 'numeric', ariaLabel: `Received ${label(l.item)}`, className: 'rv-n' });
    const c = el('input', { type: 'number', min: 0, step: 0.01, value: l.cost, inputMode: 'decimal', ariaLabel: `Cost each ${label(l.item)}`, className: 'rv-n', placeholder: 'Rs' });
    const x = el('button', { type: 'button', className: 'btn ghost', textContent: 'Remove' });
    q.addEventListener('input', () => { l.qty = Number(q.value) || 0; total(); saveDraft(); });
    c.addEventListener('input', () => { l.cost = c.value; total(); saveDraft(); });
    x.addEventListener('click', () => { lines.splice(idx, 1); render(); });
    return el('tr', {}, el('td', { textContent: label(l.item) }), el('td', { textContent: l.item.quantity }), el('td', {}, q),
      el('td', { className: 'admin-only-cell' }, c), el('td', {}, x));
  }));
  $('#rvEmpty').hidden = lines.length > 0;
  total();
}
function total() {
  const units = lines.reduce((n, l) => n + (l.qty || 0), 0);
  const cost = lines.reduce((n, l) => n + (l.cost === '' ? 0 : Number(l.cost) * (l.qty || 0)), 0);
  $('#rvTotal').textContent = lines.length ? `${lines.length} item${lines.length === 1 ? '' : 's'}, ${units} units${isAdmin() && cost ? `, cost ${rs(cost)}` : ''}` : '';
}
function results() {
  const q = $('#rvSearch').value.trim().toLowerCase();
  const box = $('#rvResults');
  if (!q) { box.hidden = true; return; }
  const list = items.filter((i) => [i.name, i.sku, i.barcode, i.size, i.color, i.category].some((v) => String(v ?? '').toLowerCase().includes(q))).slice(0, 12);
  box.replaceChildren(...(list.length ? list.map((i) => {
    const b = el('button', { type: 'button', textContent: `${label(i)}  (${i.quantity} in stock)` });
    b.addEventListener('click', () => add(i));
    return el('li', {}, b);
  }) : [el('li', { className: 'muted', textContent: 'Nothing matches' })]));
  box.hidden = false;
}
const byCode = (code) => {
  const q = code.trim().toLowerCase();
  return items.find((i) => (i.barcode && i.barcode.toLowerCase() === q) || (i.sku && i.sku.toLowerCase() === q));
};
$('#rvSearch').addEventListener('input', results);
$('#rvSearch').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const hit = byCode($('#rvSearch').value);
  if (hit) return add(hit);
  const first = $('#rvResults button');
  if (first) first.click();
});
$('#rvScan').addEventListener('click', async function again() {
  const code = await scanCode();
  if (!code) return;
  const hit = byCode(code);
  if (hit) { add(hit); toast(`${label(hit)} added`); } else toast(`No item with barcode ${code}`);
  setTimeout(again, 700);
});

$('#rvSave').addEventListener('click', async () => {
  showError($('#rvError'), '');
  if (!lines.length) return showError($('#rvError'), 'Add at least one item.');
  if (lines.some((l) => !Number.isInteger(l.qty) || l.qty < 1)) return showError($('#rvError'), 'Every line needs a quantity of 1 or more.');
  const btn = $('#rvSave'); btn.disabled = true;
  try {
    const d = await api('/api/store/deliveries', {
      method: 'POST',
      body: {
        supplier: $('#rvSupplier').value, supplier_phone: $('#rvPhone').value, invoice: $('#rvInvoice').value, note: $('#rvNote').value, client_ref: ref,
        items: lines.map((l) => ({ item_id: l.item.id, quantity: l.qty, ...(isAdmin() ? { unit_cost: l.cost } : {}) })),
      },
    });
    toast(`Delivery ${d.number} saved, stock updated`);
    lines.length = 0; ref = newRef();
    for (const s of ['#rvInvoice', '#rvNote', '#rvPhone']) $(s).value = '';
    render(); load();
  } catch (e) { showError($('#rvError'), e.message); } finally { btn.disabled = false; }
});

async function loadPast() {
  const past = await api('/api/store/deliveries');
  $('#rvPast').replaceChildren(...(past.length ? past.map((d) => el('li', { className: 'sale-row static' },
    el('span', { textContent: `${d.number} · ${new Date(d.created_at).toLocaleDateString()}` }),
    el('span', { className: 'muted', textContent: `${d.supplier || 'No supplier'}${d.invoice ? ` · bill ${d.invoice}` : ''} · ${d.items.map((l) => `${l.quantity} x ${l.name}${l.variant ? ` (${l.variant})` : ''}`).join(', ')}` }),
    el('strong', { textContent: d.total_cost != null ? rs(d.total_cost) : `${d.items.reduce((n, l) => n + l.quantity, 0)} units` })))
    : [el('li', { className: 'muted', textContent: 'No deliveries yet.' })]));
}
function renderSuppliers() {
  $('#rvSuppliers').replaceChildren(...(suppliers.length ? suppliers.map((s) => el('li', {},
    el('strong', { textContent: s.name }), `${s.phone ? ` · ${s.phone}` : ''} · ${s.deliveries} deliver${s.deliveries === 1 ? 'y' : 'ies'}${s.last_delivery ? `, last ${new Date(s.last_delivery).toLocaleDateString()}` : ''}`))
    : [el('li', { className: 'muted', textContent: 'Suppliers appear here after their first delivery.' })]));
}
window.addEventListener('live-change', load);
load();
