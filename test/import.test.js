import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { startApp, PNG } from './helpers.js';

let t, staff;
before(async () => { t = await startApp(); staff = await t.login('staff'); });
after(() => t.stop());

// Builds a real .xlsx (zip of XML parts) so the importer is tested against Excel's format.
function zip(files) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], centrals = []; let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = zlib.deflateRawSync(raw); const nb = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc(raw), 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc(raw), 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, nb, data); centrals.push(c, nb); off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(centrals.length / 2, 8); e.writeUInt16LE(centrals.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
const xlsx = zip({
  'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><t>Size</t></si><si><t>Colour</t></si><si><t>Qty</t></si><si><t>Price NPR</t></si>'
    + '<si><r><t>Xl </t></r><r><t>Hoodie</t></r></si><si><t>M</t></si><si><t>Black &amp; Red</t></si><si><t>L</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet xmlns:r="r"><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" t="s"><v>6</v></c><c r="C2" t="s"><v>7</v></c><c r="D2"><v>5</v></c><c r="E2" t="inlineStr"><is><t>Rs 3,500</t></is></c></row>'
    + '<row r="3"><c r="A3" t="s"><v>5</v></c><c r="B3" t="s"><v>8</v></c><c r="C3" t="s"><v>7</v></c><c r="D3"><v>2</v></c><c r="E3"><v>3500</v></c></row>'
    + '</sheetData><drawing r:id="rId1"/></worksheet>',
  'xl/worksheets/_rels/sheet1.xml.rels': '<Relationships><Relationship Id="rId1" Target="../drawings/drawing1.xml"/></Relationships>',
  'xl/drawings/drawing1.xml': '<xdr:wsDr xmlns:xdr="x" xmlns:a="a" xmlns:r="r"><xdr:oneCellAnchor><xdr:from><xdr:col>5</xdr:col><xdr:row>1</xdr:row></xdr:from>'
    + '<xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>',
  'xl/drawings/_rels/drawing1.xml.rels': '<Relationships><Relationship Id="rId1" Target="../media/image1.png"/></Relationships>',
  'xl/media/image1.png': PNG,
});
const send = (fields, file, photos = []) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('file', new Blob([file.data]), file.name);
  for (const p of photos) fd.append('photos', new Blob([p.data], { type: 'image/png' }), p.name);
  return staff.raw('POST', '/api/import', fd);
};

test('Excel import: preview, then save as one product with sizes, embedded picture kept; re-import adds nothing', async () => {
  const pre = await send({ dry: '1' }, { data: xlsx, name: 'stock.xlsx' });
  assert.equal(pre.status, 200, JSON.stringify(pre.data));
  assert.deepEqual([pre.data.summary.new, pre.data.summary.errors, pre.data.summary.photos], [2, 0, 1]);
  assert.equal((await staff.get('/api/items')).data.filter((i) => i.name === 'Xl Hoodie').length, 0, 'preview saves nothing');

  const r = await send({}, { data: xlsx, name: 'stock.xlsx' });
  assert.equal(r.data.summary.added, 2);
  const items = (await staff.get('/api/items')).data.filter((i) => i.name === 'Xl Hoodie');
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map((i) => i.product_id)).size, 1, 'same name = one product');
  const m = items.find((i) => i.size === 'M');
  assert.equal(m.color, 'Black & Red'); assert.equal(m.quantity, 5); assert.equal(m.prices.NPR, 3500);
  assert.ok(m.photo_url, 'picture in the sheet became the photo');
  assert.equal((await staff.raw('GET', m.photo_url)).status, 200);

  const again = await send({}, { data: xlsx, name: 'stock.xlsx' });
  assert.deepEqual([again.data.summary.added, again.data.summary.exists], [0, 2]);
});

test('CSV / pasted table: photos matched by file name, bad rows reported and skipped', async () => {
  const text = 'Name\tSize\tColour\tQuantity\tPrice NPR\tIn shop\tPhoto\nCsv Tee\tS\tWhite\t4\t1200\tyes\ttee-white.png\nCsv Tee\tS\tWhite\t1\t\t\t\nCsv Cap\t\t\tlots\t\t\t\nCsv Bag\t\t\t1\t900\tno\t';
  const r = await send({ text }, null, [{ data: PNG, name: 'Tee-White.PNG' }]);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.summary.added, r.data.summary.errors], [2, 2]);
  assert.match(r.data.rows[1].message, /row 2/);
  assert.match(r.data.rows[2].message, /Quantity/);
  const items = (await staff.get('/api/items')).data;
  assert.ok(items.find((i) => i.name === 'Csv Tee').photo_url);
  assert.equal(items.find((i) => i.name === 'Csv Bag').active, false);
});

test('import refuses files without a Name column, old .xls, and anonymous users', async () => {
  assert.equal((await send({ text: 'Foo,Bar\n1,2' })).status, 400);
  assert.match((await send({}, { data: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), name: 'a.xls' })).data.error, /xlsx/);
  const fd = new FormData(); fd.append('text', 'Name\nX');
  assert.equal((await t.anon().raw('POST', '/api/import', fd)).status, 401);
});
