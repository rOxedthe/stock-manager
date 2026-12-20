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
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k);
  return n;
}

export async function api(url, opts = {}) {
  const { redirectOn401 = false, ...init } = opts;
  if (init.body && !(init.body instanceof FormData) && typeof init.body !== 'string') {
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

export const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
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
