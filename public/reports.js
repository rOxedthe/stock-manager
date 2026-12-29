import { $, el, api, money, when, pretty, toast, signOut } from './common.js';

const call = (url, opts) => api(url, { redirectOn401: true, ...opts });
$('#signOut').addEventListener('click', signOut);

function table(caption, headers, rows) {
  if (!rows.length) return el('p', { className: 'muted', textContent: 'Nothing to show.' });
  return el('div', { className: 'table-wrap', tabIndex: 0, role: 'region', ariaLabel: caption },
    el('table', {}, el('caption', { className: 'sr-only', textContent: caption }),
      el('thead', {}, el('tr', {}, headers.map((h) => el('th', { scope: 'col', textContent: h })))),
      el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => el('td', { textContent: c })))))));
}
const tile = (label, value, bad) => el('div', { className: `tile ${bad ? 'bad' : ''}` }, el('div', { className: 'big', textContent: String(value) }), el('div', { textContent: label }));

async function loadAttention(s) {
  const a = s.attention;
  $('#attention').replaceChildren(
    tile('Refunds due', a.refund_needed, a.refund_needed > 0),
    tile('QR payments to confirm', a.awaiting_qr_confirmation, a.awaiting_qr_confirmation > 0),
    tile('Open issues', a.open_issues, a.open_issues > 0));
}

async function loadSales() {
  const p = new URLSearchParams();
  if ($('#from').value) p.set('from', $('#from').value);
  if ($('#to').value) p.set('to', `${$('#to').value}T23:59:59.999Z`);
  const s = await call(`/api/reports/summary?${p}`);
  loadAttention(s);
  $('#sales').replaceChildren(
    table('Sales by currency', ['Currency', 'Orders', 'Gross', 'Paid', 'COD to collect'],
      s.by_currency.map((c) => [c.currency, c.orders, money(c.gross, c.currency), money(c.paid, c.currency), money(c.cod_outstanding, c.currency)])),
    el('h3', { textContent: 'Payments received' }),
    table('Paid by method', ['Method', 'Currency', 'Payments', 'Amount'], s.by_payment_provider.map((x) => [pretty(x.provider), x.currency, x.payments, money(x.amount, x.currency)])),
    el('h3', { textContent: 'Best sellers' }),
    table('Best selling items', ['Item', 'Variant', 'Units'], s.top_items.map((x) => [x.name, x.variant || '-', x.units])));
}
$('#from').addEventListener('change', loadSales);
$('#to').addEventListener('change', loadSales);

async function loadStock() {
  const s = await call('/api/reports/stock');
  $('#stock').replaceChildren(
    el('p', { textContent: `${s.total_units} units in stock · retail value ${money(Math.round(s.retail_value_npr * 100), 'NPR')}` }),
    el('h3', { textContent: `Out of stock (${s.out_of_stock.length})` }),
    table('Out of stock items', ['Item', 'Size', 'Colour', 'SKU'], s.out_of_stock.map((i) => [i.name, i.size, i.color, i.sku])),
    el('h3', { textContent: `Running low (${s.low_stock.length})` }),
    table('Low stock items', ['Item', 'Size', 'Colour', 'Left'], s.low_stock.map((i) => [i.name, i.size, i.color, i.quantity])));
}

async function loadCod() {
  const c = await call('/api/reports/cod');
  const owed = Object.entries(c.owed_by_courier).map(([k, v]) => `${k}: ${money(v, 'NPR')}`).join(' · ');
  $('#cod').replaceChildren(
    el('p', { textContent: owed || 'No cash outstanding.' }),
    table('Delivered COD parcels not yet handed over', ['Order', 'Courier', 'Tracking', 'Amount'], c.shipments.map((s) => [s.order_number, s.courier, s.tracking_number, money(s.cod_amount, s.currency)])));
}

async function loadIssues() {
  const rows = await call('/api/tracking/issues');
  const wrap = $('#issues');
  if (!rows.length) return wrap.replaceChildren(el('p', { className: 'muted', textContent: 'No open problems.' }));
  wrap.replaceChildren(el('ul', { className: 'plain-list stack' }, rows.map((i) => el('li', { className: 'issue' },
    el('div', {}, el('span', { className: `pill ${i.severity === 'error' ? 'bad' : 'warn'}`, textContent: pretty(i.kind) }), ' ', el('strong', { textContent: i.message }), ` × ${i.count}`),
    el('div', { className: 'muted', textContent: `Last seen ${when(i.last_seen)}${i.url ? ` · ${i.url}` : ''}` }),
    i.detail ? el('details', {}, el('summary', { textContent: 'Details' }), el('pre', { textContent: i.detail })) : null,
    el('button', { type: 'button', className: 'btn', textContent: 'Mark resolved', onclick: async () => {
      try { await call(`/api/tracking/issues/${i.id}`, { method: 'PATCH', body: { status: 'resolved' } }); toast('Resolved'); loadIssues(); loadSales(); } catch (e) { toast(e.message); }
    } })))));
}

async function loadAdminOnly() {
  try {
    const ai = await api('/api/reports/ai-usage');
    $('#aiSection').hidden = false;
    $('#ai').replaceChildren(
      el('p', { textContent: `${ai.totals.calls} calls · ${ai.totals.input_tokens + ai.totals.output_tokens} tokens · $${(ai.totals.cost_micros / 1e6).toFixed(4)} · ${ai.totals.failures} failed` }),
      table('AI usage by feature', ['Feature', 'Model', 'Calls', 'Tokens in', 'Tokens out', 'Cost (USD)'],
        ai.by_feature.map((f) => [f.feature, f.model, f.calls, f.input_tokens, f.output_tokens, (f.cost_micros / 1e6).toFixed(4)])));
    const audit = await api('/api/tracking/audit?limit=50');
    $('#auditSection').hidden = false;
    $('#audit').replaceChildren(table('Recent activity', ['When', 'Who', 'Action', 'What'], audit.map((a) => [when(a.at), a.user_email || '-', a.action, `${a.entity} ${a.entity_id}`])));
  } catch (e) {
    if (e.status !== 403) toast(e.message); // staff (non-admin) simply don't see these two sections
  }
}

const loadReports = () => Promise.all([loadSales(), loadStock(), loadCod(), loadIssues(), loadAdminOnly()]);
window.addEventListener('live-change', () => loadReports().catch(() => {}));
loadReports().catch((e) => toast(e.message));
