// Printable invoice for a shop sale (?sale=ID) or an online order (?order=ID). Print, or save as PDF.
import { $, el, api, fmtDate } from '/common.js';

const q = new URLSearchParams(location.search);
const rs = (n) => 'Rs ' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const row = (cells, cls = '') => el('tr', { className: cls }, ...cells.map((c, i) => el(i ? 'td' : 'td', { textContent: c })));

async function giftCard(id) {
  let g;
  try { g = await api(`/api/store/gift-cards/${encodeURIComponent(id)}`); } catch (e) { $('#invoice').replaceChildren(el('p', { className: 'error', textContent: e.message })); return; }
  document.title = `Gift card ${g.code}`;
  $('#invoice').classList.add('giftcard');
  $('#invoice').replaceChildren(
    el('h1', { textContent: 'Ronin' }), el('p', { className: 'gc-kind', textContent: 'Gift card' }),
    el('p', { className: 'gc-value', textContent: rs(g.initial) }),
    el('p', { className: 'gc-code', textContent: g.code }),
    el('p', { className: 'muted', textContent: `Show this code at the shop to pay. It can be spent in parts. Issued ${fmtDate(g.created_at)}.` }),
    g.balance !== g.initial ? el('p', { textContent: `Left on the card now: ${rs(g.balance)}` }) : '');
  if (q.get('print') === '1') setTimeout(() => window.print(), 300);
}

async function load() {
  if (q.get('gift')) return giftCard(q.get('gift'));
  let d;
  try {
    if (q.get('sale')) {
      const s = await api(`/api/store/sales/${encodeURIComponent(q.get('sale'))}`);
      d = { kind: 'Invoice', number: s.number, at: s.created_at, to: s.customer || 'Walk-in customer', staff: s.staff, payment: { cash: 'Cash', qr: 'QR', card: 'Card' }[s.payment],
        lines: s.items.map((l) => [`${l.name}${l.variant ? ` (${l.variant})` : ''}`, l.quantity, rs(l.unit_price), rs(l.line_total)]),
        totals: [['Subtotal', rs(s.subtotal)], ...(s.discount ? [[`Discount${s.discount_reason ? ` (${s.discount_reason})` : ''}`, '- ' + rs(s.discount)]] : []),
          ...(s.returns ?? []).map((r) => [`Returned ${r.number}`, '- ' + rs(r.refund)]), ['Total', rs(s.total - (s.returns ?? []).reduce((n, r) => n + r.refund, 0))]],
        void: s.status === 'void' };
    } else if (q.get('order')) {
      const o = await api(`/api/orders/${encodeURIComponent(q.get('order'))}`);
      const m = (v) => `${o.currency} ${(v / 100).toLocaleString('en-IN')}`;
      d = { kind: 'Invoice', number: o.number, at: o.created_at,
        to: [o.contact_name, o.contact_phone, o.contact_email, [o.ship_address, o.ship_city, o.ship_district].filter(Boolean).join(', ')].filter(Boolean).join('\n'),
        payment: o.payment_status === 'paid' ? 'Paid' : o.payment_status === 'cod' ? 'Cash on delivery' : 'Not paid yet',
        lines: o.items.map((l) => [`${l.name}${l.variant ? ` (${l.variant})` : ''}`, l.quantity, m(l.unit_price), m(l.line_total)]),
        totals: [['Subtotal', m(o.subtotal)], ...(o.discount ? [[`Discount${o.discount_code ? ` (${o.discount_code})` : ''}`, '- ' + m(o.discount)]] : []),
          ['Delivery', o.shipping_fee ? m(o.shipping_fee) : 'Free'], ['Total', m(o.total)]],
        void: o.status === 'cancelled' };
    } else throw new Error('Open an invoice from a sale or an order.');
  } catch (e) { $('#invoice').replaceChildren(el('p', { className: 'error', textContent: e.message })); return; }
  document.title = `${d.kind} ${d.number}`;
  $('#invoice').replaceChildren(
    el('header', { className: 'inv-head' },
      el('div', {}, el('h1', { textContent: 'Ronin' }), el('p', { className: 'muted', textContent: 'Merchandise' })),
      el('div', { className: 'inv-meta' }, el('h2', { textContent: d.void ? `${d.kind} (CANCELLED)` : d.kind }),
        el('p', {}, el('strong', { textContent: d.number })), el('p', { textContent: fmtDate(d.at, { day: 'numeric', month: 'long', year: 'numeric' }) }))),
    el('section', { className: 'inv-to' }, el('h3', { textContent: 'Bill to' }), el('p', { className: 'pre', textContent: d.to })),
    el('table', { className: 'inv-table' },
      el('thead', {}, row(['Item', 'Qty', 'Price', 'Amount'])),
      el('tbody', {}, ...d.lines.map((l) => row(l.map(String)))),
      el('tfoot', {}, ...d.totals.map(([a, b], i, all) => el('tr', { className: i === all.length - 1 ? 'grand' : '' }, el('td', { colSpan: 3, textContent: a }), el('td', { textContent: b }))))),
    el('p', { className: 'inv-foot' }, `Payment: ${d.payment}`, d.staff ? ` · Served by ${d.staff}` : ''),
    el('p', { className: 'inv-thanks', textContent: 'Thank you for shopping with Ronin.' }));
  if (q.get('print') === '1') setTimeout(() => window.print(), 300);
}
$('#invPrint').addEventListener('click', () => window.print());
load();
