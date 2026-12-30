// The online system: the whole app + SQLite database inside one Cloudflare Durable Object (free plan).
import { DurableObject } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import http from 'node:http';
import { buildApp } from '../../src/core.js';
import { loadConfig } from '../../src/config.js';
import { migrateSchema } from '../../src/schema.js';
import { createUser } from '../../src/auth.js';

/** Gives Cloudflare's SQLite the same prepare/exec shape as node:sqlite. */
function sqliteAdapter(storage) {
  const { sql } = storage;
  const bind = (a) => a.map((v) => (v === undefined ? null : v));
  return {
    exec: (q) => { sql.exec(q).toArray(); },
    prepare: (q) => ({
      all: (...a) => sql.exec(q, ...bind(a)).toArray(),
      get: (...a) => sql.exec(q, ...bind(a)).toArray()[0],
      run: (...a) => {
        sql.exec(q, ...bind(a)).toArray();
        return sql.exec('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').one();
      },
    }),
    runTransaction: (fn) => storage.transactionSync(fn),
  };
}

/** Photos live in the database in 1 MB pieces. */
function dbPhotos(storage) {
  const { sql } = storage;
  const SIZE = 1024 * 1024;
  sql.exec('CREATE TABLE IF NOT EXISTS photo_chunks (name TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (name, n)) WITHOUT ROWID');
  return {
    put: (name, buf) => storage.transactionSync(() => {
      sql.exec('DELETE FROM photo_chunks WHERE name = ?', name);
      for (let i = 0, n = 0; i < buf.length; i += SIZE, n++) sql.exec('INSERT INTO photo_chunks VALUES (?, ?, ?)', name, n, new Uint8Array(buf.subarray(i, i + SIZE)).buffer);
    }),
    get: (name) => {
      const parts = sql.exec('SELECT data FROM photo_chunks WHERE name = ? ORDER BY n', name).toArray();
      return parts.length ? Buffer.concat(parts.map((p) => Buffer.from(p.data))) : null;
    },
    remove: (name) => { sql.exec('DELETE FROM photo_chunks WHERE name = ?', name); },
    names: () => sql.exec('SELECT name FROM photo_chunks WHERE n = 0').toArray().map((r) => r.name),
  };
}

// A fresh port for each copy of the code: after a deploy the old copy can live on for a while in the same
// process (while someone has the app open), and if both used one port the old code kept answering.
const PORT = 20000 + Math.floor(Math.random() * 30000);
const SWEEP_MS = 5 * 60_000;

// Cloudflare puts an idle object to sleep and later builds a new one, sometimes in the same process where the
// port is still taken. So the port is opened once per process and always serves the newest object.
let currentApp = null, listening = false;
function serve(app) {
  currentApp = app;
  if (listening) return;
  http.createServer((req, res) => currentApp(req, res)).listen(PORT);
  listening = true;
}

export class StockApp extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const { storage } = ctx;
      const db = sqliteAdapter(storage);
      db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
      migrateSchema(db, {
        get: () => db.prepare('SELECT MAX(v) v FROM schema_version').get().v ?? 0,
        set: (n) => db.prepare('INSERT INTO schema_version VALUES (?)').run(n),
      });
      if (env.ADMIN_PASSWORD && !db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
        await createUser(db, { username: env.ADMIN_USERNAME || 'admin', name: 'Owner', password: env.ADMIN_PASSWORD, role: 'admin' });
      }
      const app = buildApp({
        db, photos: dbPhotos(storage), config: loadConfig(env, { onCloudflare: true }),
        // Cloudflare can rewind this database to any moment in the last 30 days; record where we were.
        beforeRestore: async () => { try { return await storage.getCurrentBookmark(); } catch { return ''; } },
      });
      this.sweep = app.locals.sweep;
      serve(app);
      if (!(await storage.getAlarm())) await storage.setAlarm(Date.now() + SWEEP_MS);
    });
  }

  fetch(request) { return handleAsNodeRequest(PORT, request); }

  /** Release stock held by unpaid orders whose payment window has passed. */
  async alarm() {
    try { await this.sweep(); } catch (e) { console.error('sweep failed', e); }
    await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) {
      const headers = new Headers(request.headers);
      headers.set('x-client-ip', request.headers.get('cf-connecting-ip') || '');
      headers.set('x-forwarded-host', url.host);
      return env.STOCK.get(env.STOCK.idFromName('main')).fetch(new Request(request, { headers }));
    }
    if (url.pathname === '/shop') return Response.redirect(url.origin + '/shop/', 301);
    if (url.pathname.endsWith('/')) return env.ASSETS.fetch(new Request(new URL(url.pathname + 'index.html', url), request));
    return new Response('Not found', { status: 404 });
  },
};
