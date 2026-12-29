import { $, el, api, money, when, pretty, showError, setupProblemReport } from '/common.js';
import { followInstruction, orderUrl } from '/shop/lib.js';

setupProblemReport($('#report'));
const params = new URLSearchParams(location.search);
const number = params.get('o');
const token = params.get('t');
let cfg = null;
let timer;

const STEPS = [['pending', 'Placed'], ['confirmed', 'Confirmed'], ['packed', 'Packed'], ['shipped', 'On the way'], ['delivered', 'Delivered']];

function timeline(o) {
  const idx = STEPS.findIndex(([s]) => s === o.status);
  $('#timeline').replaceChildren(...STEPS.map(([, label], i) => {
    const li = el('li', { textContent: label, className: i < idx ? 'done' : i === idx ? 'done current' : '' });
    if (i === idx) li.setAttribute('aria-current', 'step');
    return li;
  }));
  $('#timeline').hidden = ['cancelled', 'returned'].includes(o.status);
}

function describe(o) {
  if (o.status === 'cancelled') return 'This order was cancelled.' + (o.payment_status === 'paid' ? ' We have your payment and will refund it.' : '');
  if (o.status === 'returned') return 'This order was returned to us.';
  if (o.status === 'pending') return o.payment_status === 'unpaid' ? 'Waiting for payment. Your items are held for a short time.' : 'We are processing your order.';
  if (o.payment_status === 'cod') return 'Pay in cash when it arrives.';
  if (o.status === 'delivered') return o.fulfilment === 'pickup' ? 'Collected. Thank you!' : 'Delivered. Thank you!';
  return 'Payment received. Thank you!';
}

function render({ order: o, methods }) {
  document.title = `${o.number} - Shop`;
  $('#number').textContent = o.number;
  $('#summary').textContent = describe(o);
  timeline(o);

  const notices = [];
  const pe = params.get('pe');
  if (pe && o.payment_status === 'unpaid' && o.status === 'pending') notices.push(el('p', { className: 'error', role: 'alert', textContent: `${pe}` }));
  $('#notices').replaceChildren(...notices);

  $('#items').replaceChildren(...o.items.map((i) => el('li', {}, el('span', { textContent: `${i.quantity} × ${i.name}${i.variant ? ` (${i.variant})` : ''}` }), el('span', { textContent: money(i.line_total, o.currency) }))));
  $('#totals').replaceChildren(
    el('dt', { textContent: 'Subtotal' }), el('dd', { textContent: money(o.subtotal, o.currency) }),
    ...(o.discount ? [el('dt', { textContent: `Discount${o.discount_code ? ` (${o.discount_code})` : ''}` }), el('dd', { textContent: '- ' + money(o.discount, o.currency) })] : []),
    el('dt', { textContent: 'Delivery' }), el('dd', { textContent: o.shipping_fee ? money(o.shipping_fee, o.currency) : 'Free' }),
    el('dt', { textContent: 'Total' }), el('dd', {}, el('strong', { textContent: money(o.total, o.currency) })));

  const del = [];
  if (o.fulfilment === 'pickup') del.push(el('p', { textContent: 'You chose to pick this up from the shop.' }));
  else {
    del.push(el('p', { textContent: [o.ship_address, o.ship_city, o.ship_district].filter(Boolean).join(', ') }));
    if (!o.shipments.length) del.push(el('p', { className: 'muted', textContent: 'Not shipped yet.' }));
  }
  for (const s of o.shipments) {
    del.push(el('p', {}, el('strong', { textContent: `${s.courier}${s.tracking_number ? ` · tracking ${s.tracking_number}` : ''}` }), ` · ${pretty(s.status)}`));
    if (s.cod_amount && s.status !== 'delivered') del.push(el('p', { textContent: `Please have ${money(s.cod_amount, o.currency)} ready for the courier.` }));
    del.push(el('ol', { className: 'events' }, s.events.map((e) => el('li', { textContent: `${pretty(e.status)} · ${when(e.created_at)}` }))));
  }
  $('#delivery').replaceChildren(...del);

  // Payment options for unpaid online orders.
  const lastQr = [...o.payments].reverse().find((p) => p.status === 'pending');
  const waitingQr = lastQr?.provider === 'manual_qr' && cfg?.manual_qr && o.status === 'pending';
  $('#payBox').hidden = !(methods.length || waitingQr);
  if (waitingQr) {
    $('#qrBox').hidden = false;
    $('#qrBox').replaceChildren(
      el('p', { textContent: cfg.manual_qr.note }),
      el('img', { className: 'qr', src: cfg.manual_qr.image_url, alt: `${cfg.manual_qr.label} payment QR code` }),
      el('p', {}, el('strong', { textContent: `Pay exactly ${money(o.total, o.currency)}` }), ` and write ${o.number} in the remarks. We confirm it by hand, so it may take a little while.`));
  } else $('#qrBox').hidden = true;
  $('#methods').replaceChildren(...methods.map((m, i) => el('label', { className: 'opt', htmlFor: `pm-${m.id}` },
    el('input', { type: 'radio', name: 'pm', id: `pm-${m.id}`, value: m.id, checked: i === 0 }), m.label)));
  $('#payForm').hidden = methods.length === 0;

  const canCancel = o.status === 'pending' && o.payment_status === 'unpaid';
  $('#cancel').hidden = !canCancel;

  // While waiting for payment, check back so the page updates after the customer returns.
  clearTimeout(timer);
  if (o.status === 'pending' && o.payment_status === 'unpaid') timer = setTimeout(load, 15000);
}

async function load() {
  try {
    if (!cfg) cfg = await api(`/api/shop/config`).catch(() => null);
    const data = await api(`/api/shop/orders/${encodeURIComponent(number)}?token=${encodeURIComponent(token)}`);
    $('#status').hidden = true;
    $('#content').hidden = false;
    render(data);
  } catch (e) {
    $('#content').hidden = true;
    $('#status').hidden = false;
    $('#status').textContent = e.status === 404 ? 'We could not find that order. Check the link you were given.' : e.message;
  }
}

$('#payForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const method = document.querySelector('input[name="pm"]:checked')?.value;
  if (!method) return showError($('#payError'), 'Choose how you want to pay.');
  showError($('#payError'), '');
  $('#payBtn').disabled = true;
  try {
    const res = await api(`/api/shop/orders/${encodeURIComponent(number)}/pay`, { method: 'POST', body: { token, method } });
    followInstruction(res.instruction, orderUrl(number, token));
  } catch (err) {
    showError($('#payError'), err.message);
  } finally { $('#payBtn').disabled = false; }
});

$('#cancel').addEventListener('click', async () => {
  if (!confirm('Cancel this order?')) return;
  try {
    await api(`/api/shop/orders/${encodeURIComponent(number)}/cancel`, { method: 'POST', body: { token } });
    load();
  } catch (err) { $('#status').hidden = false; $('#status').textContent = err.message; }
});

if (!number || !token) {
  $('#status').textContent = 'This page needs the link from your order confirmation.';
} else load();
