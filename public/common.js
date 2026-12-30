import { formatBS } from '/bs.js';
// Shared helpers for every page (staff and storefront).

export const $ = (s, root = document) => root.querySelector(s);

/** Random id for safe retries (crypto.randomUUID needs HTTPS; getRandomValues works everywhere). */
export function newRef() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

/** Build an element safely (text is never parsed as HTML). */
export function el(tag, props = {}, ...kids) {
  const { dataset, ...rest } = props;
  const n = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(n.dataset, dataset);
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k);
  return n;
}

export async function api(url, opts = {}) {
  const { redirectOn401 = false, ...init } = opts;
  if (init.body && !(init.body instanceof FormData) && !(init.body instanceof Blob) && typeof init.body !== 'string') {
    init.body = JSON.stringify(init.body);
    init.headers = { 'Content-Type': 'application/json', ...init.headers };
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error('Cannot reach the server. Check your connection.');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && redirectOn401) {
    location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Please sign in');
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** Money is stored in minor units (paisa/cents). */
export function money(minor, currency = 'NPR') {
  try {
    return new Intl.NumberFormat('en-NP', { style: 'currency', currency, currencyDisplay: currency === 'NPR' ? 'code' : 'symbol' })
      .format(minor / 100).replace(/\u00a0/g, ' ');
  } catch {
    return `${currency} ${(minor / 100).toFixed(2)}`;
  }
}

// Dates as the shop chose on the Team page: English (AD), Nepali (BS) or both. nav.js keeps the choice in localStorage.
export const dateStyle = () => { try { return JSON.parse(localStorage.getItem('display') || '{}').date_style || 'ad'; } catch { return 'ad'; } };
export function fmtDate(iso, opts = { day: 'numeric', month: 'short', year: 'numeric' }) {
  if (!iso) return '';
  const d = new Date(iso);
  const ad = d.toLocaleDateString([], opts), bs = formatBS(d);
  const s = dateStyle();
  return s === 'bs' && bs ? bs : s === 'both' && bs ? `${bs} (${ad})` : ad;
}
export const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const fmtDateTime = (iso) => (iso ? `${fmtDate(iso)}, ${fmtTime(iso)}` : '');
export const when = (iso) => fmtDateTime(iso);
export const pretty = (s) => String(s ?? '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** Polite live-region announcements: read by screen readers, visible as a toast. */
let toastEl, toastTimer;
export function toast(msg) {
  if (!toastEl) {
    toastEl = el('div', { className: 'toast', role: 'status' });
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.hidden = true;
    document.body.append(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3500);
}

export function showError(node, msg) {
  node.textContent = msg || '';
  node.hidden = !msg;
}

/** Report unexpected browser errors to the issue tracker (best effort, never throws). */
function report(message, stack = '') {
  try {
    navigator.sendBeacon?.('/api/tracking/issues/client', new Blob([JSON.stringify({ message: String(message).slice(0, 300), stack: String(stack).slice(0, 2000), url: location.pathname })], { type: 'application/json' }));
  } catch { /* ignore */ }
}
window.addEventListener('error', (e) => report(e.message, e.error?.stack));
window.addEventListener('unhandledrejection', (e) => report(e.reason?.message ?? 'Unhandled promise rejection', e.reason?.stack));

/** "Report a problem" form shown in a dialog. */
export function setupProblemReport(button) {
  button?.addEventListener('click', () => {
    const dlg = el('dialog', { className: 'dialog', ariaLabel: 'Report a problem' });
    dlg.setAttribute('aria-labelledby', 'rp-title');
    const text = el('textarea', { id: 'rp-text', rows: 4, maxLength: 1000, required: true });
    const form = el('form', { method: 'dialog' },
      el('h2', { id: 'rp-title', textContent: 'Report a problem' }),
      el('label', { htmlFor: 'rp-text', textContent: 'What went wrong?', className: 'field-label' }), text,
      el('div', { className: 'row' },
        el('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: () => dlg.close() }),
        el('button', { type: 'submit', className: 'btn primary', textContent: 'Send' })));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!text.value.trim()) return text.focus();
      try {
        await api('/api/tracking/issues/report', { method: 'POST', body: { message: text.value, url: location.pathname } });
        dlg.close();
        toast('Thanks, we have your report.');
      } catch (err) { toast(err.message); }
    });
    dlg.append(form);
    dlg.addEventListener('close', () => { dlg.remove(); button.focus(); });
    document.body.append(dlg);
    dlg.showModal();
    text.focus();
  });
}

export async function signOut() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login.html';
}

/** Downscale phone photos (often 8-12 MP) before upload: faster on mobile data. */
export async function shrinkImage(file, maxSide = 1600, quality = 0.85) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    return blob || file;
  } catch {
    return file; // e.g. browser can't decode HEIC: let the server take the original
  }
}

/**
 * Type-ahead for a text box: typing "to" fills in "toys" with the added part selected,
 * so Tab, Enter or the right arrow accepts it and Backspace removes it. Matches also show as buttons to tap (phones).
 * source() returns the known values.
 */
export function autocomplete(input, source) {
  input.setAttribute('autocomplete', 'off');
  const touch = matchMedia('(pointer: coarse)').matches;
  const box = document.createElement('div');
  box.className = 'ac-list';
  box.hidden = true;
  input.insertAdjacentElement('afterend', box);
  const matches = (q) => {
    const list = [...new Set(source().filter(Boolean).map(String))];
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const starts = list.filter((v) => v.toLowerCase().startsWith(t) && v.toLowerCase() !== t);
    const inside = list.filter((v) => !v.toLowerCase().startsWith(t) && v.toLowerCase().includes(t));
    return [...starts, ...inside].slice(0, 6);
  };
  const choose = (v) => {
    input.value = v;
    box.hidden = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const show = (list) => {
    box.replaceChildren(...list.map((v) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ac-item'; b.textContent = v; b.tabIndex = -1;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the box
      b.addEventListener('click', () => { choose(v); input.focus(); });
      return b;
    }));
    box.hidden = !list.length;
  };
  input.addEventListener('input', (e) => {
    const typed = input.value;
    const list = matches(typed);
    show(list);
    // Fill in the nearest match, unless the person is deleting.
    // Phones: never fill in while typing (phone keyboards then repeat the word, e.g. "BlackBlack");
    // the suggestions show as a list to tap instead.
    if (touch || e.isComposing || e.inputType === 'insertCompositionText' || e.inputType === 'insertReplacementText') return;
    if (e.inputType?.startsWith('delete') || !list.length || input.selectionStart !== typed.length) return;
    const best = list[0];
    if (best.toLowerCase().startsWith(typed.toLowerCase())) {
      input.value = best; // saved spelling, e.g. "to" becomes "Toys"
      input.setSelectionRange(typed.length, best.length);
    }
  });
  input.addEventListener('keydown', (e) => {
    const filled = input.selectionStart < input.selectionEnd && input.selectionEnd === input.value.length;
    if ((e.key === 'Enter' || e.key === 'ArrowRight') && filled) {
      e.preventDefault();
      input.setSelectionRange(input.value.length, input.value.length);
      box.hidden = true;
    } else if (e.key === 'Escape' && !box.hidden) {
      e.stopPropagation();
      if (filled) input.setRangeText('', input.selectionStart, input.selectionEnd, 'end');
      box.hidden = true;
    } else if (e.key === 'Tab') box.hidden = true; // Tab keeps the filled-in text and moves on
  });
  input.addEventListener('blur', () => {
    setTimeout(() => { box.hidden = true; }, 150);
    // Same name typed in different capitals: use the saved spelling.
    const v0 = input.value.trim();
    const half = v0.length % 2 === 0 && v0.length >= 4 && v0.slice(0, v0.length / 2).toLowerCase() === v0.slice(v0.length / 2).toLowerCase() ? v0.slice(0, v0.length / 2) : null;
    if (half && source().some((v) => String(v).toLowerCase() === half.toLowerCase())) input.value = half;
    const same = source().find((v) => String(v).toLowerCase() === input.value.trim().toLowerCase());
    if (same && same !== input.value) input.value = same;
  });
}

const ICONS = {"trash": "<path d=\"M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3\"/>", "x": "<path d=\"M6 6l12 12M18 6L6 18\"/>"};
/** Small line icon (SVG), coloured by the text colour. */
export function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '20'); s.setAttribute('height', '20');
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = ICONS[name];
  return s;
}
