import { $, el, api, toast, signOut, newRef, fmtDate } from '/common.js';

$('#signOut')?.addEventListener('click', signOut);
const rs = (n) => 'Rs ' + Number(n ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const day = (iso) => fmtDate(iso);
const todayStr = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
let expRef = newRef(), payRef = newRef(), current = null;

// ---- Expenses ----
async function loadExpenses() {
  let d;
  try { d = await api(`/api/store/expenses?month=${$('#expMonth').value}`); }
  catch (e) { if (/permission|manager|admin|403/i.test(e.message)) { $('#notAdmin').hidden = false; document.querySelectorAll('main > section').forEach((s) => { s.hidden = true; }); } return; }
  $('#expTotal').textContent = `Total this month: ${rs(d.total)}`;
  $('#expCatsList').replaceChildren(...d.by_category.map((c) => el('li', { className: 'chip', textContent: `${c.category}: ${rs(c.total)}` })));
  $('#expList').replaceChildren(...(d.expenses.length ? d.expenses.map((e) => {
    const del = el('button', { type: 'button', className: 'btn ghost', textContent: 'Delete' });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete ${e.category} ${rs(e.amount)}?`)) return;
      try { await api(`/api/store/expenses/${e.id}`, { method: 'DELETE' }); loadExpenses(); } catch (err) { toast(err.message); }
    });
    return el('li', { className: 'code-item' },
      el('div', {}, el('strong', { textContent: `${e.category} · ${rs(e.amount)}` }),
        el('div', { className: 'muted', textContent: [fmtDate(e.day + 'T12:00:00'), e.method + (e.from_till ? ' from the till' : ''), e.note, e.who].filter(Boolean).join(' · ') })), del);
  }) : [el('li', { className: 'muted', textContent: 'No expenses this month.' })]));
}
$('#eMethod').addEventListener('change', () => { $('#eTillRow').hidden = $('#eMethod').value !== 'cash'; });
$('#expMonth').addEventListener('change', loadExpenses);
$('#expForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#expError').hidden = true;
  try {
    await api('/api/store/expenses', { method: 'POST', body: { day: $('#eDay').value, category: $('#eCat').value.trim(), amount: $('#eAmount').value, method: $('#eMethod').value, from_till: $('#eTill').checked, note: $('#eNote').value, client_ref: expRef } });
    expRef = newRef();
    $('#eAmount').value = ''; $('#eNote').value = ''; $('#eTill').checked = false;
    toast('Expense added'); loadExpenses();
  } catch (err) { $('#expError').textContent = err.message; $('#expError').hidden = false; }
});

// ---- Suppliers ----
async function loadSuppliers() {
  let list;
  try { list = await api('/api/store/supplier-balances'); } catch { return; }
  $('#supRows').replaceChildren(...(list.length ? list.map((s) => {
    const open = el('button', { type: 'button', className: 'btn', textContent: 'Pay / history' });
    open.addEventListener('click', () => openSupplier(s.id));
    return el('tr', {}, el('td', {}, el('strong', { textContent: s.name }), s.phone ? el('div', { className: 'muted', textContent: s.phone }) : ''),
      el('td', { textContent: rs(s.bought) + (s.no_cost ? ` (+${s.no_cost} without cost)` : '') }), el('td', { textContent: rs(s.paid) }),
      el('td', {}, el('strong', { className: s.owed > 0 ? 'owed' : '', textContent: s.owed < 0 ? `${rs(-s.owed)} paid ahead` : rs(s.owed) })), el('td', {}, open));
  }) : [el('tr', {}, el('td', { colSpan: 5, className: 'muted', textContent: 'No suppliers yet. They are added when you receive a delivery.' }))]));
}
async function openSupplier(id) {
  let d;
  try { d = await api(`/api/store/suppliers/${id}/history`); } catch (e) { return toast(e.message); }
  current = d.supplier;
  $('#supTitle').textContent = current.name;
  $('#supInfo').textContent = `Bought ${rs(current.bought)} · paid ${rs(current.paid)} · still owed ${rs(current.owed)}`;
  $('#supHistory').replaceChildren(...(d.history.length ? d.history.map((h) => {
    const li = el('li', { className: 'code-item' },
      el('div', {}, el('strong', { textContent: h.kind === 'delivery' ? `Delivery ${h.number}: ${h.amount == null ? 'no cost typed' : rs(h.amount)}` : `Paid ${rs(h.amount)}` }),
        el('div', { className: 'muted', textContent: [day(h.at), h.note].filter(Boolean).join(' · ') })));
    if (h.kind === 'payment') {
      const del = el('button', { type: 'button', className: 'btn ghost', textContent: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm(`Delete this payment of ${rs(h.amount)}?`)) return;
        try { await api(`/api/store/supplier-payments/${h.id}`, { method: 'DELETE' }); openSupplier(id); loadSuppliers(); } catch (e) { toast(e.message); }
      });
      li.append(del);
    }
    return li;
  }) : [el('li', { className: 'muted', textContent: 'Nothing yet.' })]));
  $('#supSheet').hidden = false;
}
$('#supSheet [data-close]').addEventListener('click', () => { $('#supSheet').hidden = true; });
$('#pMethod').addEventListener('change', () => { $('#pTillRow').hidden = $('#pMethod').value !== 'cash'; });
$('#payForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#payError').hidden = true;
  try {
    await api(`/api/store/suppliers/${current.id}/payments`, { method: 'POST', body: { amount: $('#pAmount').value, method: $('#pMethod').value, from_till: $('#pTill').checked, note: $('#pNote').value, client_ref: payRef } });
    payRef = newRef();
    $('#payForm').reset(); $('#pTillRow').hidden = false;
    toast('Payment saved'); openSupplier(current.id); loadSuppliers();
  } catch (err) { $('#payError').textContent = err.message; $('#payError').hidden = false; }
});

// ---- Gift cards ----
async function loadGifts() {
  let list;
  try { list = await api('/api/store/gift-cards'); } catch { return; }
  $('#gcList').replaceChildren(...(list.length ? list.map((g) => {
    const toggle = el('button', { type: 'button', className: 'btn ghost', textContent: g.active ? 'Turn off' : 'Turn on' });
    toggle.addEventListener('click', async () => {
      if (g.active && !confirm(`Turn off ${g.code}? It can no longer be used (you can turn it back on).`)) return;
      try { await api(`/api/store/gift-cards/${g.id}`, { method: 'PATCH', body: { active: !g.active } }); loadGifts(); } catch (e) { toast(e.message); }
    });
    return el('li', { className: 'code-item' + (g.active ? '' : ' off') },
      el('div', {}, el('strong', { textContent: `${g.code} · ${rs(g.balance)} left of ${rs(g.initial)}` }),
        el('div', { className: 'muted', textContent: [day(g.created_at), g.method === 'free' ? 'free' : `paid by ${g.method}`, g.buyer, g.note].filter(Boolean).join(' · ') })),
      el('span', { className: 'row flush' }, el('a', { className: 'btn ghost', href: `/invoice.html?gift=${g.id}`, textContent: 'Print' }), toggle));
  }) : [el('li', { className: 'muted', textContent: 'No gift cards yet.' })]));
}

$('#expMonth').value = todayStr().slice(0, 7);
$('#eDay').value = todayStr();
api('/api/store/display').then((d) => { $('#expCats').replaceChildren(...d.expense_categories.map((c) => el('option', { value: c }))); }).catch(() => {});
const all = () => { loadExpenses(); loadSuppliers(); loadGifts(); };
window.addEventListener('live-change', all);
all();
if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
