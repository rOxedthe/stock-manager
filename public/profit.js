// Profit section of the Dashboard (admins only; the server refuses everyone else).
import { $, el, api } from '/common.js';

const rs = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const kpi = (label, value, sub, cls = '') => el('div', { className: `kpi ${cls}` }, el('small', { textContent: label }), el('strong', { textContent: value }), el('span', { textContent: sub }));
const pct = (profit, revenue) => (revenue > 0 ? `${Math.round((profit / revenue) * 100)}%` : '-');

async function load() {
  const days = Number(document.querySelector('.range button[data-days][aria-pressed="true"]')?.dataset.days) || 30;
  let p;
  try { p = await api(`/api/store/profit?days=${days}`); } catch { return; } // staff: section stays hidden
  const t = p.total;
  $('#profitKpis').replaceChildren(
    kpi('Sales', rs(t.revenue), `${t.units} units sold in ${days} days`),
    kpi('Profit on goods', rs(t.profit), `margin ${pct(t.profit, t.revenue)}`, t.profit < 0 ? 'bad' : ''),
    kpi('Expenses', rs(p.expenses.total), p.expenses.by_category.slice(0, 2).map((c) => `${c.category} ${rs(c.total)}`).join(', ') || 'none added'),
    kpi('Profit after expenses', rs(p.net_profit), 'what is really left', p.net_profit < 0 ? 'bad' : ''),
    kpi('Stock value at cost', rs(p.stock.at_cost), 'what the shelves cost you'),
    kpi('Stock value at price', rs(p.stock.at_price), 'if everything sold at full price'),
  );
  const notes = [];
  if (t.missing_cost_units) notes.push(`${t.missing_cost_units} sold units had no cost price, so their profit is not counted.`);
  if (p.stock.items_missing_cost) notes.push(`${p.stock.items_missing_cost} items in stock have no cost price yet (edit the item to add it).`);
  if (p.discounts) notes.push(`Discounts given in the shop: ${rs(p.discounts)}.`);
  $('#profitNote').textContent = notes.join(' ');
  $('#profitRows').replaceChildren(...(p.by_class.length ? p.by_class.map((c) => el('tr', {},
    el('td', { textContent: c.class }), el('td', { textContent: c.units }), el('td', { textContent: rs(c.revenue) }),
    el('td', { textContent: rs(c.cost) }), el('td', { textContent: rs(c.profit) }), el('td', { textContent: pct(c.profit, c.revenue) })))
    : [el('tr', {}, el('td', { colSpan: 6, className: 'muted', textContent: 'No sales in this period yet.' }))]));
}
document.querySelectorAll('.range button[data-days]').forEach((b) => b.addEventListener('click', () => setTimeout(load, 0)));
window.addEventListener('live-change', load);
load();
