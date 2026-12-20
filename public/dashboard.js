// Live dashboard charts (plain SVG, no library). Refreshes the moment stock or orders change.
import { $, el, money } from '/common.js';

const NS = 'http://www.w3.org/2000/svg';
const s = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};
const fmtDay = (d, long = false) => new Date(d + 'T00:00:00').toLocaleDateString([], long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
const num = (n) => Number(n).toLocaleString('en-IN');
const rs = (minor) => `Rs ${Math.round(minor / 100).toLocaleString('en-IN')}`;
const compact = (v) => (v >= 1e7 ? `${(v / 1e7).toFixed(1)}Cr` : v >= 1e5 ? `${(v / 1e5).toFixed(1)}L` : v >= 1e3 ? `${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}k` : String(Math.round(v)));

function niceMax(v) {
  if (v <= 0) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Time chart: 'area' (one line + soft fill) or 'bars'. One y-axis, zero baseline, hover tooltip. */
function timeChart(box, days, { kind, value, fmt, tickFmt = compact, color = 'var(--series-1)', label }) {
  const W = Math.max(280, Math.round(box.clientWidth || 720)), H = W < 500 ? 200 : 240, L = 44, R = 12, T = 12, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const vals = days.map(value);
  const max = niceMax(Math.max(...vals));
  const x = (i) => L + (days.length === 1 ? iw / 2 : (i * iw) / (days.length - 1));
  const bw = Math.max(3, Math.min(22, (iw / days.length) * 0.62));
  const xb = (i) => L + (i + 0.5) * (iw / days.length);
  const y = (v) => T + ih - (v / max) * ih;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label });
  const grid = s('g', { class: 'grid' });
  const axis = s('g', { class: 'axis' });
  for (let k = 0; k <= 4; k++) {
    const v = (max / 4) * k;
    grid.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    axis.append(s('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, tickFmt(v)));
  }
  const step = Math.ceil(days.length / Math.max(3, Math.floor(W / 95)));
  days.forEach((d, i) => {
    if (i % step === 0 || i === days.length - 1) {
      axis.append(s('text', { x: kind === 'bars' ? xb(i) : x(i), y: H - 6, 'text-anchor': i === 0 && kind !== 'bars' ? 'start' : i === days.length - 1 && kind !== 'bars' ? 'end' : 'middle' }, fmtDay(d.date)));
    }
  });
  svg.append(grid, axis);
  if (kind === 'area') {
    const pts = vals.map((v, i) => `${x(i)},${y(v)}`);
    svg.append(
      s('defs', {}, s('linearGradient', { id: `g-${label.replace(/\W/g, '')}`, x1: 0, x2: 0, y1: 0, y2: 1 },
        s('stop', { offset: '0%', 'stop-color': '#257de0', 'stop-opacity': '.22' }), s('stop', { offset: '100%', 'stop-color': '#257de0', 'stop-opacity': '0' }))),
      s('path', { d: `M${x(0)},${y(0)} L${pts.join(' L')} L${x(days.length - 1)},${y(0)} Z`, fill: `url(#g-${label.replace(/\W/g, '')})` }),
      s('polyline', { points: pts.join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  } else {
    vals.forEach((v, i) => {
      if (!v) return;
      const h = Math.max(2, ih - (y(v) - T));
      const r = Math.min(4, bw / 2, h);
      const x0 = xb(i) - bw / 2, y0 = T + ih - h;
      svg.append(s('path', { fill: color, d: `M${x0},${T + ih} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${T + ih} Z` }));
    });
  }
  svg.append(s('line', { x1: L, x2: W - R, y1: T + ih, y2: T + ih, stroke: '#c9ced8' }));
  // Hover layer: whole-column hit targets, crosshair + dot for lines.
  const cross = s('line', { y1: T, y2: T + ih, stroke: '#9aa3b2', 'stroke-dasharray': '3 3', visibility: 'hidden' });
  const dot = s('circle', { r: 5, fill: color, stroke: '#fff', 'stroke-width': 2, visibility: 'hidden' });
  svg.append(cross, dot);
  const tip = el('div', { className: 'tip', hidden: true });
  const hits = s('g');
  days.forEach((d, i) => {
    const cx = kind === 'bars' ? xb(i) : x(i);
    const r = s('rect', { x: cx - iw / days.length / 2, y: T, width: iw / days.length, height: ih, fill: 'transparent' });
    const show = () => {
      tip.hidden = false;
      tip.replaceChildren(el('b', { textContent: fmtDay(d.date, true) }), fmt(value(d)));
      const rect = svg.getBoundingClientRect();
      const sc = rect.width / W;
      tip.style.left = `${cx * sc}px`;
      tip.style.top = `${y(value(d)) * sc}px`;
      if (kind === 'area') {
        for (const n of [cross, dot]) n.setAttribute('visibility', 'visible');
        cross.setAttribute('x1', cx); cross.setAttribute('x2', cx);
        dot.setAttribute('cx', cx); dot.setAttribute('cy', y(value(d)));
      }
    };
    r.addEventListener('pointerenter', show);
    r.addEventListener('pointerdown', show);
    hits.append(r);
  });
  svg.append(hits);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
  box.replaceChildren(svg, tip);
}

/** Units in (up, blue) vs out (down, orange) per day: polarity around a zero line. */
function inOutChart(box, days) {
  const W = Math.max(280, Math.round(box.clientWidth || 720)), H = W < 500 ? 200 : 240, L = 44, R = 12, T = 12, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const max = niceMax(Math.max(1, ...days.map((d) => Math.max(d.units_in, d.units_out))));
  const mid = T + ih / 2;
  const y = (v) => mid - (v / max) * (ih / 2);
  const bw = Math.max(3, Math.min(20, (iw / days.length) * 0.6));
  const xb = (i) => L + (i + 0.5) * (iw / days.length);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Units into and out of stock per day' });
  const grid = s('g', { class: 'grid' }), axis = s('g', { class: 'axis' });
  for (const v of [-max, -max / 2, 0, max / 2, max]) {
    grid.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    axis.append(s('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, compact(Math.abs(v))));
  }
  const step = Math.ceil(days.length / Math.max(3, Math.floor(W / 95)));
  days.forEach((d, i) => { if (i % step === 0 || i === days.length - 1) axis.append(s('text', { x: xb(i), y: H - 6, 'text-anchor': 'middle' }, fmtDay(d.date))); });
  svg.append(grid, axis);
  const bar = (i, v, up, color) => {
    if (!v) return;
    const h = Math.max(2, Math.abs(y(v) - mid) - 1);
    const r = Math.min(4, bw / 2, h);
    const x0 = xb(i) - bw / 2;
    const yEdge = up ? mid - 1 - h : mid + 1 + h;
    svg.append(s('path', { fill: color, d: up
      ? `M${x0},${mid - 1} V${yEdge + r} Q${x0},${yEdge} ${x0 + r},${yEdge} H${x0 + bw - r} Q${x0 + bw},${yEdge} ${x0 + bw},${yEdge + r} V${mid - 1} Z`
      : `M${x0},${mid + 1} V${yEdge - r} Q${x0},${yEdge} ${x0 + r},${yEdge} H${x0 + bw - r} Q${x0 + bw},${yEdge} ${x0 + bw},${yEdge - r} V${mid + 1} Z` }));
  };
  days.forEach((d, i) => { bar(i, d.units_in, true, 'var(--series-1)'); bar(i, d.units_out, false, 'var(--series-2)'); });
  svg.append(s('line', { x1: L, x2: W - R, y1: mid, y2: mid, stroke: '#9aa3b2' }));
  const tip = el('div', { className: 'tip', hidden: true });
  days.forEach((d, i) => {
    const r = s('rect', { x: xb(i) - iw / days.length / 2, y: T, width: iw / days.length, height: ih, fill: 'transparent' });
    const show = () => {
      tip.hidden = false;
      tip.replaceChildren(el('b', { textContent: fmtDay(d.date, true) }), `In ${num(d.units_in)} · Out ${num(d.units_out)}`);
      const sc = svg.getBoundingClientRect().width / W;
      tip.style.left = `${xb(i) * sc}px`; tip.style.top = `${y(d.units_in) * sc}px`;
    };
    r.addEventListener('pointerenter', show); r.addEventListener('pointerdown', show);
    svg.append(r);
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; });
  box.replaceChildren(svg, tip);
}

/** Horizontal bars: units in stock per category (one series). */
function categoryChart(box, cats) {
  if (!cats.length) { box.replaceChildren(el('p', { className: 'muted', textContent: 'Add items with a category to see this.' })); return; }
  const top = cats.slice(0, 8);
  const max = Math.max(1, ...top.map((c) => c.units));
  box.replaceChildren(el('div', { className: 'hbars' }, top.map((c) => el('div', { className: 'hbar' },
    el('span', { className: 'hbar-label', textContent: c.category }),
    el('span', { className: 'hbar-track' }, (() => { const f = el('span', { className: 'hbar-fill', title: `${c.category}: ${num(c.units)} units in ${c.items} items` }); f.style.width = `${Math.max(2, (c.units / max) * 100)}%`; return f; })()),
    el('span', { className: 'hbar-val', textContent: num(c.units) })))));
}

function tableView(headers, rows) {
  return el('details', { className: 'tableview' }, el('summary', { textContent: 'Show as table' }),
    el('div', { className: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, headers.map((h) => el('th', { textContent: h })))),
      el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => el('td', { textContent: c }))))))));
}

let range = 30;
let last = null;
async function load() {
  const r = await fetch(`/api/reports/timeseries?days=${range}`).then((x) => {
    if (x.status === 401) { location.href = '/login.html?next=/reports.html'; throw new Error('signed out'); }
    return x.json();
  });
  last = r;
  render(r);
}

function render(r) {
  const d = r.days;
  const totalSales = d.reduce((n, x) => n + x.sales_npr, 0);
  const totalOrders = d.reduce((n, x) => n + x.orders, 0);
  const inSum = d.reduce((n, x) => n + x.units_in, 0), outSum = d.reduce((n, x) => n + x.units_out, 0);
  const today = d[d.length - 1];

  $('#dashKpis').replaceChildren(
    kpi('Sales today', rs(today.sales_npr), `${today.orders} order${today.orders === 1 ? '' : 's'}`),
    kpi(`Sales · ${range} days`, rs(totalSales), `${num(totalOrders)} orders`),
    kpi('Units in stock', num(r.totals.units), `${num(r.totals.items)} products`),
    kpi('Low / out of stock', `${r.totals.low_stock} / ${r.totals.out_of_stock}`, 'need attention', r.totals.out_of_stock ? 'bad' : r.totals.low_stock ? 'warn' : ''));

  $('#salesHero').textContent = rs(totalSales);
  timeChart($('#salesChart'), d, { kind: 'area', value: (x) => x.sales_npr / 100, fmt: (v) => rs(Math.round(v * 100)), label: 'Sales in rupees per day' });
  $('#salesTable').replaceChildren(tableView(['Day', 'Sales', 'Orders'], d.map((x) => [fmtDay(x.date, true), rs(x.sales_npr), String(x.orders)])));

  $('#ordersHero').textContent = num(totalOrders);
  timeChart($('#ordersChart'), d, { kind: 'bars', value: (x) => x.orders, fmt: (v) => `${num(v)} order${v === 1 ? '' : 's'}`, tickFmt: (v) => (Number.isInteger(v) ? String(v) : ''), label: 'Orders per day' });

  $('#flowHero').textContent = `+${num(inSum)} / −${num(outSum)}`;
  inOutChart($('#flowChart'), d);
  $('#flowTable').replaceChildren(tableView(['Day', 'In', 'Out'], d.map((x) => [fmtDay(x.date, true), String(x.units_in), String(x.units_out)])));

  categoryChart($('#catChart'), r.by_category);
  $('#updated').textContent = `Updated ${new Date(r.generated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}

function kpi(label, value, sub, cls = '') {
  return el('div', { className: `kpi ${cls}` }, el('small', { textContent: label }), el('strong', { textContent: value }), el('span', { textContent: sub }));
}

document.querySelectorAll('.range button').forEach((b) => b.addEventListener('click', () => {
  range = Number(b.dataset.days);
  document.querySelectorAll('.range button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  load();
}));

// Live updates over Server-Sent Events.
let timer;
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => { $('#live').className = 'live'; $('#live').textContent = 'Live'; };
  es.onerror = () => { $('#live').className = 'live off'; $('#live').textContent = 'Reconnecting…'; };
  es.addEventListener('change', () => { clearTimeout(timer); timer = setTimeout(load, 300); });
}

let rt;
window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => last && render(last), 150); });
load().catch(() => {});
connect();
setInterval(() => load().catch(() => {}), 60_000); // also roll over at midnight
