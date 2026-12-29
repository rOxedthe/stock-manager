// Print barcode labels (name, size/colour, price, barcode) on sticker rolls or A4 sheets.
import { $, el, api, toast, signOut } from '/common.js';
import { barcodeSvg } from '/barcode.js';

let items = [];
const picked = new Map(); // id -> number of labels
$('#signOut')?.addEventListener('click', signOut);
const variant = (i) => [i.size, i.color].filter(Boolean).join(' / ');
const rs = (n) => 'Rs ' + Number(n).toLocaleString('en-IN');
const defQty = (i) => ($('#lbQtyMode').value === 'stock' ? Math.max(1, i.quantity) : 1);

async function load() {
  items = (await api('/api/items')).sort((a, b) => a.name.localeCompare(b.name) || variant(a).localeCompare(variant(b)));
  const want = new URLSearchParams(location.search).get('ids');
  if (want) for (const id of want.split(',').map(Number)) { const i = items.find((x) => x.id === id); if (i) picked.set(id, defQty(i)); }
  render();
}
function shown() {
  const q = $('#lbSearch').value.trim().toLowerCase();
  return items.filter((i) => !q || [i.name, i.category, i.subclass, i.size, i.color, i.barcode, i.sku].some((v) => String(v ?? '').toLowerCase().includes(q)));
}
function render() {
  $('#lbList').replaceChildren(...shown().map((i) => {
    const box = el('input', { type: 'checkbox', checked: picked.has(i.id), ariaLabel: `Print ${i.name}` });
    const n = el('input', { type: 'number', min: 1, max: 500, step: 1, value: picked.get(i.id) ?? defQty(i), className: 'lb-n', ariaLabel: 'Number of labels', disabled: !picked.has(i.id) });
    box.addEventListener('change', () => { if (box.checked) picked.set(i.id, Number(n.value) || 1); else picked.delete(i.id); n.disabled = !box.checked; info(); });
    n.addEventListener('input', () => { if (picked.has(i.id)) picked.set(i.id, Math.max(1, Math.min(500, Number(n.value) || 1))); info(); });
    return el('li', { className: 'lb-row' }, box,
      el('span', { className: 'lb-name' }, el('strong', { textContent: i.name }),
        el('small', { className: 'muted', textContent: [variant(i), i.prices?.NPR != null ? rs(i.prices.NPR) : 'no price', i.barcode ? `barcode ${i.barcode}` : 'no barcode yet', `${i.quantity} in stock`].filter(Boolean).join(' · ') })),
      n);
  }));
  info();
}
function info() {
  const total = [...picked.values()].reduce((a, b) => a + b, 0);
  $('#lbInfo').textContent = picked.size ? `${picked.size} item${picked.size === 1 ? '' : 's'} ticked, ${total} label${total === 1 ? '' : 's'}` : 'Nothing ticked yet.';
}
$('#lbSearch').addEventListener('input', render);
$('#lbQtyMode').addEventListener('change', () => { for (const id of picked.keys()) picked.set(id, defQty(items.find((i) => i.id === id))); render(); });
$('#lbAll').addEventListener('click', () => { for (const i of shown()) if (!picked.has(i.id)) picked.set(i.id, defQty(i)); render(); });
$('#lbNone').addEventListener('click', () => { picked.clear(); render(); });
$('#lbNoCode').addEventListener('click', () => { for (const i of items) if (!i.barcode) picked.set(i.id, defQty(i)); render(); });

$('#lbPrint').addEventListener('click', async () => {
  if (!picked.size) return toast('Tick at least one item');
  const total = [...picked.values()].reduce((a, b) => a + b, 0);
  if (total > 1000) return toast('That is more than 1000 labels; print in smaller batches');
  const missing = [...picked.keys()].filter((id) => !items.find((i) => i.id === id)?.barcode);
  if (missing.length) {
    try {
      await api('/api/items/assign-barcodes', { method: 'POST', body: { ids: missing } });
      items = await api('/api/items');
    } catch (e) { return toast(e.message); }
  }
  const out = $('#sheetOut');
  out.className = `label-out ${$('#lbSize').value}`;
  $('#pageSize').href = `/labels-${$('#lbSize').value}.css`;
  const labels = [];
  for (const [id, n] of picked) {
    const i = items.find((x) => x.id === id);
    if (!i?.barcode) continue;
    for (let k = 0; k < n; k++) {
      labels.push(el('div', { className: 'label' },
        el('div', { className: 'lb-top' }, el('strong', { textContent: i.name }), el('span', { textContent: i.prices?.NPR != null ? rs(i.prices.NPR) : '' })),
        el('div', { className: 'lb-var', textContent: variant(i) }),
        barcodeSvg(i.barcode)));
    }
  }
  out.replaceChildren(...labels);
  render();
  setTimeout(() => window.print(), 100);
});
window.addEventListener('live-change', () => { api('/api/items').then((x) => { items = x.sort((a, b) => a.name.localeCompare(b.name) || variant(a).localeCompare(variant(b))); render(); }).catch(() => {}); });
load().catch((e) => toast(e.message));
