// Usage: npm run create-user -- <email> <password> [admin|staff|customer] [name]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createUser } from '../src/auth.js';

const [email, password, role = 'staff', ...nameParts] = process.argv.slice(2);
if (!email || !password) {
  console.error('Usage: npm run create-user -- <email> <password> [admin|staff|customer] [name]');
  process.exit(1);
}
const dataDir = process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const db = openDb(dataDir);
try {
  const u = await createUser(db, { email, password, role, name: nameParts.join(' ') });
  console.log(`Created ${u.role} ${u.email} (id ${u.id})`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
