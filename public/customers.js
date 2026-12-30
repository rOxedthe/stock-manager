import { $, el, api, toast, signOut, fmtDate } from '/common.js';

$('#signOut')?.addEventListener('click', signOut);
const rs = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const date = (iso) => fmtDate(iso);
let timer, current = null;
async function load() {
  let list;
  try { list = await api(`/api/store/customers?q=${encodeURIComponent($('#cuSearch').value.trim())}`); } catch (e) { return toast(e.message); }
  $('#cuRows').replaceChildren(...(list.length ? list.map((c) => {
    const tr = el('tr', { className: 'cu-row', tabIndex: 0 }, el('td', {}, el('strong', { textContent: c.name || '(no name)' })), el('td', { textContent: c.phone }),
      el('td', { textContent: c.visits }), el('td', { textContent: rs(c.spent) }), el('td', { textContent: date(c.last) }),
      el('td', { textContent: c.points || '' }), el('td', { textContent: c.credit ? rs(c.credit) : '' }));
    const open = () => openCustomer(c.key);
    tr.addEventListener('click', open); tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return tr;
  }) : [el('tr', {}, el('td', { colSpan: 7, className: 'muted', textContent: 'No customers yet. Type a name and phone in the Customer box when you sell.' }))]));
}
async function openCustomer(key) {
  let c;
  try { c = await api(`/api/store/customers/${encodeURIComponent(key)}`); } catch (e) { return toast(e.message); }
  $('#cuTitle').textContent = c.name || c.phone || 'Customer';
  current = c;
  $('#cuInfo').textContent = [c.phone, c.email, `${c.purchases.length} purchase${c.purchases.length === 1 ? '' : 's'}, ${rs(c.spent)} in total`,
    c.id ? `${c.points} points` : '', c.credit ? `${rs(c.credit)} store credit` : '', c.note].filter(Boolean).join(' · ');
  $('#cuEdit').hidden = !c.id; $('#cuAdjust').hidden = !c.id;
  if (c.id) { $('#ceName').value = c.name; $('#cePhone').value = c.phone; $('#ceNote').value = c.note; }
  $('#cuHistHead').hidden = !c.history.length;
  $('#cuHist').replaceChildren(...c.history.map((h) => el('li', { className: 'muted', textContent: `${date(h.created_at)} · ${h.delta > 0 ? '+' : ''}${h.kind === 'credit' ? rs(h.delta) + ' credit' : h.delta + ' points'} · ${h.reason}${h.who ? ` · ${h.who}` : ''}` })));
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

$('#cuEdit').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api(`/api/store/customers/${current.id}`, { method: 'PATCH', body: { name: $('#ceName').value, phone: $('#cePhone').value, note: $('#ceNote').value } }); toast('Saved'); openCustomer(current.key); load(); }
  catch (err) { toast(err.message); }
});
$('#cuAdjust').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api(`/api/store/customers/${current.id}/adjust`, { method: 'POST', body: { kind: $('#caKind').value, delta: $('#caDelta').value, reason: $('#caReason').value } });
    $('#cuAdjust').reset(); toast('Saved'); openCustomer(current.key); load();
  } catch (err) { toast(err.message); }
});
$('#cuNew').addEventListener('click', async () => {
  const phone = prompt('Customer phone number');
  if (!phone) return;
  const name = prompt('Name (optional)') ?? '';
  try { const c = await api('/api/store/customers', { method: 'POST', body: { phone, name } }); load(); openCustomer('c' + c.id); } catch (e) { toast(e.message); }
});
