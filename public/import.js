// Import a stock list from Excel / CSV / a pasted table, with or without photos.
import { $, el, api, toast, showError, shrinkImage } from '/common.js';

const PROMPT = `Turn my stock list into a table for my stock app. Use exactly these 16 columns, in this order, with this header row:

Name,Class,Subclass,Size,Colour,Quantity,Price NPR,Cost NPR,Price USD,Price INR,SKU,Barcode,Low stock level,In shop,Notes,Photo

Rules:
- One row per size + colour combination. Example: a hoodie in M and L, each in Black and White = 4 rows.
- Every size/colour of the same product must have exactly the same Name (same spelling and capitals). Put size and colour in their own columns, never in the Name.
- Name is required. Class is the main group (Clothing, Accessories, Toys...). Subclass is the type inside it (Hoodies, T-shirts, Caps...).
- Size: short form (XS, S, M, L, XL, XXL, or Free size). Colour: a simple colour name (Black, White, Navy...).
- Quantity: whole number. 0 if out of stock. Leave blank if not given.
- Prices: plain numbers only. No "Rs", no currency signs, no commas (write 3500, not Rs 3,500). Leave blank if not sold in that currency.
- Cost NPR: what we paid for ONE piece (the buying / purchase / wholesale price), plain number. Price NPR is what we sell it for. If my list only gives a total paid for several pieces, divide by the number of pieces. Leave blank if not given.
- Low stock level: whole number for the "running low" warning, or blank.
- In shop: yes or no (yes if not stated).
- Photo: only if I give you photo file names; write the exact file name (e.g. hoodie-black.jpg). Otherwise blank.
- SKU, Barcode, Notes: copy them if they are in my list. Never make up SKUs, barcodes, prices or quantities. Leave a cell blank if you don't know it.
- If something in my list is unclear, still make the table, then list the unclear rows after it.

Reply with the table as CSV inside one code block (header row first). If a cell contains a comma, put it in double quotes. (I will paste it into my stock app, or into Google Sheets / Excel.)

My list:
`;
$('#promptText').textContent = PROMPT;

const sheet = $('#importSheet');
const state = { file: null, photos: [] };
const isAdmin = () => document.body.dataset.role === 'admin';

function reset() {
  state.file = null; state.photos = [];
  $('#importFile').value = ''; $('#importPhotos').value = ''; $('#importText').value = ''; $('#importUrl').value = '';
  $('#importFileName').textContent = ''; $('#importPhotoCount').textContent = '';
  $('#importResult').hidden = true;
  showError($('#importError'), '');
}
$('#importBtn').addEventListener('click', () => {
  reset();
  sheet.hidden = false; sheet.scrollTop = 0; document.body.style.overflow = 'hidden';
});
$('#copyPrompt').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(PROMPT); toast('Prompt copied: paste it into Claude'); }
  catch { $('.prompt-box').open = true; toast('Select the prompt below and copy it'); }
});
$('#importFile').addEventListener('change', (e) => {
  state.file = e.target.files[0] ?? null;
  $('#importFileName').textContent = state.file ? `Selected: ${state.file.name}` : '';
  if (state.file) { $('#importText').value = ''; $('#importUrl').value = ''; }
  $('#importResult').hidden = true;
});
$('#importText').addEventListener('input', () => {
  if ($('#importText').value.trim()) { clearFile(); $('#importUrl').value = ''; }
  $('#importResult').hidden = true;
});
function clearFile() { if (state.file) { state.file = null; $('#importFile').value = ''; $('#importFileName').textContent = ''; } }
$('#importUrl').addEventListener('input', () => {
  if ($('#importUrl').value.trim()) { clearFile(); $('#importText').value = ''; }
  $('#importResult').hidden = true;
});
$('#importPhotos').addEventListener('change', (e) => {
  state.photos = [...e.target.files];
  $('#importPhotoCount').textContent = state.photos.length ? `${state.photos.length} photo${state.photos.length > 1 ? 's' : ''} selected` : '';
  $('#importResult').hidden = true;
});

async function body(dry) {
  const fd = new FormData();
  if (state.file) fd.append('file', state.file, state.file.name);
  else if ($('#importUrl').value.trim()) fd.append('sheet_url', $('#importUrl').value.trim());
  else {
    // Claude replies inside a code block: drop the ``` fences if they were pasted too.
    fd.append('text', $('#importText').value.replace(/^\s*```[a-z]*\s*$/gim, '').trim());
  }
  if (dry) { fd.append('dry', '1'); fd.append('photo_names', JSON.stringify(state.photos.map((p) => p.name))); }
  else {
    let total = 0;
    for (const p of state.photos) {
      const small = await shrinkImage(p, 1200, 0.8);
      total += small.size;
      fd.append('photos', small, p.name);
    }
    if (total > 45 * 1024 * 1024) throw new Error('Too many photos for one go. Import in two parts: the rows already added are skipped, so split the sheet and choose fewer photos each time.');
  }
  return fd;
}

const STATUS = { new: 'Will be added', exists: 'Already in stock', error: 'Problem' };
function show({ summary, rows }, done) {
  $('#importResult').hidden = false;
  const bits = done
    ? [`Added ${summary.added} item${summary.added === 1 ? '' : 's'}`]
    : [`${summary.new} to add`];
  if (summary.photos) bits.push(`${summary.photos} with photo`);
  if (summary.exists) bits.push(`${summary.exists} already in stock (skipped)`);
  if (summary.errors) bits.push(`${summary.errors} with problems (skipped; fix them and import again)`);
  $('#importSummary').textContent = bits.join(' · ');
  $('#importCostHead').hidden = !isAdmin();
  $('#importRows').replaceChildren(...rows.map((r) => el('tr', { className: `st-${r.status}` },
    el('td', { textContent: r.row }), el('td', { textContent: r.name }), el('td', { textContent: r.size }), el('td', { textContent: r.color }),
    el('td', { textContent: r.status === 'error' ? '' : r.quantity }), el('td', { textContent: r.price }), ...(isAdmin() ? [el('td', { textContent: r.cost ?? '' })] : []), el('td', { textContent: r.photo }),
    el('td', { className: 'msg', textContent: done && r.status === 'new' ? 'Added' : r.message || STATUS[r.status] }))));
  const go = $('#importGo');
  go.hidden = done || summary.new === 0;
  go.textContent = `Add ${summary.new} item${summary.new === 1 ? '' : 's'} to stock`;
}

async function run(dry) {
  showError($('#importError'), '');
  if (!state.file && !$('#importText').value.trim() && !$('#importUrl').value.trim()) { showError($('#importError'), 'Choose a file, paste a Google Sheets link, or paste the table first.'); return; }
  const btn = dry ? $('#importPreview') : $('#importGo');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = dry ? 'Checking…' : 'Adding…';
  try {
    const res = await api('/api/import', { method: 'POST', body: await body(dry) });
    show(res, !dry);
    if (!dry) toast(`Added ${res.summary.added} item${res.summary.added === 1 ? '' : 's'}`);
    $('#importResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    showError($('#importError'), e.message);
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
}
$('#importPreview').addEventListener('click', () => run(true));
$('#importGo').addEventListener('click', () => run(false));
