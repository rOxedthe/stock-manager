import { shrinkImage, autocomplete, icon } from '/common.js';
import { takePhoto, useLiveCamera } from '/camera.js';
// Stock Manager front end (no build step).
const $ = (s) => document.querySelector(s);

// ---------- helpers ----------
const newRef = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');

async function api(url, opts = {}, { retries = 0 } = {}) {
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, opts);
      break;
    } catch {
      // Only requests carrying a client_ref are retried: the server applies them at most once.
      if (attempt >= retries) throw new Error('Cannot reach the server. Check your connection and tap again: it will not be saved twice.');
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401) {
    location.href = `/login.html?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('Please sign in');
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

const showError = (el, msg) => { el.textContent = msg; el.hidden = !msg; };
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

function openSheet(el) { el.hidden = false; el.scrollTop = 0; document.body.style.overflow = 'hidden'; }
function closeSheet(el) {
  el.hidden = true;
  if (document.querySelectorAll('.sheet:not([hidden])').length === 0) document.body.style.overflow = '';
}

// ---------- barcode scanning ----------
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'qr_code', 'codabar'];
let nativeDetector = null;
async function getNativeDetector() {
  if (nativeDetector !== null) return nativeDetector;
  nativeDetector = false;
  if ('BarcodeDetector' in window) {
    try {
      const supported = await BarcodeDetector.getSupportedFormats();
      const formats = FORMATS.filter((f) => supported.includes(f));
      if (formats.length) nativeDetector = new BarcodeDetector({ formats });
    } catch { /* fall back to ZXing */ }
  }
  return nativeDetector;
}

/** Decode a barcode from a still image (File/Blob). Returns the text or null. */
async function decodeImage(blob) {
  const native = await getNativeDetector();
  if (native) {
    try {
      const bmp = await createImageBitmap(blob);
      const codes = await native.detect(bmp);
      bmp.close?.();
      if (codes[0]?.rawValue) return codes[0].rawValue;
    } catch { /* try ZXing */ }
  }
  if (window.ZXing) {
    const url = URL.createObjectURL(blob);
    try {
      const reader = new ZXing.BrowserMultiFormatReader();
      const result = await reader.decodeFromImageUrl(url);
      return result.getText();
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return null;
}

const scan = { stream: null, timer: null, reader: null, onCode: null };

async function startScanner(onCode) {
  scan.onCode = onCode;
  showError($('#scanStatus'), '');
  $('#scanStatus').textContent = 'Starting camera…';
  $('#manualCode').value = '';
  openSheet($('#scanSheet'));

  if (!navigator.mediaDevices?.getUserMedia) {
    // Live camera needs HTTPS. Offer photo capture instead.
    $('#scanStatus').textContent = 'Live scanning needs HTTPS. Take a photo of the barcode instead.';
    $('#scanFileLabel').hidden = false;
    $('#scanSheet').querySelector('.video-wrap').hidden = true;
    return;
  }
  $('#scanSheet').querySelector('.video-wrap').hidden = false;
  const video = $('#scanVideo');
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false,
    });
  } catch (e) {
    $('#scanStatus').textContent =
      e.name === 'NotAllowedError' ? 'Camera permission denied. Allow it in your browser settings, or use a photo.'
        : 'Could not start the camera. Use a photo or type the code.';
    $('#scanFileLabel').hidden = false;
    return;
  }
  video.srcObject = scan.stream;
  await video.play().catch(() => {});
  $('#scanStatus').textContent = 'Point the camera at a barcode';
  $('#scanFileLabel').hidden = false;

  const native = await getNativeDetector();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  scan.reader = !native && window.ZXing ? new ZXing.BrowserMultiFormatReader() : null;

  scan.timer = setInterval(async () => {
    if (video.readyState < 2) return;
    try {
      let text = null;
      if (native) {
        text = (await native.detect(video))[0]?.rawValue ?? null;
      } else if (scan.reader) {
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const bitmap = new ZXing.BinaryBitmap(
          new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas)));
        text = scan.reader.decodeBitmap(bitmap).getText();
      }
      if (text) finishScan(text);
    } catch { /* no barcode in this frame */ }
  }, 250);
}

function stopScanner() {
  clearInterval(scan.timer);
  scan.timer = null;
  scan.stream?.getTracks().forEach((t) => t.stop());
  scan.stream = null;
  $('#scanVideo').srcObject = null;
  scan.reader?.reset?.();
  scan.reader = null;
  $('#scanFileLabel').hidden = true;
  closeSheet($('#scanSheet'));
}

function finishScan(code) {
  const cb = scan.onCode;
  navigator.vibrate?.(60);
  stopScanner();
  cb?.(String(code).trim());
}

$('#scanClose').addEventListener('click', stopScanner);
$('#scanFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  $('#scanStatus').textContent = 'Reading barcode…';
  const code = await decodeImage(file);
  if (code) finishScan(code);
  else $('#scanStatus').textContent = 'No barcode found. Try again, closer and in better light.';
});
$('#manualCodeGo').addEventListener('click', () => {
  const code = $('#manualCode').value.trim();
  if (code) finishScan(code);
});

// ---------- list ----------
const state = { items: [], current: null, editing: null, photoBlob: null };

const qtyClass = (q) => (q === 0 ? 'out' : q <= 3 ? 'low' : '');
const meta = (i) => [[i.category, i.subclass].filter(Boolean).join(' › '), i.size, i.color].filter(Boolean).join(' · ') || 'No details';

function el(tag, props = {}, ...kids) {
  const { dataset, ...rest } = props;
  const n = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(n.dataset, dataset);
  n.append(...kids);
  return n;
}

async function renderKpis() {
  try {
    const r = await fetch('/api/reports/timeseries?days=7').then((x) => x.json());
    const t = r.totals;
    const kpi = (label, value, sub, cls = '') => {
      const d = document.createElement('div');
      d.className = `kpi ${cls}`;
      d.innerHTML = '<small></small><strong></strong><span></span>';
      d.querySelector('small').textContent = label; d.querySelector('strong').textContent = value; d.querySelector('span').textContent = sub;
      return d;
    };
    const weekOut = r.days.reduce((n, d) => n + d.units_out, 0);
    $('#kpis').replaceChildren(
      kpi('Stock items', String(t.items), 'each size & colour counts as one'),
      kpi('Units in stock', String(t.units).replace(/\B(?=(\d{3})+(?!\d))/g, ','), `${weekOut} went out in the last 7 days`),
      kpi('Running low', String(t.low_stock), 'at or below their warning level', t.low_stock ? 'warn' : ''),
      kpi('Out of stock', String(t.out_of_stock), 'need restocking', t.out_of_stock ? 'bad' : ''));
  } catch { /* stats are a bonus; the list still works */ }
}

// Live: refresh when anyone changes stock or orders.
window.addEventListener('live-change', async () => { loadItems(); await loadCategories(); if (!$('#classesSheet').hidden) renderClassTree(); });

function renderList() {
  const list = $('#list');
  list.replaceChildren();
  for (const item of state.items) {
    const thumb = el('div', { className: 'thumb' }, item.photo_url ? '' : el('span', { className: 'thumb-letter', textContent: (item.name || '?').trim().charAt(0).toUpperCase() }));
    if (item.photo_url) thumb.style.backgroundImage = `url("${item.photo_url}")`;
    const card = el('button', { className: 'card' + (item.highlight ? ` hl hl-${item.highlight}` : ''), type: 'button' },
      thumb,
      el('div', { className: 'info' }, el('div', { className: 'name', textContent: item.name }),
        el('div', { className: 'muted', textContent: meta(item) }),
        item.highlight ? el('div', { className: 'hl-note', textContent: item.highlight_note || 'Highlighted' }) : ''),
      el('span', { className: `badge ${qtyClass(item.quantity)}`, textContent: String(item.quantity) }));
    card.addEventListener('click', () => openDetail(item.id));
    const del = el('button', { type: 'button', className: 'card-del', title: 'Delete', dataset: { needs: 'delete' }, ariaLabel: `Delete ${item.name} ${[item.size, item.color].filter(Boolean).join(' ')}` });
    del.append(icon('trash'));
    del.addEventListener('click', () => deleteItem(item));
    list.append(el('li', { className: 'card-row' }, card, del));
  }
  const total = state.items.reduce((n, i) => n + i.quantity, 0);
  renderKpis();
  $('#summary').textContent = state.items.length
    ? `${state.items.length} item${state.items.length === 1 ? '' : 's'} · ${total} unit${total === 1 ? '' : 's'} in stock` : '';
  $('#empty').hidden = state.items.length > 0 || !!$('#search').value || !!$('#categoryFilter').value;
}

async function loadItems() {
  const p = new URLSearchParams();
  if ($('#search').value.trim()) p.set('q', $('#search').value.trim());
  if ($('#categoryFilter').value) {
    const [cls, sub] = $('#categoryFilter').value.split('\n');
    p.set('category', cls);
    if (sub) p.set('subclass', sub);
  }
  try {
    state.items = await api(`/api/items?${p}`);
    const marked = state.items.filter((i) => i.highlight).length;
    $('#hlFilter').hidden = !marked && !state.onlyHighlighted;
    $('#hlFilter').textContent = `Highlighted (${marked})`;
    if (state.onlyHighlighted) state.items = state.items.filter((i) => i.highlight);
    renderList();
  } catch (e) { toast(e.message); }
}

// ---------- classes / subclasses ----------
state.classes = [];
async function loadCategories() {
  try {
    state.classes = await api('/api/classes');
    const sel = $('#categoryFilter'), keep = sel.value;
    sel.replaceChildren(el('option', { value: '', textContent: 'All classes' }),
      ...state.classes.flatMap((c) => [
        el('option', { value: c.name, textContent: c.name }),
        ...c.children.map((s) => el('option', { value: `${c.name}\n${s.name}`, textContent: `   › ${s.name}` })),
      ]));
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : '';
    renderClassTree();
  } catch { /* non-critical */ }
}

// Type-ahead lists: classes, the chosen class's subclasses, and names/sizes/colours already used.
const NEW = '\u0000new';
const COMMON_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'Free size'];
const used = (k) => state.items.map((i) => i[k]);
const subclassesOf = (cls) => state.classes.find((x) => x.name.toLowerCase() === String(cls).trim().toLowerCase())?.children.map((x) => x.name) ?? [];
autocomplete($('#category'), () => state.classes.map((x) => x.name));
autocomplete($('#subclass'), () => ($('#category').value.trim() ? subclassesOf($('#category').value) : used('subclass')));
autocomplete($('#name'), () => used('name'));
const vrowAutocomplete = (row) => {
  autocomplete(row.querySelector('.v-size'), () => [...COMMON_SIZES, ...used('size')]);
  autocomplete(row.querySelector('.v-color'), () => used('color'));
};
function fillClassSelects(cls = '', sub = '') {
  $('#category').value = cls;
  $('#subclass').value = sub;
}
$('#category').addEventListener('change', () => {
  // A different class: clear a subclass that does not belong to it.
  const s = $('#subclass').value.trim().toLowerCase();
  if (s && !subclassesOf($('#category').value).some((x) => x.toLowerCase() === s)) $('#subclass').value = '';
});
async function addClass(name, parentId = null) {
  state.classes = await api('/api/classes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent_id: parentId }) });
  loadCategories();
}

function renderClassTree() {
  const call = async (url, method, body) => {
    showError($('#classesError'), '');
    try {
      state.classes = await api(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      refresh();
    } catch (e) { showError($('#classesError'), e.message); }
  };
  const row = (node, parent) => {
    const rename = el('button', { type: 'button', className: 'btn ghost', textContent: 'Rename' });
    rename.addEventListener('click', () => { const n = prompt('New name:', node.name)?.trim(); if (n && n !== node.name) call(`/api/classes/${node.id}`, 'PATCH', { name: n }); });
    const del = el('button', { type: 'button', className: 'btn ghost danger-text', textContent: 'Delete', dataset: { needs: 'delete' } });
    del.addEventListener('click', () => { if (confirm(`Delete "${node.name}"${parent ? '' : ' and its subclasses'}?`)) call(`/api/classes/${node.id}`, 'DELETE'); });
    const btns = [rename, del];
    if (!parent) {
      const add = el('button', { type: 'button', className: 'btn ghost', textContent: '+ Subclass' });
      add.addEventListener('click', () => { const n = prompt(`New subclass under ${node.name}:`)?.trim(); if (n) call('/api/classes', 'POST', { name: n, parent_id: node.id }); });
      btns.unshift(add);
    }
    return el('div', { className: 'class-row' + (parent ? ' sub' : '') },
      el('span', { className: 'class-name' }, parent ? '› ' : '', el('strong', { textContent: node.name }),
        el('span', { className: 'muted', textContent: ` ${node.items} item${node.items === 1 ? '' : 's'}` })),
      el('span', { className: 'class-btns' }, ...btns));
  };
  $('#classTree').replaceChildren(...(state.classes.length ? state.classes.map((c) => el('li', {}, row(c), ...c.children.map((s) => row(s, c))))
    : [el('li', { className: 'muted', textContent: 'No classes yet. Add one above.' })]));
}
$('#classesBtn').addEventListener('click', () => { renderClassTree(); openSheet($('#classesSheet')); });
$('#newClassForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const n = $('#newClassName').value.trim();
  if (!n) return;
  showError($('#classesError'), '');
  try { await addClass(n); $('#newClassName').value = ''; } catch (err) { showError($('#classesError'), err.message); }
});

const refresh = () => Promise.all([loadItems(), loadCategories()]);
$('#search').addEventListener('input', debounce(loadItems, 250));
$('#categoryFilter').addEventListener('change', loadItems);

// ---------- add / edit form ----------
function setPhotoPreview(src) {
  const img = $('#photoPreview');
  if (src) { img.src = src; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
}

function addVrow(size = '', color = '', qty = 1) {
  const s = el('input', { placeholder: 'M', maxLength: 40, value: size, ariaLabel: 'Size', className: 'v-size' });
  const c = el('input', { placeholder: 'Black', maxLength: 40, value: color, ariaLabel: 'Colour', className: 'v-color' });
  const q = el('input', { type: 'number', min: 0, step: 1, inputMode: 'numeric', value: qty, ariaLabel: 'Quantity', className: 'v-qty' });
  const x = el('button', { type: 'button', className: 'btn ghost v-del', ariaLabel: 'Remove this line' }, icon('x'));
  const row = el('div', { className: 'vrow' }, s, c, q, x);
  x.addEventListener('click', () => { if ($('#vrows').children.length > 1) row.remove(); else { s.value = ''; c.value = ''; q.value = 1; } });
  $('#vrows').append(row);
  vrowAutocomplete(row);
  return s;
}
$('#addVrow').addEventListener('click', () => {
  const last = [...$('#vrows').children].at(-1);
  // Keep the colour of the line above: adding M then L in the same colour is the common case.
  addVrow('', last?.querySelector('.v-color').value ?? '', 1).focus();
});

function openForm(item = null, prefill = {}) {
  state.editing = item;
  state.photoBlob = null;
  state.formRef = newRef();
  state.productId = prefill.product_id ?? null; // set when adding a size/colour to an existing product
  $('#form').reset();
  showError($('#formError'), '');
  $('#barcodeNotice').hidden = true;
  $('#formTitle').textContent = item ? 'Edit item' : state.productId ? 'Add size / colour' : 'New item';
  // New item: size/colour lines with their own quantity. Editing: one size/colour; quantity changes
  // go through stock adjustments so history stays accurate.
  $('#qtyField').hidden = true;
  $('#variantBuilder').hidden = !!item;
  $('#singleVariant').hidden = !item;
  $('#vrows').replaceChildren();
  if (!item) addVrow(prefill.size ?? '', prefill.color ?? '', prefill.quantity ?? 1);
  const v = { name: '', category: '', subclass: '', size: '', color: '', sku: '', barcode: '', notes: '', quantity: 1, ...(item ?? {}), ...prefill };
  for (const k of ['name', 'size', 'color', 'sku', 'barcode', 'notes', 'quantity']) $('#' + k).value = v[k] ?? '';
  fillClassSelects(v.category ?? '', v.subclass ?? '');
  for (const c of ['NPR', 'USD', 'INR']) $('#price_' + c).value = (item ?? prefill)?.prices?.[c] ?? '';
  $('#active').checked = item ? item.active !== false : true;
  $('#cost').value = (item ?? prefill)?.cost ?? '';
  setPhotoPreview(item?.photo_url ?? null);
  openSheet($('#formSheet'));
}

async function onPhotoChosen(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await usePhoto(file);
}
async function usePhoto(file) {
  state.photoBlob = await shrinkImage(file);
  setPhotoPreview(URL.createObjectURL(state.photoBlob));
  // If the photo shows a barcode and the field is empty, fill it in automatically.
  if (!$('#barcode').value.trim()) {
    const code = await decodeImage(file);
    if (code) { $('#barcode').value = code; toast('Barcode detected from photo'); checkBarcode(); }
  }
}
$('#photoCamera').addEventListener('change', onPhotoChosen);
// On a PC the file input cannot open the webcam, so open our own camera window instead.
$('#photoCamera').closest('label').addEventListener('click', async (e) => {
  if (!useLiveCamera()) return;
  e.preventDefault();
  const blob = await takePhoto();
  if (blob) await usePhoto(blob);
});
$('#photoPick').addEventListener('change', onPhotoChosen);

async function checkBarcode() {
  const code = $('#barcode').value.trim();
  const notice = $('#barcodeNotice');
  notice.hidden = true;
  if (!code) return;
  try {
    const found = await api(`/api/items/barcode/${encodeURIComponent(code)}`);
    if (state.editing?.id === found.id) return;
    notice.replaceChildren(`This barcode is already used by "${found.name}". `,
      el('button', { type: 'button', textContent: 'Open it' }));
    notice.querySelector('button').addEventListener('click', () => { closeSheet($('#formSheet')); openDetail(found.id); });
    notice.hidden = false;
  } catch { /* 404 = barcode is free */ }
}
$('#barcode').addEventListener('change', checkBarcode);

$('#formScanBtn').addEventListener('click', () =>
  startScanner((code) => { $('#barcode').value = code; checkBarcode(); }));

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#name').value.trim();
  if (!name) { showError($('#formError'), 'Please enter a name.'); $('#name').focus(); return; }

  const fd = new FormData();
  for (const k of ['name', 'category', 'subclass', 'size', 'color', 'sku', 'barcode', 'notes']) fd.append(k, $('#' + k).value.trim());
  if (!state.editing) { fd.append('quantity', $('#quantity').value || '0'); fd.append('client_ref', state.formRef); }
  fd.append('prices', JSON.stringify(Object.fromEntries(['NPR', 'USD', 'INR'].map((c) => [c, $('#price_' + c).value.trim() === '' ? null : $('#price_' + c).value]))));
  fd.append('active', $('#active').checked ? 'true' : 'false');
  if (document.body.dataset.role === 'admin') fd.append('cost', $('#cost').value.trim());
  if (state.photoBlob) fd.append('photo', state.photoBlob, 'photo.jpg');
  if (!state.editing && state.productId) fd.append('product_id', String(state.productId));

  const btn = $('#saveBtn');
  btn.disabled = true;
  showError($('#formError'), '');
  try {
    if (state.editing) {
      const updated = await api(`/api/items/${state.editing.id}`, { method: 'PATCH', body: fd });
      closeSheet($('#formSheet'));
      toast('Saved');
      await refresh();
      if (!$('#detailSheet').hidden) renderDetail(await api(`/api/items/${updated.id}`));
    } else {
      // One item per size/colour line, all under the same product.
      const lines = [...$('#vrows').children].map((r) => ({
        size: r.querySelector('.v-size').value.trim(), color: r.querySelector('.v-color').value.trim(), qty: r.querySelector('.v-qty').value.trim(),
      }));
      const filled = lines.filter((l, i) => l.size || l.color || i === 0);
      for (const l of filled) {
        if (l.qty !== '' && !(Number.isInteger(Number(l.qty)) && Number(l.qty) >= 0)) throw new Error('Quantity must be a whole number, 0 or more.');
      }
      const seen = new Set();
      for (const l of filled) {
        const k = `${l.size.toLowerCase()}|${l.color.toLowerCase()}`;
        if (seen.has(k)) throw new Error(`"${[l.size, l.color].filter(Boolean).join(' / ') || 'Standard'}" is listed twice.`);
        seen.add(k);
      }
      if (filled.length > 1 && $('#barcode').value.trim()) throw new Error('A barcode belongs to one size/colour. Clear the barcode here and add it on that size later.');
      let productId = state.productId, first = null;
      for (const [i, l] of filled.entries()) {
        fd.set('size', l.size); fd.set('color', l.color); fd.set('quantity', l.qty || '0');
        fd.set('client_ref', `${state.formRef}-${i}`);
        if (productId) fd.set('product_id', String(productId));
        const created = await api('/api/items', { method: 'POST', body: fd }, { retries: 2 });
        productId = productId ?? created.product_id;
        first = first ?? created;
      }
      closeSheet($('#formSheet'));
      toast(filled.length > 1 ? `${filled.length} sizes / colours added` : 'Item added');
      await refresh();
      loadCategories();
      if (!$('#detailSheet').hidden && first) openDetail(first.id);
    }
  } catch (err) {
    showError($('#formError'), err.message);
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll('[data-close]').forEach((b) =>
  b.addEventListener('click', () => closeSheet(b.closest('.sheet'))));

$('#addBtn').addEventListener('click', () => openForm());

// ---------- detail ----------
function renderDetail(item) {
  state.current = item;
  renderHighlight(item);
  renderGallery(item);
  $('#detailName').textContent = item.name;
  const priceText = Object.entries(item.prices ?? {}).map(([c, v]) => `${c} ${v}`).join(', ');
  $('#detailMeta').textContent = [meta(item), item.sku && `SKU ${item.sku}`, item.barcode && `Barcode ${item.barcode}`,
    priceText ? `Price ${priceText}` : 'Not for sale online', item.active === false ? 'Hidden from shop' : null]
    .filter(Boolean).join(' · ');
  $('#detailQty').textContent = item.quantity;
  const img = $('#detailPhoto');
  img.hidden = !item.photo_url;
  if (item.photo_url) img.src = item.photo_url;
  $('#detailNoPhoto').hidden = !!item.photo_url;
  // All sizes/colours of this product.
  const vs = item.variants ?? [];
  $('#variants').replaceChildren(...vs.map((v) => {
    const label = [v.size, v.color].filter(Boolean).join(' · ') || 'Standard';
    const b = el('button', { type: 'button', className: 'variant' + (v.id === item.id ? ' current' : '') },
      el('span', { textContent: label }),
      el('span', { className: `badge ${v.quantity === 0 ? 'out' : v.quantity <= 3 ? 'low' : ''}`, textContent: String(v.quantity) }));
    if (v.id !== item.id) b.addEventListener('click', () => openDetail(v.id));
    return el('li', {}, b);
  }));
  $('#deleteProductBtn').hidden = vs.length < 2;
  $('#deleteProductBtn').textContent = `Delete whole product (all ${vs.length} sizes / colours)`;
  $('#history').replaceChildren(...(item.movements ?? []).map((m) =>
    el('li', {},
      el('span', { textContent: m.reason || (m.delta > 0 ? 'Stock added' : 'Stock removed') }),
      el('span', {},
        el('span', { className: m.delta > 0 ? 'plus' : 'minus', textContent: (m.delta > 0 ? '+' : '') + m.delta }),
        ' ', el('span', { className: 'muted', textContent: new Date(m.created_at).toLocaleString() })))));
}

async function openDetail(id) {
  showError($('#detailError'), '');
  $('#adjustAmount').value = ''; $('#adjustReason').value = '';
  try {
    renderDetail(await api(`/api/items/${id}`));
    openSheet($('#detailSheet'));
  } catch (e) { toast(e.message); }
}

async function adjust(delta, reason = '') {
  showError($('#detailError'), '');
  try {
    await api(`/api/items/${state.current.id}/adjust`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delta, reason, client_ref: newRef() }),
    }, { retries: 2 });
    renderDetail(await api(`/api/items/${state.current.id}`));
    loadItems();
  } catch (e) { showError($('#detailError'), e.message); }
}

// ---------- low-stock banner (once a day, can be closed) ----------
async function lowBanner() {
  const today = new Date().toISOString().slice(0, 10);
  if (localStorage.getItem('low-banner-closed') === today) return;
  let list;
  try { list = await api('/api/store/reorder'); } catch { return; }
  const b = $('#lowBanner');
  b.hidden = !list.length;
  if (!list.length) return;
  const out = list.filter((x) => x.quantity <= 0).length;
  const close = el('button', { type: 'button', className: 'btn ghost', textContent: 'Hide for today' });
  close.addEventListener('click', () => { localStorage.setItem('low-banner-closed', today); b.hidden = true; });
  b.replaceChildren(el('span', {}, el('strong', { textContent: `${list.length} item${list.length === 1 ? '' : 's'} to reorder` }),
    ` (${out} out of stock, ${list.length - out} running low). `, el('a', { href: '/reports.html#reorder', textContent: 'See the reorder list' })), close);
}
lowBanner();
window.addEventListener('live-change', lowBanner);

// ---------- bulk edit ----------
const bulkPicked = new Set();
const bulkLabel = { price_percent: 'Percent (use -10 to lower)', price_set: 'New price NPR', reorder_level: 'Warn when stock is at or below', cost_set: 'Cost price NPR' };
function bulkMode() {
  const a = $('#bulkAction').value;
  $('#bulkMoveRow').hidden = a !== 'move';
  $('#bulkValueRow').hidden = a === 'move' || a.startsWith('online');
  if (bulkLabel[a]) $('#bulkValueLabel').firstChild.textContent = bulkLabel[a] + ' ';
}
function renderBulk() {
  $('#bulkList').replaceChildren(...state.items.map((i) => {
    const box = el('input', { type: 'checkbox', checked: bulkPicked.has(i.id) });
    box.addEventListener('change', () => { box.checked ? bulkPicked.add(i.id) : bulkPicked.delete(i.id); bulkCount(); });
    return el('li', { className: 'lb-row' }, box, el('span', { className: 'lb-name' }, el('strong', { textContent: i.name }),
      el('small', { className: 'muted', textContent: [meta(i), i.prices?.NPR != null ? `Rs ${i.prices.NPR}` : 'no price'].filter(Boolean).join(' · ') })), el('span'));
  }));
  bulkCount();
}
const bulkCount = () => { $('#bulkCount').textContent = `${bulkPicked.size} of ${state.items.length} items ticked`; };
$('#bulkBtn').addEventListener('click', () => {
  bulkPicked.clear(); for (const i of state.items) bulkPicked.add(i.id);
  showError($('#bulkError'), ''); bulkMode(); renderBulk(); openSheet($('#bulkSheet'));
});
$('#bulkAction').addEventListener('change', bulkMode);
$('#bulkAll').addEventListener('click', () => { for (const i of state.items) bulkPicked.add(i.id); renderBulk(); });
$('#bulkNone').addEventListener('click', () => { bulkPicked.clear(); renderBulk(); });
autocomplete($('#bulkClass'), () => state.classes.map((c) => c.name));
autocomplete($('#bulkSub'), () => (state.classes.find((c) => c.name.toLowerCase() === $('#bulkClass').value.trim().toLowerCase())?.children ?? []).map((s) => s.name));
$('#bulkApply').addEventListener('click', async () => {
  showError($('#bulkError'), '');
  let action = $('#bulkAction').value, value = $('#bulkValue').value.trim();
  if (!bulkPicked.size) return showError($('#bulkError'), 'Tick at least one item.');
  if (action === 'move') { value = { category: $('#bulkClass').value.trim(), subclass: $('#bulkSub').value.trim() }; if (!value.category) return showError($('#bulkError'), 'Type a class.'); }
  else if (action.startsWith('online')) { value = action === 'online_on'; action = 'online'; }
  else if (value === '' && action !== 'cost_set') return showError($('#bulkError'), 'Type a number.');
  const what = $('#bulkAction').selectedOptions[0].textContent;
  if (!confirm(`${what}${typeof value === 'object' ? `: ${value.category}${value.subclass ? ' > ' + value.subclass : ''}` : typeof value === 'string' ? `: ${value}` : ''} for ${bulkPicked.size} items?`)) return;
  try {
    const r = await api('/api/items/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [...bulkPicked], action, value }) });
    toast(`Done: ${r.changed} items changed`);
    closeSheet($('#bulkSheet')); loadItems(); loadCategories();
  } catch (e) { showError($('#bulkError'), e.message); }
});

// ---------- extra photos ----------
function renderGallery(item) {
  const all = [...(item.photo_url ? [{ id: null, url: item.photo_url }] : []), ...(item.photos ?? [])];
  $('#gallery').hidden = all.length < 2 && !(item.photos ?? []).length;
  $('#gallery').replaceChildren(...all.map((p) => {
    const img = el('button', { type: 'button', className: 'gal-thumb' + (p.id === null ? ' main' : ''), ariaLabel: p.id === null ? 'Main photo' : 'Show this photo' });
    img.style.backgroundImage = `url("${p.url}")`;
    img.addEventListener('click', () => { $('#detailPhoto').src = p.url; $('#detailPhoto').hidden = false; $('#detailNoPhoto').hidden = true; });
    const tools = p.id === null ? el('small', { className: 'muted', textContent: 'Main' }) : el('span', { className: 'gal-tools', dataset: { needs: 'edit_items' } },
      ...[['Make main', async () => { await api(`/api/items/${item.id}/photos/${p.id}/main`, { method: 'POST' }); }],
        ['Remove', async () => { if (!confirm('Remove this photo?')) return false; await api(`/api/items/${item.id}/photos/${p.id}`, { method: 'DELETE' }); }]].map(([t, fn]) => {
        const b = el('button', { type: 'button', className: 'btn ghost', textContent: t });
        b.addEventListener('click', async () => { try { if ((await fn()) !== false) { renderDetail(await api(`/api/items/${item.id}`)); loadItems(); } } catch (e) { toast(e.message); } });
        return b;
      }));
    return el('div', { className: 'gal-item' }, img, tools);
  }));
}
async function addPhotos(files) {
  let n = 0;
  for (const f of files) {
    const fd = new FormData();
    fd.append('photo', await shrinkImage(f), 'photo.jpg');
    try { await api(`/api/items/${state.current.id}/photos`, { method: 'POST', body: fd }); n++; } catch (e) { toast(e.message); break; }
  }
  if (n) { toast(`${n} photo${n === 1 ? '' : 's'} added`); renderDetail(await api(`/api/items/${state.current.id}`)); loadItems(); }
}
$('#galPick').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; if (f.length) addPhotos(f); });
$('#galCamera').addEventListener('click', async () => {
  if (useLiveCamera()) { const blob = await takePhoto(); if (blob) addPhotos([blob]); return; }
  const inp = el('input', { type: 'file', accept: 'image/*' }); inp.setAttribute('capture', 'environment');
  inp.addEventListener('change', () => { if (inp.files[0]) addPhotos([inp.files[0]]); });
  inp.click();
});

// ---------- highlighter ----------
let hlColor = 'yellow';
function paintColors() { document.querySelectorAll('.hl-dot').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.color === hlColor))); }
function renderHighlight(item) {
  hlColor = item.highlight || 'yellow';
  paintColors();
  $('#hlNote').value = item.highlight_note || '';
  $('#hlNow').hidden = !item.highlight;
  $('#hlNow').className = `hl-now hl-${item.highlight}`;
  $('#hlNow').textContent = item.highlight ? `${item.highlight_note || 'Highlighted'}  (by ${item.highlight_by_name || 'someone'}, ${new Date(item.highlight_at).toLocaleString()})` : '';
  $('#hlSave').textContent = item.highlight ? 'Save highlight' : 'Highlight';
  $('#hlRemove').hidden = !item.highlight;
}
document.querySelectorAll('.hl-dot').forEach((b) => b.addEventListener('click', () => { hlColor = b.dataset.color; paintColors(); }));
$('#hlSave').addEventListener('click', async () => {
  try {
    renderDetail(await api(`/api/items/${state.current.id}/highlight`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ color: hlColor, note: $('#hlNote').value.trim() }) }));
    toast('Highlighted for everyone'); loadItems();
  } catch (e) { showError($('#detailError'), e.message); }
});
$('#hlRemove').addEventListener('click', async () => {
  try {
    renderDetail(await api(`/api/items/${state.current.id}/highlight`, { method: 'DELETE' }));
    toast('Highlight removed'); loadItems();
  } catch (e) { showError($('#detailError'), e.message); }
});
state.onlyHighlighted = false;
$('#hlFilter').addEventListener('click', () => {
  state.onlyHighlighted = !state.onlyHighlighted;
  $('#hlFilter').setAttribute('aria-pressed', String(state.onlyHighlighted));
  loadItems();
});

$('#plusBtn').addEventListener('click', () => adjust(1));
$('#minusBtn').addEventListener('click', () => adjust(-1));
$('#applyAdjust').addEventListener('click', async () => {
  const n = Number($('#adjustAmount').value);
  if (!Number.isInteger(n) || n === 0) { showError($('#detailError'), 'Enter a whole number like 5 or -2.'); return; }
  await adjust(n, $('#adjustReason').value.trim());
  $('#adjustAmount').value = ''; $('#adjustReason').value = '';
});
$('#editBtn').addEventListener('click', () => openForm(state.current));
$('#addVariantBtn').addEventListener('click', () => {
  const c = state.current;
  openForm(null, { name: c.name, category: c.category, subclass: c.subclass, cost: c.cost, prices: c.prices, notes: c.notes, product_id: c.product_id, quantity: 1 });
  $('#vrows .v-size').focus();
});
$('#deleteProductBtn').addEventListener('click', async () => {
  const c = state.current;
  const n = (c.variants ?? []).length;
  if (!confirm(`Delete "${c.name}" completely: all ${n} sizes / colours and their stock history? This cannot be undone.`)) return;
  try {
    await api(`/api/products/${c.product_id}`, { method: 'DELETE' });
    closeSheet($('#detailSheet'));
    toast('Product deleted');
    refresh();
  } catch (e) { showError($('#detailError'), e.message); }
});
async function deleteItem(c) {
  const label = [c.size, c.color].filter(Boolean).join(' / ');
  if (!confirm(`Delete "${c.name}${label ? ` (${label})` : ''}"? This cannot be undone.`)) return;
  try {
    await api(`/api/items/${c.id}`, { method: 'DELETE' });
    if (!$('#detailSheet').hidden) closeSheet($('#detailSheet'));
    toast('Deleted');
    refresh();
  } catch (e) { toast(e.message); }
}
$('#deleteBtn').addEventListener('click', () => deleteItem(state.current));

// ---------- top-level scan: find an item by barcode, or start a new one ----------
$('#scanBtn').addEventListener('click', () =>
  startScanner(async (code) => {
    try {
      const item = await api(`/api/items/barcode/${encodeURIComponent(code)}`);
      openDetail(item.id);
    } catch (e) {
      if (e.status === 404) {
        toast('New barcode: add the item details');
        openForm(null, { barcode: code });
      } else toast(e.message);
    }
  }));

// ---------- sign out ----------
$('#signOutBtn').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login.html';
});

// ---------- boot ----------
refresh();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
