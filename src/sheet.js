// Reads a stock spreadsheet: Excel .xlsx (including pictures placed on or in cells), CSV, or a pasted table.
// No dependencies: an .xlsx file is a zip of XML parts.
import zlib from 'node:zlib';
import path from 'node:path';
import { HttpError } from './http.js';

const MAX_PART = 64 * 1024 * 1024; // refuse zip bombs

/** Minimal zip reader: returns Map(name -> () => Buffer). */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new HttpError(400, 'That file is not a valid Excel (.xlsx) file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new HttpError(400, 'That Excel file looks damaged');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    files.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_PART });
      throw new HttpError(400, 'That Excel file uses an unsupported compression');
    });
  }
  return files;
}

const decode = (s) => s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-f]+|#\d+);/gi, (_, e) => {
  const k = e.toLowerCase();
  if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'quot') return '"'; if (k === 'apos') return "'"; if (k === 'amp') return '&';
  return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
});
const texts = (xml) => [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => decode(m[1])).join('');
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

/** "AB12" -> [col index 0-based, row number 1-based] */
function ref(r) {
  const m = /^([A-Z]+)(\d+)$/.exec(r ?? '');
  if (!m) return null;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64);
  return [c - 1, Number(m[2])];
}

function rels(files, partPath) {
  const relPath = path.posix.join(path.posix.dirname(partPath), '_rels', path.posix.basename(partPath) + '.rels');
  const out = new Map();
  const get = files.get(relPath);
  if (!get) return out;
  for (const m of get().toString('utf8').matchAll(/<Relationship\b[^>]*>/g)) {
    const target = attr(m[0], 'Target');
    const full = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(partPath), target));
    out.set(attr(m[0], 'Id'), full);
  }
  return out;
}

/** Excel -> { rows: string[][] (row 1 at index 0), images: Map(rowNumber -> Buffer) } from the first sheet. */
export function readXlsx(buf) {
  const files = unzip(buf);
  const read = (n) => files.get(n)?.().toString('utf8');
  const wb = read('xl/workbook.xml');
  if (!wb) throw new HttpError(400, 'That file is not an Excel workbook');
  const firstSheet = wb.match(/<sheet\b[^>]*>/)?.[0];
  const sheetPath = rels(files, 'xl/workbook.xml').get(attr(firstSheet ?? '', 'r:id')) ?? 'xl/worksheets/sheet1.xml';
  const shared = [...(read('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const xml = read(sheetPath) ?? '';

  // Pictures "placed in cell" (newer Excel): cell vm="N" -> rich value -> image.
  const rvImages = [];
  const rv = read('xl/richData/rdrichvalue.xml');
  if (rv) {
    const relXml = read('xl/richData/richValueRel.xml') ?? '';
    const relIds = [...relXml.matchAll(/<rel\b[^>]*>/g)].map((m) => attr(m[0], 'r:id'));
    const relMap = rels(files, 'xl/richData/richValueRel.xml');
    for (const m of rv.matchAll(/<rv\b[^>]*>([\s\S]*?)<\/rv>/g)) {
      const first = m[1].match(/<v[^>]*>([^<]*)<\/v>/)?.[1];
      rvImages.push(relMap.get(relIds[Number(first)]) ?? null);
    }
  }

  const rows = [];
  const images = new Map();
  for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g)) {
    for (const cm of (rm[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const pos = ref(attr(cm[0], 'r'));
      if (!pos) continue;
      const [col, rowNo] = pos;
      const t = attr(cm[0].slice(0, cm[0].indexOf('>') + 1), 't');
      const body = cm[2] ?? '';
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let val = '';
      if (t === 's') val = shared[Number(v)] ?? '';
      else if (t === 'inlineStr') val = texts(body);
      else if (t === 'b') val = v === '1' ? 'yes' : 'no';
      else if (t === 'e') val = '';
      else if (v !== undefined) val = decode(v);
      const vm = attr(cm[0].slice(0, cm[0].indexOf('>') + 1), 'vm');
      if (vm && rvImages[Number(vm) - 1] && !images.has(rowNo)) {
        const img = files.get(rvImages[Number(vm) - 1]);
        if (img) images.set(rowNo, img());
      }
      (rows[rowNo - 1] ??= [])[col] = val;
    }
  }

  // Pictures floating over cells: the row of their top-left corner.
  const drawRel = xml.match(/<drawing\b[^>]*>/)?.[0];
  if (drawRel) {
    const drawPath = rels(files, sheetPath).get(attr(drawRel, 'r:id'));
    const dxml = drawPath && read(drawPath);
    if (dxml) {
      const media = rels(files, drawPath);
      for (const am of dxml.matchAll(/<(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)>/g)) {
        const rowIdx = am[0].match(/<(?:\w+:)?from>[\s\S]*?<(?:\w+:)?row>(\d+)</)?.[1];
        const emb = am[0].match(/<a:blip\b[^>]*r:embed="([^"]+)"/)?.[1];
        const file = emb && files.get(media.get(emb));
        if (rowIdx !== undefined && file && !images.has(Number(rowIdx) + 1)) images.set(Number(rowIdx) + 1, file());
      }
    }
  }
  return { rows: Array.from(rows, (r) => Array.from(r ?? [], (c) => c ?? '')), images };
}

/** CSV or a table pasted from Excel/Sheets (tabs). Handles quotes and line breaks inside quotes. */
export function readDelimited(text) {
  text = text.replace(/^\ufeff/, '');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const count = (ch) => firstLine.split(ch).length - 1;
  const delim = count('\t') > 0 ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return { rows, images: new Map() };
}

export function imageExt(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return '.png';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (b.toString('ascii', 4, 8) === 'ftyp') return '.heic';
  return null; // EMF/WMF/GIF etc. are not kept
}

// Column headings people actually use, mapped to our fields.
const ALIASES = {
  name: ['name', 'product', 'productname', 'item', 'itemname', 'title'],
  category: ['class', 'category', 'type', 'categorytype', 'producttype', 'mainclass', 'department'],
  subclass: ['subclass', 'subcategory', 'subtype', 'subgroup', 'group'],
  size: ['size', 'sizes'],
  color: ['colour', 'color', 'colours', 'colors'],
  quantity: ['quantity', 'qty', 'stock', 'count', 'units', 'instock', 'quantityinstock'],
  NPR: ['pricenpr', 'npr', 'price', 'pricers', 'rs', 'sellingprice', 'mrp', 'nprprice'],
  USD: ['priceusd', 'usd', 'usdprice'],
  INR: ['priceinr', 'inr', 'inrprice'],
  cost: ['cost', 'costprice', 'costnpr', 'costrs', 'nprcost', 'unitcost', 'costeach', 'buyprice', 'buyingprice', 'buyingcost', 'purchaseprice', 'purchasecost', 'whatwepaid', 'paid'],
  sku: ['sku', 'code', 'itemcode', 'productcode', 'stylecode'],
  barcode: ['barcode', 'ean', 'upc', 'gtin'],
  reorder_level: ['lowstocklevel', 'reorderlevel', 'lowstock', 'minstock', 'reorderat'],
  active: ['inshop', 'showinshop', 'active', 'online', 'visible', 'showonline'],
  notes: ['notes', 'note', 'description', 'details'],
  photo: ['photo', 'image', 'picture', 'photofile', 'imagefile', 'photofilename', 'imagename', 'photoname'],
};
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const FIELD_OF = new Map(Object.entries(ALIASES).flatMap(([f, names]) => names.map((n) => [n, f])));

/** Turns sheet rows into records keyed by field, with the sheet row number. */
export function toRecords({ rows, images }) {
  const headerIdx = rows.findIndex((r) => r.some((c) => FIELD_OF.has(norm(c))));
  if (headerIdx < 0) throw new HttpError(400, 'No heading row found. The first row needs column names like Name, Size, Colour, Quantity, Price NPR.');
  const cols = rows[headerIdx].map((h) => FIELD_OF.get(norm(h)) ?? null);
  if (!cols.includes('name')) throw new HttpError(400, 'There is no "Name" column. Add a column called Name.');
  const records = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    if (!r.some((c) => String(c ?? '').trim())) continue;
    const rec = { row: i + 1, image: images.get(i + 1) ?? null };
    cols.forEach((f, c) => { if (f && rec[f] === undefined) rec[f] = String(r[c] ?? '').trim(); });
    records.push(rec);
  }
  if (records.length > 5000) throw new HttpError(400, 'Too many rows: import at most 5000 at a time');
  return { records, columns: cols.filter(Boolean) };
}
