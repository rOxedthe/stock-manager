import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { migrateSchema, SCHEMA_VERSION } from './schema.js';

export const DB_FILE = 'stock.db';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, DB_FILE);
  const existed = fs.existsSync(file);
  const db = new DatabaseSync(file);
  // WAL + synchronous=FULL: every committed write is on disk before we answer, so a crash or
  // power cut can lose at most the request in flight, never corrupt or half-save earlier data.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (existed) {
    const res = db.prepare('PRAGMA quick_check').all().map((r) => Object.values(r)[0]);
    if (res.length !== 1 || res[0] !== 'ok') {
      db.close();
      throw new Error(`Database ${file} failed its integrity check (${res.slice(0, 3).join('; ')}). ` +
        'Restore the newest file from the backups folder (stop the app, copy it over stock.db, delete stock.db-wal and stock.db-shm).');
    }
    // Snapshot before upgrading the schema, so an upgrade can always be undone.
    const { user_version: v } = db.prepare('PRAGMA user_version').get();
    if (v < SCHEMA_VERSION) backupDb(db, dataDir, `pre-v${v + 1}`);
  }
  migrateSchema(db, {
    get: () => db.prepare('PRAGMA user_version').get().user_version,
    set: (n) => db.exec(`PRAGMA user_version = ${n}`),
  });
  return db;
}

/**
 * Consistent online copy of the database (safe while the app is running) into dataDir/backups.
 * Keeps the newest `keep` automatic backups.
 */
export function backupDb(db, dataDir, tag = 'auto', keep = 14) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, `stock-${stamp}-${tag}.db`);
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const autos = fs.readdirSync(dir).filter((f) => /^stock-.*-auto\.db$/.test(f)).sort();
  for (const f of autos.slice(0, Math.max(0, autos.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
  return target;
}

export function closeDb(db) {
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* closing anyway */ }
  db.close();
}
