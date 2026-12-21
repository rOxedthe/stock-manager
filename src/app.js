// Runs the app on a normal computer: SQLite file + photos folder on disk.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './core.js';
import { openDb, closeDb, backupDb } from './db.js';
import { loadConfig } from './config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function diskPhotos(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (name) => path.join(dir, path.basename(name));
  return {
    put: (name, buf) => fs.writeFileSync(file(name), buf, { flush: true }),
    get: (name) => { try { return fs.readFileSync(file(name)); } catch { return null; } },
    remove: (name) => fs.rmSync(file(name), { force: true }),
    names: () => fs.readdirSync(dir),
  };
}

export function createApp({ dataDir = path.join(ROOT, 'data'), config = loadConfig(), fetchFn = fetch } = {}) {
  const db = openDb(dataDir);
  const app = buildApp({
    db, config, fetchFn,
    photos: diskPhotos(path.join(dataDir, 'uploads')),
    beforeRestore: () => path.basename(backupDb(db, dataDir, 'before-restore')),
    mountStatic: (a) => {
      a.use('/vendor/zxing', express.static(path.join(ROOT, 'node_modules/@zxing/library/umd')));
      a.use(express.static(path.join(ROOT, 'public')));
    },
  });
  app.locals.close = () => closeDb(db);
  app.locals.backup = (tag) => backupDb(db, dataDir, tag);
  return app;
}
