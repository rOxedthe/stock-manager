import { $, $$, el, api, money, showError, newRef } from '/common.js';

// One id per checkout: re-sending after a dropped connection returns the same order instead of a second one.
let checkoutRef = sessionStorage.getItem('checkout-ref') || newRef();
try { sessionStorage.setItem('checkout-ref', checkoutRef); } catch { /* private mode */ }
import { getCart, saveCart, followInstruction, orderUrl } from '/shop/lib.js';

let cfg = { methods: [], shipping_fees: {} };
let cart = getCart();

const fulfilment = () => $$('input[name="fulfilment"]').find((r) => r.checked)?.value ?? 'delivery';

function renderCart() {
  cart = getCart();
  if (!cart.lines.length) { $('#empty').hidden = false; $('#content').hidden = true; return; }
  $('#empty').hidden = true; $('#content').hidden = false;
  $('#lines').replaceChildren(...cart.lines.map((l) => {
    const minus = el('button', { type: 'button', className: 'btn', textContent: '−' });
    minus.setAttribute('aria-label', `One less ${l.name} ${l.label}`);
    const plus = el('button', { type: 'button', className: 'btn', textContent: '+' });
    plus.setAttribute('aria-label', `One more ${l.name} ${l.label}`);
    const remove = el('button', { type: 'button', className: 'btn ghost', textContent: 'Remove' });
    remove.setAttribute('aria-label', `Remove ${l.name} ${l.label}`);
    const change = (d) => {
      l.qty = Math.max(0, Math.min(l.max_qty, l.qty + d));
      if (l.qty === 0) cart.lines = cart.lines.filter((x) => x !== l);
      saveCart(cart); renderCart();
    };
    minus.onclick = () => change(-1); plus.onclick = () => change(1);
    remove.onclick = () => { cart.lines = cart.lines.filter((x) => x !== l); saveCart(cart); renderCart(); };
    return el('li', { className: 'cart-line' },
      el('div', {}, el('strong', { textContent: l.name }), el('div', { className: 'muted', textContent: `${l.label} · ${money(l.price, cart.currency)} each` })),
      el('div', { className: 'qty-box' }, minus, el('span', { textContent: String(l.qty), ariaLive: 'polite' }), plus, remove));
  }));
  const sub = cart.lines.reduce((n, l) => n + l.price * l.qty, 0);
  const ship = fulfilment() === 'delivery' ? Math.round((cfg.shipping_fees?.[cart.currency] ?? 0) * 100) : 0;
  // A code checked against an older cart is checked again when the cart changes.
  if (applied && applied.sub !== sub) { applied = null; if ($('#code').value.trim()) checkCode(true); }
  const disc = applied ? Math.round(applied.discount * 100) : 0;
  $('#totals').replaceChildren(
    el('dt', { textContent: 'Subtotal' }), el('dd', { textContent: money(sub, cart.currency) }),
    ...(disc ? [el('dt', { textContent: `Discount (${applied.code})` }), el('dd', { textContent: '- ' + money(disc, cart.currency) })] : []),
    el('dt', { textContent: 'Delivery' }), el('dd', { textContent: ship ? money(ship, cart.currency) : 'Free' }),
    el('dt', { textContent: 'Total' }), el('dd', {}, el('strong', { textContent: money(sub - disc + ship, cart.currency) })));
}

let applied = null; // { code, discount (major), sub (minor) }
async function checkCode(quiet = false) {
  const code = $('#code').value.trim();
  const sub = cart.lines.reduce((n, l) => n + l.price * l.qty, 0);
  if (!code) { applied = null; $('#codeMsg').textContent = ''; renderCart(); return; }
  try {
    const r = await api(`/api/shop/discount?code=${encodeURIComponent(code)}&currency=${cart.currency}&subtotal=${sub / 100}`);
    applied = { ...r, sub };
    $('#codeMsg').textContent = `${r.code}: ${r.label}`;
  } catch (e) { applied = null; $('#codeMsg').textContent = quiet ? '' : e.message; }
  renderCart();
}

function renderMethods() {
  const box = $('#methods');
  const methods = cfg.methods;
  $('#noMethods').hidden = methods.length > 0;
  $('#place').disabled = methods.length === 0;
  box.replaceChildren(...methods.map((m, i) => el('label', { className: 'opt', htmlFor: `m-${m.id}` },
    el('input', { type: 'radio', name: 'method', id: `m-${m.id}`, value: m.id, checked: i === 0 }), m.label)));
}

function toggleAddress() {
  const delivery = fulfilment() === 'delivery';
  $('#addr').hidden = !delivery;
  $('#address').required = delivery; $('#city').required = delivery;
  renderCart();
}
$$('input[name="fulfilment"]').forEach((r) => r.addEventListener('change', toggleAddress));

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#error'), '');
  const need = [['name', 'your name'], ['phone', 'your phone number']];
  if (fulfilment() === 'delivery') need.push(['address', 'your address'], ['city', 'your city']);
  for (const [id, label] of need) {
    if (!$('#' + id).value.trim()) { showError($('#error'), `Please enter ${label}.`); $('#' + id).focus(); return; }
  }
  const method = $$('input[name="method"]').find((r) => r.checked)?.value;
  if (!method) { showError($('#error'), 'Choose how you want to pay.'); return; }

  const btn = $('#place');
  btn.disabled = true; btn.textContent = 'Placing order…';
  try {
    const res = await api('/api/shop/orders', { method: 'POST', body: {
      client_ref: checkoutRef, currency: cart.currency, payment_method: method, fulfilment: fulfilment(),
      items: cart.lines.map((l) => ({ item_id: l.item_id, quantity: l.qty })),
      contact: { name: $('#name').value, phone: $('#phone').value, email: $('#email').value },
      shipping: { address: $('#address').value, city: $('#city').value, district: $('#district').value },
      note: $('#note').value,
      discount_code: applied?.code ?? '',
    } });
    saveCart({ currency: cart.currency, lines: [] });
    try { sessionStorage.removeItem('checkout-ref'); } catch { /* ignore */ }
    const url = orderUrl(res.order.number, res.token, res.payment_error ? `&pe=${encodeURIComponent(res.payment_error)}` : '');
    followInstruction(res.instruction, url);
  } catch (err) {
    showError($('#error'), err.message);
    btn.disabled = false; btn.textContent = 'Place order';
    $('#error').scrollIntoView({ block: 'center' });
  }
});

(async () => {
  try { cfg = await api(`/api/shop/config?currency=${getCart().currency}`); } catch { /* checkout will show no methods */ }
  renderCart();
  renderMethods();
  toggleAddress();
})();
$('#applyCode').addEventListener('click', () => checkCode());
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); checkCode(); } });
