import { $, el, api, toast, signOut } from '/common.js';

$('#signOut')?.addEventListener('click', signOut);
const rs = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const date = (iso) => (iso ? new Date(iso).toLocaleDateString() : '');
let timer;
async function load() {
  let list;
  try { list = await api(`/api/store/customers?q=${encodeURIComponent($('#cuSearch').value.trim())}`); } catch (e) { return toast(e.message); }
  $('#cuRows').replaceChildren(...(list.length ? list.map((c) => {
    const tr = el('tr', { className: 'cu-row', tabIndex: 0 }, el('td', {}, el('strong', { textContent: c.name || '(no name)' })), el('td', { textContent: c.phone }),
      el('td', { textContent: c.visits }), el('td', { textContent: rs(c.spent) }), el('td', { textContent: date(c.last) }));
    const open = () => openCustomer(c.key);
    tr.addEventListener('click', open); tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return tr;
  }) : [el('tr', {}, el('td', { colSpan: 5, className: 'muted', textContent: 'No customers yet. Type a name and phone in the Customer box when you sell.' }))]));
}
async function openCustomer(key) {
  let c;
  try { c = await api(`/api/store/customers/${encodeURIComponent(key)}`); } catch (e) { return toast(e.message); }
  $('#cuTitle').textContent = c.name || c.phone || 'Customer';
  $('#cuInfo').textContent = [c.phone, c.email, `${c.purchases.length} purchase${c.purchases.length === 1 ? '' : 's'}, ${rs(c.spent)} in total`].filter(Boolean).join(' · ');
  const digits = c.phone.replace(/\D/g, '');
  $('#cuCall').hidden = !digits; $('#cuWhats').hidden = !digits;
  $('#cuCall').href = `tel:${c.phone}`;
  $('#cuWhats').href = `https://wa.me/${digits.length === 10 ? '977' + digits : digits}`;
  $('#cuBuys').replaceChildren(...c.purchases.map((p) => el('li', {}, el('a', { className: 'sale-row static', href: p.kind === 'shop' ? `/invoice.html?sale=${p.id}` : `/orders.html#${p.id}` },
    el('span', { textContent: `${p.number} · ${date(p.at)}` }),
    el('span', { className: 'muted', textContent: `${p.kind === 'shop' ? 'Shop' : 'Online'}: ${p.items.map((l) => `${l.quantity} x ${l.name}${l.variant ? ` (${l.variant})` : ''}`).join(', ')}` }),
    el('strong', { textContent: p.status === 'void' || p.status === 'cancelled' ? 'Cancelled' : rs(p.total) })))));
  $('#cuSheet').hidden = false;
}
$('#cuSheet [data-close]').addEventListener('click', () => { $('#cuSheet').hidden = true; });
$('#cuSearch').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 250); });
window.addEventListener('live-change', load);
load();
