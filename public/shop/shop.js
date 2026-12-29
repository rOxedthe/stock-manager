import { $, el, api, money, toast, setupProblemReport } from '/common.js';
import { getCart, saveCart, addLine, updateCartLink } from '/shop/lib.js';

setupProblemReport($('#report'));
const cartLink = $('#cartLink');
updateCartLink(cartLink);

let currency = getCart().lines.length ? getCart().currency : (localStorage.getItem('currency') || 'NPR');

function productCard(p) {
  const id = `v${p.id}`;
  const inStock = p.variants.filter((v) => v.in_stock);
  const cheapest = Math.min(...p.variants.map((v) => v.price));
  const pic = el('div', { className: 'pic', role: 'img' }, p.photo_url ? '' : el('span', { className: 'pic-letter', textContent: (p.name || '?').trim().charAt(0).toUpperCase() }));
  pic.setAttribute('aria-label', p.photo_url ? `Photo of ${p.name}` : 'No photo available');
  if (p.photo_url) pic.style.backgroundImage = `url("${p.photo_url}")`;
  // More than one photo: tap the picture for the next one.
  const photos = p.photos?.length ? p.photos : [];
  if (photos.length > 1) {
    let n = 0;
    const dots = el('span', { className: 'pic-dots' }, ...photos.map((_, i) => el('i', { className: i ? '' : 'on' })));
    pic.append(dots);
    pic.classList.add('many');
    pic.tabIndex = 0;
    pic.setAttribute('aria-label', `Photo 1 of ${photos.length} of ${p.name}. Tap for the next photo.`);
    const next = () => {
      n = (n + 1) % photos.length;
      pic.style.backgroundImage = `url("${photos[n]}")`;
      [...dots.children].forEach((d, i) => d.classList.toggle('on', i === n));
      pic.setAttribute('aria-label', `Photo ${n + 1} of ${photos.length} of ${p.name}. Tap for the next photo.`);
    };
    pic.addEventListener('click', next);
    pic.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); next(); } });
  }

  const select = el('select', { id });
  for (const v of p.variants) select.append(el('option', { value: v.id, disabled: !v.in_stock, textContent: `${v.label} · ${money(v.price, currency)}${v.in_stock ? '' : ' (sold out)'}` }));
  // Pick the first available option; if all are sold out, still show one (a blank box looks broken).
  select.value = String((inStock[0] ?? p.variants[0]).id);
  if (!inStock.length) select.disabled = true;

  const qtyId = `q${p.id}`;
  const qty = el('input', { id: qtyId, type: 'number', min: 1, max: 20, step: 1, value: 1, inputMode: 'numeric' });
  const add = el('button', { type: 'button', className: 'btn primary', textContent: inStock.length ? 'Add to cart' : 'Sold out', disabled: !inStock.length });
  add.addEventListener('click', () => {
    const v = p.variants.find((x) => String(x.id) === select.value);
    const n = Math.floor(Number(qty.value));
    if (!v || !v.in_stock) return toast('That option is sold out.');
    if (!Number.isInteger(n) || n < 1) { qty.focus(); return toast('Enter a quantity of 1 or more.'); }
    const cart = getCart();
    if (cart.lines.length && cart.currency !== currency && !confirm(`Your cart is in ${cart.currency}. Start a new cart in ${currency}?`)) return;
    addLine(currency, { item_id: v.id, name: p.name, label: v.label, price: v.price, photo: p.photo_url, qty: n, max_qty: v.max_qty });
    updateCartLink(cartLink);
    toast(`${n} × ${p.name} (${v.label}) added to your cart.`);
  });

  return el('li', { className: 'product' }, pic,
    el('div', { className: 'body' },
      el('h2', { textContent: p.name }),
      p.description ? el('p', { className: 'muted', textContent: p.description }) : null,
      el('div', { className: 'price', textContent: p.variants.length > 1 ? `From ${money(cheapest, currency)}` : money(cheapest, currency) }),
      p.variants.length > 1 ? [el('label', { htmlFor: id, className: 'field-label', textContent: 'Size / colour' }), select]
        : [el('p', { className: 'muted', textContent: p.variants[0].label === 'Standard' ? 'One size' : p.variants[0].label }), Object.assign(select, { hidden: true })],
      el('label', { htmlFor: qtyId, className: 'field-label', textContent: 'Quantity' }), qty,
      add));
}

async function load() {
  $('#status').textContent = 'Loading products…';
  try {
    const { products } = await api(`/api/shop/products?currency=${currency}`);
    $('#grid').replaceChildren(...products.map(productCard));
    $('#status').textContent = products.length ? `${products.length} product${products.length === 1 ? '' : 's'}` : `Nothing is available in ${currency} right now.`;
  } catch (e) { $('#status').textContent = e.message; }
}

(async () => {
  try {
    const cfg = await api('/api/shop/config');
    $('#currency').replaceChildren(...cfg.currencies.map((c) => el('option', { value: c, textContent: c, selected: c === currency })));
  } catch { $('#currency').replaceChildren(el('option', { value: currency, textContent: currency })); }
  $('#currency').addEventListener('change', (e) => {
    const cart = getCart();
    if (cart.lines.length && cart.currency !== e.target.value && !confirm('Changing currency empties your cart. Continue?')) { e.target.value = currency; return; }
    if (cart.lines.length && cart.currency !== e.target.value) saveCart({ currency: e.target.value, lines: [] });
    currency = e.target.value;
    try { localStorage.setItem('currency', currency); } catch { /* ignore */ }
    updateCartLink(cartLink);
    load();
  });
  load();
})();
