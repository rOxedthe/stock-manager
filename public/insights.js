// Dashboard: reorder list, best/slow sellers, dead stock, sales by staff, monthly report.
import { $, el, api, toast } from '/common.js';

const rs = (n) => 'Rs ' + Math.round(n ?? 0).toLocaleString('en-IN');
const days = () => Number(document.querySelector('.range button[data-days][aria-pressed="true"]')?.dataset.days) || 30;
let dead = 60, reorder = [];
const empty = (cols, text) => el('tr', {}, el('td', { colSpan: cols, className: 'muted', textContent: text }));
const cell = (v, cls = '') => el('td', { textContent: v, className: cls });

async function loadReorder() {
  try { reorder = await api('/api/store/reorder'); } catch { return; }
  $('#reorderInfo').textContent = reorder.length ? `${reorder.length} item${reorder.length === 1 ? '' : 's'} low or out` : 'nothing to reorder';
  $('#reorderRows').replaceChildren(...(reorder.length ? reorder.map((x) => el('tr', { className: x.quantity <= 0 ? 'st-error' : '' },
    cell(x.name), cell(x.quantity), cell(x.reorder_level || '-'), cell(x.suggest), cell(x.supplier || '-')))
    : [empty(5, 'Everything is above its low stock level. Set a low stock level on items to get warned.')]));
  const text = ['Ronin reorder list', '', ...reorder.map((x) => `${x.suggest} x ${x.name} (have ${x.quantity})${x.supplier ? ` - ${x.supplier}` : ''}`)].join('\n');
  $('#reorderWhats').href = 'https://wa.me/?text=' + encodeURIComponent(text);
  $('#reorderCopy').onclick = () => navigator.clipboard.writeText(text).then(() => toast('Copied'), () => toast('Could not copy'));
  for (const b of ['#reorderWhats', '#reorderCopy', '#reorderReceive']) $(b).hidden = !reorder.length;
}
$('#reorderReceive').addEventListener('click', () => {
  // Opens Deliveries with these items already filled in (as an unfinished delivery).
  localStorage.setItem('delivery-draft', JSON.stringify({ supplier: reorder.find((x) => x.supplier)?.supplier ?? '', lines: reorder.map((x) => ({ id: x.id, qty: x.suggest, cost: '' })) }));
  location.href = '/receive.html';
});

async function loadInsights() {
  let d;
  try { d = await api(`/api/store/insights?days=${days()}&dead=${dead}`); } catch { return; }
  $('#insBest').replaceChildren(...(d.best.length ? d.best.map((x) => el('tr', {}, cell(x.name), cell(x.units), cell(rs(x.revenue)))) : [empty(3, 'No sales in this period.')]));
  $('#insWorst').replaceChildren(...(d.worst.length ? d.worst.map((x) => el('tr', {}, cell(x.name), cell(x.units), cell(x.quantity))) : [empty(3, 'Nothing in stock.')]));
  const worth = d.dead.reduce((n, x) => n + x.value_at_price, 0);
  $('#deadInfo').textContent = d.dead.length ? `${d.dead.length} items, worth ${rs(worth)} at selling price, have not sold in ${d.dead_days} days. Consider a discount.` : `No dead stock: everything on the shelf has sold in the last ${d.dead_days} days, or is newer than that.`;
  $('#insDead').closest('.table-wrap').hidden = !d.dead.length;
  $('#insDead').replaceChildren(...d.dead.slice(0, 50).map((x) => el('tr', {}, cell(x.name), cell(x.quantity), cell(x.last_sold ? new Date(x.last_sold).toLocaleDateString() : 'never'),
    cell(rs(x.value_at_price)), cell(x.value_at_cost == null ? '-' : rs(x.value_at_cost), 'admin-only-cell'))));
  $('#insStaff').replaceChildren(...(d.staff.length ? d.staff.map((x) => el('tr', {}, cell(x.who), cell(x.sales), cell(rs(x.total)), cell(rs(x.discounts)))) : [empty(4, 'No shop sales in this period.')]));
}
document.querySelectorAll('[data-dead]').forEach((b) => b.addEventListener('click', () => {
  dead = Number(b.dataset.dead);
  document.querySelectorAll('[data-dead]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  loadInsights();
}));
document.querySelectorAll('.range button[data-days]').forEach((b) => b.addEventListener('click', () => setTimeout(loadInsights, 0)));
$('#month').value = new Date().toISOString().slice(0, 7);
$('#monthForm').addEventListener('submit', (e) => { e.preventDefault(); location.href = `/api/store/export/month.csv?month=${$('#month').value}`; });
window.addEventListener('live-change', () => { loadReorder(); loadInsights(); });
loadReorder(); loadInsights();
