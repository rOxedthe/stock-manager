import { $, el, api, money, when, pretty, toast, signOut } from './common.js';

const call = (url, opts) => api(url, { redirectOn401: true, ...opts });
$('#signOut').addEventListener('click', signOut);

let current = null;
let opener = null;

// ---------- list ----------
const badge = (text, kind = '') => el('span', { className: `pill ${kind}`, textContent: pretty(text) });
const statusKind = (s) => ({ delivered: 'ok', confirmed: 'ok', cancelled: 'bad', returned: 'bad', pending: 'warn' }[s] ?? '');

async function loadList() {
  const p = new URLSearchParams();
  if ($('#q').value.trim()) p.set('q', $('#q').value.trim());
  if ($('#status').value) p.set('status', $('#status').value);
  if ($('#flagged').checked) p.set('flag', 'refund_needed');
  try {
    const rows = await call(`/api/orders?${p}`);
    $('#listStatus').textContent = rows.length ? `${rows.length} order${rows.length === 1 ? '' : 's'}` : 'No orders found.';
    $('#list').replaceChildren(...rows.map((o) => {
      const btn = el('button', { type: 'button', className: 'card' },
        el('div', { className: 'info' },
          el('div', { className: 'name' }, `${o.number} · ${o.contact_name}`),
          el('div', { className: 'muted' }, `${money(o.total, o.currency)} · ${when(o.created_at)}`)),
        el('div', { className: 'pills' },
          badge(o.status, statusKind(o.status)),
          badge(o.payment_status, o.payment_status === 'paid' ? 'ok' : o.payment_status === 'unpaid' ? 'warn' : ''),
          o.flag ? badge(o.flag, 'bad') : null));
      btn.addEventListener('click', () => openDetail(o.id, btn));
      return el('li', {}, btn);
    }));
  } catch (e) { $('#listStatus').textContent = e.message; }
}
let t;
$('#q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(loadList, 250); });
$('#status').addEventListener('change', loadList);
$('#flagged').addEventListener('change', loadList);

// ---------- detail ----------
async function openDetail(id, trigger) {
  opener = trigger ?? opener;
  try {
    current = await call(`/api/orders/${id}`);
  } catch (e) { return toast(e.message); }
  render();
  const sheet = $('#detail');
  if (sheet.hidden) {
    sheet.hidden = false;
    document.body.style.overflow = 'hidden';
    $('#closeDetail').focus();
  }
}

function closeDetail() {
  $('#detail').hidden = true;
  document.body.style.overflow = '';
  opener?.focus();
  loadList();
}
$('#closeDetail').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#detail').hidden) closeDetail(); });

async function act(fn, ok) {
  try {
    await fn();
    toast(ok);
    await openDetail(current.id);
  } catch (e) { toast(e.message); }
}

function section(title, ...kids) {
  return el('section', { className: 'block' }, el('h3', { textContent: title }), ...kids);
}
const dl = (pairs) => el('dl', { className: 'kv' }, pairs.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v })]));

function render() {
  const o = current;
  $('#detailTitle').textContent = o.number;
  const body = $('#detailBody');
  const canCancel = ['pending', 'confirmed', 'packed'].includes(o.status);
  const activeShip = o.shipments.find((s) => ['booked', 'picked_up', 'in_transit', 'out_for_delivery'].includes(s.status));
  const canShip = o.fulfilment === 'delivery' && ['confirmed', 'packed', 'shipped'].includes(o.status) && ['paid', 'cod'].includes(o.payment_status) && !activeShip;

  const parts = [];
  parts.push(el('div', { className: 'pills' }, badge(o.status, statusKind(o.status)), badge(o.payment_status, o.payment_status === 'paid' ? 'ok' : 'warn'), badge(o.fulfilment)));

  if (o.flag === 'refund_needed') {
    parts.push(el('div', { className: 'notice', role: 'alert' },
      'This order is cancelled but money was received. Refund it in the payment provider, then record it here. ',
      el('button', { type: 'button', className: 'btn', textContent: 'Mark refunded', onclick: () => act(() => call(`/api/orders/${o.id}/refunded`, { method: 'POST', body: { note: 'Refunded' } }), 'Marked refunded') })));
  }

  parts.push(section('Customer', dl([
    ['Name', o.contact_name], ['Phone', o.contact_phone], ['Email', o.contact_email],
    ['Address', [o.ship_address, o.ship_city, o.ship_district].filter(Boolean).join(', ')], ['Note', o.note],
  ])));

  parts.push(section('Items',
    el('ul', { className: 'plain-list' }, o.items.map((i) => el('li', {},
      el('span', { textContent: `${i.quantity} × ${i.name}${i.variant ? ` (${i.variant})` : ''}` }),
      el('span', { textContent: money(i.line_total, o.currency) })))),
    el('a', { className: 'btn', href: `/invoice.html?order=${o.id}`, textContent: 'Invoice (PDF)' }),
    dl([['Subtotal', money(o.subtotal, o.currency)], ...(o.discount ? [[`Discount${o.discount_code ? ` (${o.discount_code})` : ''}`, '- ' + money(o.discount, o.currency)]] : []), ['Delivery', money(o.shipping_fee, o.currency)], ['Total', money(o.total, o.currency)]])));

  const payRows = o.payments.map((p) => {
    const row = el('li', {}, el('span', { textContent: `${pretty(p.provider)} · ${pretty(p.status)}${p.provider_ref ? ` · ref ${p.provider_ref}` : ''}` }));
    if (p.provider === 'manual_qr' && ['pending', 'initiated'].includes(p.status)) {
      const input = el('input', { type: 'text', placeholder: 'Transaction ID (optional)', maxLength: 80 });
      input.setAttribute('aria-label', 'Transaction ID from the bank or Fonepay');
      row.append(input, el('button', { type: 'button', className: 'btn primary', textContent: 'Confirm payment received',
        onclick: () => act(() => call(`/api/payments/${p.id}/confirm`, { method: 'POST', body: { reference: input.value } }), 'Payment confirmed') }));
    }
    return row;
  });
  parts.push(section('Payments', payRows.length ? el('ul', { className: 'plain-list stack' }, payRows) : el('p', { className: 'muted', textContent: 'No payment attempts yet.' })));

  const shipBits = o.shipments.map((s) => {
    const li = el('li', { className: 'ship' },
      el('div', {}, el('strong', { textContent: `${s.courier}${s.tracking_number ? ` · ${s.tracking_number}` : ''}` }), ' ', badge(s.status, s.status === 'delivered' ? 'ok' : '')),
      s.cod_amount ? el('div', { className: 'muted', textContent: `Courier collects ${money(s.cod_amount, o.currency)}${s.cod_remitted_at ? ' · handed over' : ''}` }) : null,
      el('ol', { className: 'events' }, s.events.map((e) => el('li', { textContent: `${pretty(e.status)} · ${when(e.created_at)}${e.note ? ` · ${e.note}` : ''}` }))));
    if (['booked', 'picked_up', 'in_transit', 'out_for_delivery'].includes(s.status)) {
      const sel = el('select', {}, ...['picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed', 'returned', 'cancelled'].map((v) => el('option', { value: v, textContent: pretty(v) })));
      sel.setAttribute('aria-label', 'New shipment status');
      const restock = el('input', { type: 'checkbox', id: `rs${s.id}` });
      li.append(el('div', { className: 'row' }, sel,
        el('button', { type: 'button', className: 'btn', textContent: 'Update', onclick: () => act(() => call(`/api/shipments/${s.id}`, { method: 'PATCH', body: { status: sel.value, restock: restock.checked } }), 'Shipment updated') })),
        el('label', { className: 'check', htmlFor: `rs${s.id}` }, restock, ' If returned, put items back in stock'));
    }
    if (s.status === 'delivered' && s.cod_amount && !s.cod_remitted_at) {
      li.append(el('button', { type: 'button', className: 'btn', textContent: 'Courier handed over the cash', onclick: () => act(() => call(`/api/shipments/${s.id}/cod-remitted`, { method: 'POST' }), 'Recorded') }));
    }
    return li;
  });
  const shipSection = section('Delivery', shipBits.length ? el('ul', { className: 'plain-list stack' }, shipBits) : el('p', { className: 'muted', textContent: o.fulfilment === 'pickup' ? 'Pickup order.' : 'Not shipped yet.' }));
  if (canShip) {
    const courier = el('input', { id: 'courier', required: true, maxLength: 60, placeholder: 'e.g. Pathao, NCM' });
    const tracking = el('input', { id: 'tracking', maxLength: 80 });
    const cost = el('input', { id: 'cost', type: 'number', min: 0, step: '0.01', inputMode: 'decimal' });
    const form = el('form', { className: 'subform' },
      el('label', { className: 'field', htmlFor: 'courier' }, 'Courier', courier),
      el('label', { className: 'field', htmlFor: 'tracking' }, 'Tracking number', tracking),
      el('label', { className: 'field', htmlFor: 'cost' }, `Courier charge (${o.currency}, optional)`, cost),
      el('button', { type: 'submit', className: 'btn primary', textContent: o.payment_status === 'cod' ? 'Hand to courier (cash on delivery)' : 'Hand to courier' }));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!courier.value.trim()) return courier.focus();
      act(() => call(`/api/orders/${o.id}/shipments`, { method: 'POST', body: { courier: courier.value, tracking_number: tracking.value, cost: cost.value || undefined } }), 'Shipment created');
    });
    shipSection.append(form);
  }
  parts.push(shipSection);

  const actions = el('div', { className: 'row wrap' });
  if (o.status === 'confirmed') actions.append(el('button', { type: 'button', className: 'btn', textContent: 'Mark packed', onclick: () => act(() => call(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: 'packed' } }), 'Marked packed') }));
  if (o.fulfilment === 'pickup' && ['confirmed', 'packed'].includes(o.status) && ['paid', 'cod'].includes(o.payment_status)) {
    actions.append(el('button', { type: 'button', className: 'btn primary', textContent: 'Customer collected it', onclick: () => act(() => call(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: 'delivered' } }), 'Marked collected') }));
  }
  if (canCancel) {
    actions.append(el('button', { type: 'button', className: 'btn danger-outline', textContent: 'Cancel order',
      onclick: () => { if (confirm(`Cancel ${o.number}? Items go back in stock.`)) act(() => call(`/api/orders/${o.id}/cancel`, { method: 'POST', body: {} }), 'Order cancelled'); } }));
  }
  if (actions.children.length) parts.push(section('Actions', actions));
  body.replaceChildren(...parts);
}

window.addEventListener('live-change', () => loadList());
loadList();
if (/^#\d+$/.test(location.hash)) openDetail(Number(location.hash.slice(1)));
