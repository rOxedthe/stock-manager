// Quick Sale: find or scan items, take payment, receipt, end-of-day cash close.
import { $, el, api, toast, showError, newRef, signOut, fmtDateTime } from '/common.js';
import { scanCode } from '/camera.js';

const rs = (n) => 'Rs ' + (Math.round(n * 100) / 100).toLocaleString('en-IN');
const label = (i) => [i.name, [i.size, i.color].filter(Boolean).join(' / ')].filter(Boolean).join(' · ');
const cart = []; // { item, qty, price }
let items = [], pay = 'cash', ref = newRef(), lastSale = null;
$('#signOut')?.addEventListener('click', signOut);

// The open sale is kept on this device, so a reload or a locked phone does not lose it.
const DRAFT = 'sell-draft';
let restored = false;
function saveDraft() {
  if (!restored) return;
  try { localStorage.setItem(DRAFT, JSON.stringify({ ref, cart: cart.map((l) => ({ id: l.item.id, qty: l.qty, price: l.price })) })); } catch { /* storage full or private mode */ }
}
async function loadItems() {
  try {
    items = await api('/api/items');
    for (const l of cart) { const fresh = items.find((i) => i.id === l.item.id); if (fresh) l.item = fresh; } // latest stock numbers
    if (!restored) {
      restored = true;
      try {
        const d = JSON.parse(localStorage.getItem(DRAFT) || 'null');
        if (d?.cart?.length) {
          ref = d.ref || ref; // same sale reference: if it was already sent, it is not saved twice
          for (const x of d.cart) { const it = items.find((i) => i.id === x.id); if (it) cart.push({ item: it, qty: x.qty, price: x.price }); }
          if (cart.length) toast('Your unfinished sale is back');
        }
      } catch { /* ignore a damaged draft */ }
      renderCart();
    }
    renderResults();
  } catch (e) { toast(e.message); }
}
function renderResults() {
  const q = $('#sellSearch').value.trim().toLowerCase();
  const list = items.filter((i) => !q || [i.name, i.sku, i.barcode, i.category, i.subclass, i.size, i.color].some((v) => String(v ?? '').toLowerCase().includes(q))).slice(0, 60);
  $('#sellResults').replaceChildren(...list.map((i) => {
    const price = i.prices?.NPR;
    const b = el('button', { type: 'button', className: 'sell-item', disabled: i.quantity < 1 },
      el('span', {}, el('strong', { textContent: i.name }), el('small', { className: 'muted', textContent: [i.size, i.color].filter(Boolean).join(' / ') || ' ' })),
      el('span', { className: 'sell-meta' }, el('strong', { textContent: price != null ? rs(price) : 'No price' }),
        el('small', { className: i.quantity < 1 ? 'out' : 'muted', textContent: i.quantity < 1 ? 'Sold out' : `${i.quantity} in stock` })));
    b.addEventListener('click', () => add(i));
    return el('li', {}, b);
  }));
  if (!list.length) $('#sellResults').replaceChildren(el('li', { className: 'muted', textContent: q ? 'Nothing matches.' : 'No items yet.' }));
}
function add(item) {
  const line = cart.find((l) => l.item.id === item.id);
  const have = line ? line.qty : 0;
  if (have + 1 > item.quantity) return toast(`Only ${item.quantity} in stock`);
  if (line) line.qty++; else cart.push({ item, qty: 1, price: item.prices?.NPR ?? '' });
  renderCart();
}
// Same order as the server: discount, then points (a discount), then store credit, then gift card; the rest is paid now.
let display = { loyalty: { on: false, per: 100, value: 1 } };
let cust = null; // saved customer found by phone
let gift = null; // gift card checked by code
function totals() {
  const sub = cart.reduce((n, l) => n + (Number(l.price) || 0) * l.qty, 0);
  const v = Number($('#discValue').value) || 0;
  const disc = Math.min(sub, $('#discType').value === 'percent' ? Math.round(sub * Math.min(v, 100)) / 100 : v);
  const pts = cust && display.loyalty.on ? Math.min(Math.max(0, Math.floor(Number($('#usePoints').value) || 0)), cust.points) : 0;
  const ptsWorth = Math.min(pts * display.loyalty.value, sub - disc);
  const total = sub - disc - ptsWorth;
  const credit = cust && $('#useCredit').checked ? Math.min(cust.credit, total) : 0;
  const giftUsed = gift ? Math.min(gift.balance, total - credit) : 0;
  return { sub, disc, pts, ptsWorth, total, credit, gift: giftUsed, toPay: Math.round((total - credit - giftUsed) * 100) / 100 };
}
let custTimer;
async function findCustomer() {
  const text = $('#customer').value;
  const digits = text.replace(/\D/g, '');
  if (digits.length < 7) { cust = null; renderCust(); return; }
  try { cust = await api(`/api/store/customers/find?phone=${encodeURIComponent(digits)}`); } catch { cust = null; }
  renderCust();
}
function renderCust() {
  $('#custCard').hidden = !cust;
  if (cust) {
    $('#custLine').textContent = `${cust.name || 'Saved customer'} · ${cust.phone}` + (display.loyalty.on ? ` · ${cust.points} points (worth ${rs(cust.points * display.loyalty.value)})` : '') + (cust.credit ? ` · ${rs(cust.credit)} store credit` : '');
    $('#pointsRow').hidden = !display.loyalty.on || !cust.points;
    $('#creditRow').hidden = !cust.credit;
    $('#creditLabel').textContent = `Pay with store credit (${rs(cust.credit)})`;
  } else { $('#usePoints').value = ''; $('#useCredit').checked = false; }
  renderTotals();
}
$('#customer').addEventListener('input', () => { clearTimeout(custTimer); custTimer = setTimeout(findCustomer, 350); });
$('#usePoints').addEventListener('input', renderTotals);
$('#useCredit').addEventListener('change', renderTotals);
$('#allPoints').addEventListener('click', () => { if (cust) { $('#usePoints').value = cust.points; renderTotals(); } });
$('#giftCheck').addEventListener('click', async () => {
  const code = $('#giftCode').value.trim();
  gift = null;
  if (!code) { $('#giftLine').textContent = ''; return renderTotals(); }
  try {
    const g = await api(`/api/store/gift-cards/${encodeURIComponent(code)}`);
    if (!g.active) $('#giftLine').textContent = `${g.code} is switched off.`;
    else if (!g.balance) $('#giftLine').textContent = `${g.code} has nothing left on it.`;
    else { gift = g; $('#giftLine').textContent = `${g.code}: ${rs(g.balance)} left`; }
  } catch (e) { $('#giftLine').textContent = e.message; }
  renderTotals();
});
$('#giftCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#giftCheck').click(); } });
api('/api/store/display').then((d) => { display = d; renderCust(); }).catch(() => {});
function renderCart() {
  saveDraft();
  $('#cart').replaceChildren(...cart.map((l, idx) => {
    const minus = el('button', { type: 'button', className: 'btn ghost qty-btn', textContent: '-', ariaLabel: 'One less' });
    const plus = el('button', { type: 'button', className: 'btn ghost qty-btn', textContent: '+', ariaLabel: 'One more' });
    const price = el('input', { type: 'number', min: 0, step: 0.01, inputMode: 'decimal', value: l.price, ariaLabel: `Price of ${label(l.item)}`, className: 'cart-price', placeholder: 'Price' });
    minus.addEventListener('click', () => { l.qty--; if (!l.qty) cart.splice(idx, 1); renderCart(); });
    plus.addEventListener('click', () => { if (l.qty + 1 > l.item.quantity) return toast(`Only ${l.item.quantity} in stock`); l.qty++; renderCart(); });
    price.addEventListener('input', () => { l.price = price.value; renderTotals(); });
    return el('li', { className: 'cart-line' },
      el('span', { className: 'cart-name', textContent: label(l.item) }),
      el('span', { className: 'cart-qty' }, minus, el('strong', { textContent: l.qty }), plus),
      price);
  }));
  $('#cartEmpty').hidden = cart.length > 0;
  renderTotals();
}
function renderTotals() {
  const t = totals();
  $('#tSub').textContent = rs(t.sub); $('#tDisc').textContent = t.disc ? '- ' + rs(t.disc) : rs(0); $('#tTotal').textContent = rs(t.total);
  $('#tPointsRow').hidden = !t.pts; $('#tPoints').textContent = `- ${rs(t.ptsWorth)} (${t.pts} points)`;
  $('#tCreditRow').hidden = !t.credit; $('#tCredit').textContent = '- ' + rs(t.credit);
  $('#tGiftRow').hidden = !t.gift; $('#tGift').textContent = '- ' + rs(t.gift);
  $('#tPayRow').hidden = !t.credit && !t.gift; $('#tPay').textContent = rs(t.toPay);
  const given = Number($('#cashGiven').value);
  $('#tChange').textContent = pay === 'cash' && $('#cashGiven').value !== '' ? (given >= t.toPay ? rs(given - t.toPay) : 'Not enough') : '-';
  $('#cashRow').hidden = pay !== 'cash' || (cart.length > 0 && t.toPay <= 0);
  $('#completeSale').textContent = cart.length ? `Complete sale · ${rs(t.toPay)}` : 'Complete sale';
  const n = cart.reduce((k, l) => k + l.qty, 0);
  $('#sellJump').hidden = !n;
  $('#sellJump').textContent = `${n} item${n === 1 ? '' : 's'} · ${rs(t.toPay)} · Go to payment`;
}
document.querySelectorAll('.pay button[data-pay]').forEach((b) => b.addEventListener('click', () => {
  pay = b.dataset.pay;
  document.querySelectorAll('.pay button[data-pay]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  renderTotals();
}));
['#discValue', '#discType', '#cashGiven'].forEach((s) => $(s).addEventListener('input', renderTotals));
$('#sellSearch').addEventListener('input', renderResults);
// Barcode scanners type the code and press Enter: add that item straight away.
$('#sellSearch').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const q = $('#sellSearch').value.trim().toLowerCase();
  const exact = items.find((i) => i.barcode && i.barcode.toLowerCase() === q) || items.find((i) => i.sku && i.sku.toLowerCase() === q);
  const list = items.filter((i) => [i.name, i.sku, i.barcode].some((v) => String(v ?? '').toLowerCase().includes(q)));
  const hit = exact || (list.length === 1 ? list[0] : null);
  if (hit) { add(hit); $('#sellSearch').value = ''; renderResults(); } else if (q) toast(list.length ? 'Several match: tap one' : 'No item with that code');
});
$('#sellScan').addEventListener('click', async () => {
  const code = await scanCode();
  if (!code) return;
  const q = code.toLowerCase();
  const hit = items.find((i) => i.barcode && i.barcode.toLowerCase() === q) || items.find((i) => i.sku && i.sku.toLowerCase() === q);
  if (hit) { add(hit); toast(`Added ${label(hit)}`); } else toast(`No item with barcode ${code}`);
});
$('#clearCart').addEventListener('click', () => { if (!cart.length || confirm('Remove all items from this sale?')) { cart.length = 0; renderCart(); } });

$('#completeSale').addEventListener('click', async () => {
  showError($('#sellError'), '');
  if (!cart.length) return showError($('#sellError'), 'Add at least one item.');
  if (cart.some((l) => l.price === '' || Number(l.price) < 0)) return showError($('#sellError'), 'Every item needs a price.');
  const t = totals();
  if (pay === 'cash' && $('#cashGiven').value !== '' && Number($('#cashGiven').value) < t.toPay) return showError($('#sellError'), 'The cash given is less than the total.');
  const btn = $('#completeSale'); btn.disabled = true;
  try {
    lastSale = await api('/api/store/sales', {
      method: 'POST',
      body: {
        items: cart.map((l) => ({ item_id: l.item.id, quantity: l.qty, unit_price: l.price })), payment: pay,
        cash_given: pay === 'cash' ? $('#cashGiven').value : undefined,
        discount: { type: $('#discType').value, value: $('#discValue').value || 0, reason: $('#discReason').value },
        customer: $('#customer').value, note: $('#saleNote').value, client_ref: ref,
        customer_id: cust?.id, use_points: t.pts || undefined, use_credit: t.credit || undefined,
        gift_code: gift && t.gift ? gift.code : undefined, gift_amount: gift && t.gift ? t.gift : undefined,
      },
    });
    showReceipt(lastSale);
    cart.length = 0; ref = newRef();
    for (const s of ['#discValue', '#discReason', '#cashGiven', '#customer', '#saleNote', '#usePoints', '#giftCode']) $(s).value = '';
    cust = null; gift = null; $('#giftLine').textContent = ''; $('#useCredit').checked = false; $('#giftBox').open = false; renderCust();
    renderCart(); loadItems(); loadDay();
  } catch (e) { showError($('#sellError'), e.message); } finally { btn.disabled = false; }
});

const PAY = { cash: 'Cash', qr: 'QR', card: 'Card' };
function receiptText(s) {
  const lines = s.items.map((l) => `${l.quantity} x ${l.name}${l.variant ? ` (${l.variant})` : ''}  ${rs(l.line_total)}`);
  return ['Ronin', `Receipt ${s.number}`, fmtDateTime(s.created_at), '', ...lines, '',
    s.discount ? `Discount: -${rs(s.discount)}` : null, `Total: ${rs(s.total)}`,
    s.credit_used ? `Store credit: -${rs(s.credit_used)}` : null, s.gift_used ? `Gift card: -${rs(s.gift_used)}` : null,
    s.to_pay > 0 ? `Paid by ${PAY[s.payment]}: ${rs(s.to_pay)}` : null,
    s.points_earned ? `Points earned: ${s.points_earned}` : null,
    s.change != null ? `Change: ${rs(s.change)}` : null, s.status === 'void' ? 'CANCELLED' : null, '', 'Thank you!'].filter((x) => x !== null).join('\n');
}
function showReceipt(s) {
  lastSale = s;
  const row = (a, b, cls = '') => el('div', { className: `rc-row ${cls}` }, el('span', { textContent: a }), el('span', { textContent: b }));
  $('#receipt').replaceChildren(
    el('h3', { textContent: 'Ronin' }),
    el('p', { className: 'muted', textContent: `Receipt ${s.number} · ${fmtDateTime(s.created_at)}${s.staff ? ` · ${s.staff}` : ''}` }),
    ...s.items.map((l) => row(`${l.quantity} x ${l.name}${l.variant ? ` (${l.variant})` : ''}`, rs(l.line_total))),
    row('Subtotal', rs(s.subtotal), 'rc-sep'),
    s.discount ? row(`Discount${s.discount_reason ? ` (${s.discount_reason})` : ''}`, '- ' + rs(s.discount)) : '',
    row('Total', rs(s.total), 'rc-total'),
    s.credit_used ? row('Store credit', '- ' + rs(s.credit_used)) : '',
    s.gift_used ? row(`Gift card${s.gift_code ? ` ${s.gift_code}` : ''}`, '- ' + rs(s.gift_used)) : '',
    s.to_pay > 0 ? row(`Paid by ${PAY[s.payment]}`, rs(s.to_pay)) : '',
    s.points_earned ? row('Points earned', String(s.points_earned)) : '',
    s.customer_info && display.loyalty.on ? row('Points now', String(s.customer_info.points)) : '',
    s.change != null ? row('Change', rs(s.change)) : '',
    s.status === 'void' ? el('p', { className: 'error', textContent: 'This sale was cancelled.' }) : '',
    ...(s.returns ?? []).map((x) => row(`Returned ${x.number}`, '- ' + rs(x.refund), 'rc-ret')),
    el('p', { className: 'muted center', textContent: 'Thank you!' }));
  $('#whatsReceipt').href = 'https://wa.me/?text=' + encodeURIComponent(receiptText(s));
  $('#invoiceBtn').href = `/invoice.html?sale=${s.id}`;
  $('#voidSale').hidden = document.body.dataset.role !== 'admin' || s.status === 'void' || (s.returns ?? []).length > 0;
  $('#returnBox').hidden = true;
  $('#returnBtn').hidden = s.status === 'void' || s.items.every((l) => l.returned >= l.quantity);
  $('#receiptSheet').hidden = false;
}
$('#receiptClose').addEventListener('click', () => { $('#receiptSheet').hidden = true; $('#sellSearch').focus(); });
$('#printReceipt').addEventListener('click', () => window.print());
$('#voidSale').addEventListener('click', async () => {
  if (!confirm(`Cancel sale ${lastSale.number}? The items go back into stock.`)) return;
  try { showReceipt(await api(`/api/store/sales/${lastSale.id}/void`, { method: 'POST', body: {} })); loadItems(); loadDay(); toast('Sale cancelled'); }
  catch (e) { toast(e.message); }
});

async function loadDay() {
  try {
    const [d, sales] = await Promise.all([api('/api/store/day'), api('/api/store/sales')]);
    $('#daySummary').textContent = `${d.sales} sale${d.sales === 1 ? '' : 's'} · ${rs(d.total)} (cash ${rs(d.cash)} · QR ${rs(d.qr)} · card ${rs(d.card)})`;
    renderSales(sales);
    if (!sales.length) $('#todaySales').replaceChildren(el('li', { className: 'muted', textContent: 'No sales yet today.' }));
    $('#daySummary').textContent += d.refunds ? ` · refunds ${rs(d.refunds)}` : '';
    $('#daySummary').textContent += d.gift_cards_sold ? ` · gift cards sold ${rs(d.gift_cards_sold)}` : '';
    $('#daySummary').textContent += d.paid_from_till ? ` · paid out of the till ${rs(d.paid_from_till)}` : '';
    renderCloses(d);
  } catch (e) { toast(e.message); }
}
function renderSales(sales) {
    $('#todaySales').replaceChildren(...sales.map((s) => {
      const b = el('button', { type: 'button', className: 'sale-row' + (s.status === 'void' ? ' void' : '') },
        el('span', { textContent: `${s.number} · ${fmtDateTime(s.created_at)}` }),
        el('span', { className: 'muted', textContent: s.items.map((l) => `${l.quantity} x ${l.name}`).join(', ') }),
        el('strong', { textContent: (s.status === 'void' ? 'Cancelled · ' : '') + `${rs(s.total)} ${PAY[s.payment]}` }));
      b.addEventListener('click', () => showReceipt(s));
      return el('li', {}, b);
    }));
}
function renderCloses(d) {
    $('#closes').replaceChildren(...d.closes.map((c) => el('li', { className: c.difference === 0 ? '' : 'off' },
      `${new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} by ${c.staff ?? ''}: expected ${rs(c.expected)}, counted ${rs(c.counted)}, `,
      el('strong', { textContent: c.difference === 0 ? 'exact' : c.difference > 0 ? `${rs(c.difference)} extra` : `${rs(-c.difference)} short` }),
      c.note ? ` · ${c.note}` : '')));
}
$('#closeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/store/day/close', { method: 'POST', body: { counted: $('#counted').value, float: $('#float').value || 0, note: $('#closeNote').value } });
    $('#counted').value = ''; $('#closeNote').value = '';
    toast('Day close saved'); loadDay();
  } catch (err) { toast(err.message); }
});

$('#sellJump').addEventListener('click', () => $('#h-cart').scrollIntoView({ behavior: 'smooth' }));
window.addEventListener('live-change', () => { loadItems(); loadDay(); });
loadItems(); loadDay(); renderCart();

// ---- Returns / exchanges (from a receipt) ----
let rpay = 'cash';
const rRef = { v: newRef() };
function openReturn(s) {
  $('#returnBox').hidden = false; $('#returnBtn').hidden = true;
  showError($('#returnError'), '');
  $('#returnLines').replaceChildren(...s.items.map((l) => {
    const left = l.quantity - (l.returned || 0);
    const n = el('input', { type: 'number', min: 0, max: left, step: 1, value: 0, className: 'r-qty', disabled: !left, ariaLabel: `Return how many ${l.name}` });
    const shelf = el('select', { className: 'r-shelf', ariaLabel: 'Condition' }, el('option', { value: '1', textContent: 'Back on the shelf' }), el('option', { value: '0', textContent: 'Damaged (not back in stock)' }));
    n.dataset.line = l.id;
    return el('li', { className: 'return-line' },
      el('span', {}, el('strong', { textContent: `${l.name}${l.variant ? ` (${l.variant})` : ''}` }),
        el('small', { className: 'muted', textContent: left ? `bought ${l.quantity}${l.returned ? `, ${l.returned} already returned` : ''}` : 'all returned already' })),
      n, shelf);
  }));
}
document.querySelectorAll('[data-rpay]').forEach((b) => b.addEventListener('click', () => {
  rpay = b.dataset.rpay;
  $('#returnCustRow').hidden = !(rpay === 'credit' && !lastSale?.customer_id);
  document.querySelectorAll('[data-rpay]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
}));
$('#returnBtn').addEventListener('click', () => openReturn(lastSale));
$('#returnSave').addEventListener('click', async () => {
  const items = [...$('#returnLines').querySelectorAll('li')].map((li) => {
    const n = li.querySelector('.r-qty');
    return { sale_item_id: Number(n.dataset.line), quantity: Number(n.value), restock: li.querySelector('.r-shelf').value === '1' };
  }).filter((x) => x.quantity > 0);
  if (!items.length) return showError($('#returnError'), 'Set how many of an item come back.');
  const btn = $('#returnSave'); btn.disabled = true;
  try {
    const r = await api('/api/store/returns', { method: 'POST', body: { sale_id: lastSale.id, items, method: rpay, customer: $('#returnCust').value, reason: $('#returnReason').value, client_ref: rRef.v } });
    rRef.v = newRef(); $('#returnReason').value = '';
    showReceipt(r.sale);
    toast(rpay === 'credit' ? `Return ${r.number} saved: ${rs(r.refund)} added as store credit` : `Return ${r.number} saved: give back ${rs(r.refund)} by ${PAY[rpay]}`);
    loadItems(); loadDay();
  } catch (e) { showError($('#returnError'), e.message); } finally { btn.disabled = false; }
});

$('#findSale').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const q = $('#findSale').value.trim();
  if (!q) return;
  try {
    const found = await api(`/api/store/sales?q=${encodeURIComponent(q)}`);
    if (!found.length) return toast('No receipt found');
    if (found.length === 1) return showReceipt(found[0]);
    renderSales(found);
    toast(`${found.length} receipts found`);
  } catch (err) { toast(err.message); }
});

// ---- Sell a gift card ----
let gpay = 'cash', gRef = newRef();
document.querySelectorAll('[data-gpay]').forEach((b) => b.addEventListener('click', () => {
  gpay = b.dataset.gpay;
  document.querySelectorAll('[data-gpay]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
}));
$('#sellGift').addEventListener('click', () => {
  $('#giftForm').hidden = false; $('#giftDone').hidden = true; $('#giftForm').reset(); $('#giftError').hidden = true;
  $('#giftSheet').hidden = false; $('#gAmount').focus();
});
$('#giftSheet [data-close]').addEventListener('click', () => { $('#giftSheet').hidden = true; });
$('#giftForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#giftError').hidden = true;
  try {
    const g = await api('/api/store/gift-cards', { method: 'POST', body: { amount: $('#gAmount').value, method: gpay, buyer: $('#gBuyer').value, note: $('#gNote').value, client_ref: gRef } });
    gRef = newRef();
    $('#gCodeOut').textContent = g.code;
    $('#gPrint').href = `/invoice.html?gift=${g.id}`;
    $('#gWhats').href = 'https://wa.me/?text=' + encodeURIComponent(`Ronin gift card\nCode: ${g.code}\nValue: ${rs(g.balance)}\nShow this code at the shop to pay.`);
    $('#giftForm').hidden = true; $('#giftDone').hidden = false;
    loadDay();
  } catch (err) { $('#giftError').textContent = err.message; $('#giftError').hidden = false; }
});
