// Collects the pages Cloudflare serves: public/, the barcode library, and the security headers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECURITY_HEADERS } from '../../src/headers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const out = path.join(here, 'assets');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
fs.mkdirSync(path.join(out, 'vendor/zxing'), { recursive: true });
fs.copyFileSync(path.join(root, 'node_modules/@zxing/library/umd/index.min.js'), path.join(out, 'vendor/zxing/index.min.js'));
fs.writeFileSync(path.join(out, '_headers'), '/*\n' + Object.entries({ ...SECURITY_HEADERS, 'Strict-Transport-Security': 'max-age=31536000' }).map(([k, v]) => `  ${k}: ${v}\n`).join(''));
