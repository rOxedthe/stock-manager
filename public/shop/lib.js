import { el } from '/common.js';

const KEY = 'cart-v1';

export function getCart() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY));
    if (c && Array.isArray(c.lines) && typeof c.currency === 'string') return c;
  } catch { /* corrupted or blocked storage */ }
  return { currency: 'NPR', lines: [] };
}
export function saveCart(cart) {
  try { localStorage.setItem(KEY, JSON.stringify(cart)); } catch { /* private mode */ }
}
export const cartCount = (cart = getCart()) => cart.lines.reduce((n, l) => n + l.qty, 0);

/** Prices in the cart are for display only: the server always re-prices from its own records. */
export function addLine(currency, line) {
  let cart = getCart();
  if (cart.currency !== currency) cart = { currency, lines: [] };
  const existing = cart.lines.find((l) => l.item_id === line.item_id);
  if (existing) {
    existing.qty = Math.min(existing.qty + line.qty, line.max_qty);
    Object.assign(existing, { price: line.price, max_qty: line.max_qty });
  } else {
    cart.lines.push({ ...line, qty: Math.min(line.qty, line.max_qty) });
  }
  saveCart(cart);
  return cart;
}

/** Send the customer to the payment provider (or on to their order page). */
export function followInstruction(instruction, orderUrl) {
  if (instruction?.type === 'redirect' && instruction.method === 'POST') {
    const form = el('form', { method: 'POST', action: instruction.url });
    for (const [k, v] of Object.entries(instruction.fields)) form.append(el('input', { type: 'hidden', name: k, value: v }));
    document.body.append(form);
    form.submit();
  } else if (instruction?.type === 'redirect') {
    location.href = instruction.url;
  } else {
    location.href = orderUrl;
  }
}

export const orderUrl = (number, token, extra = '') => `/shop/order.html?o=${encodeURIComponent(number)}&t=${encodeURIComponent(token)}${extra}`;

export function updateCartLink(link) {
  if (!link) return;
  const n = cartCount();
  link.textContent = `Cart (${n})`;
  link.setAttribute('aria-label', `Cart, ${n} item${n === 1 ? '' : 's'}`);
}
