import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const V1 = `
  CREATE TABLE IF NOT EXISTS items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    category    TEXT    NOT NULL DEFAULT '',
    sku         TEXT    NOT NULL DEFAULT '',
    barcode     TEXT,
    size        TEXT    NOT NULL DEFAULT '',
    color       TEXT    NOT NULL DEFAULT '',
    quantity    INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    notes       TEXT    NOT NULL DEFAULT '',
    photo       TEXT,
    created_at  TEXT    NOT NULL DEFAULT (${NOW}),
    updated_at  TEXT    NOT NULL DEFAULT (${NOW})
  );
  -- A barcode identifies one item; blank/NULL barcodes (manual items) may repeat.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_barcode ON items(barcode) WHERE barcode IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);

  -- Every quantity change is recorded, so stock history is auditable.
  CREATE TABLE IF NOT EXISTS stock_movements (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    delta      INTEGER NOT NULL,
    reason     TEXT    NOT NULL DEFAULT '',
    created_at TEXT    NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX IF NOT EXISTS idx_movements_item ON stock_movements(item_id, id DESC);
`;

// v2: accounts, products, prices, orders, payments, shipments.
const V2 = `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL DEFAULT '',
    phone         TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin','staff','customer')),
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    expires_at TEXT NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  -- A product (e.g. "Classic hoodie") groups its sellable variants (items: size/colour).
  CREATE TABLE products (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (${NOW}),
    updated_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  ALTER TABLE items ADD COLUMN product_id INTEGER REFERENCES products(id) ON DELETE SET NULL;
  ALTER TABLE items ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX idx_items_product ON items(product_id);

  -- Price per currency, in minor units (paisa/cents). No row = not sold in that currency.
  CREATE TABLE item_prices (
    item_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    currency TEXT NOT NULL CHECK (currency IN ('NPR','USD','INR')),
    amount   INTEGER NOT NULL CHECK (amount >= 0),
    PRIMARY KEY (item_id, currency)
  );
  ALTER TABLE stock_movements ADD COLUMN order_id INTEGER;

  CREATE TABLE orders (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    number         TEXT NOT NULL UNIQUE,
    public_token   TEXT NOT NULL,
    user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
    source         TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web','staff')),
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','confirmed','packed','shipped','delivered','cancelled','returned')),
    payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','cod','paid','refunded')),
    fulfilment     TEXT NOT NULL DEFAULT 'delivery' CHECK (fulfilment IN ('delivery','pickup')),
    currency       TEXT NOT NULL,
    subtotal       INTEGER NOT NULL,
    shipping_fee   INTEGER NOT NULL DEFAULT 0,
    total          INTEGER NOT NULL,
    contact_name   TEXT NOT NULL DEFAULT '',
    contact_phone  TEXT NOT NULL DEFAULT '',
    contact_email  TEXT NOT NULL DEFAULT '',
    ship_address   TEXT NOT NULL DEFAULT '',
    ship_city      TEXT NOT NULL DEFAULT '',
    ship_district  TEXT NOT NULL DEFAULT '',
    note           TEXT NOT NULL DEFAULT '',
    flag           TEXT,
    expires_at     TEXT,
    created_at     TEXT NOT NULL DEFAULT (${NOW}),
    updated_at     TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_orders_status ON orders(status, created_at DESC);
  CREATE INDEX idx_orders_user ON orders(user_id);

  CREATE TABLE order_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
    name       TEXT NOT NULL,
    sku        TEXT NOT NULL DEFAULT '',
    variant    TEXT NOT NULL DEFAULT '',
    unit_price INTEGER NOT NULL,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    line_total INTEGER NOT NULL
  );
  CREATE INDEX idx_order_items_order ON order_items(order_id);

  CREATE TABLE payments (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id     INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    provider     TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'initiated'
                 CHECK (status IN ('initiated','pending','paid','failed','cancelled','refunded')),
    amount       INTEGER NOT NULL,
    currency     TEXT NOT NULL,
    reference    TEXT NOT NULL UNIQUE,
    provider_ref TEXT,
    raw          TEXT,
    created_at   TEXT NOT NULL DEFAULT (${NOW}),
    updated_at   TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_payments_order ON payments(order_id);

  CREATE TABLE shipments (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id        INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    courier         TEXT NOT NULL DEFAULT '',
    tracking_number TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'booked',
    cod_amount      INTEGER NOT NULL DEFAULT 0,
    cost            INTEGER NOT NULL DEFAULT 0,
    note            TEXT NOT NULL DEFAULT '',
    cod_remitted_at TEXT,
    created_at      TEXT NOT NULL DEFAULT (${NOW}),
    updated_at      TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_shipments_order ON shipments(order_id);
  CREATE INDEX idx_shipments_tracking ON shipments(tracking_number);

  CREATE TABLE shipment_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
    status      TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_shipment_events ON shipment_events(shipment_id, id);
`;

// v3: tracking. Who did what (audit), what broke (issues), and what AI features cost (ai_usage).
const V3 = `
  CREATE TABLE audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         TEXT NOT NULL DEFAULT (${NOW}),
    user_id    INTEGER,
    user_email TEXT NOT NULL DEFAULT '',
    action     TEXT NOT NULL,
    entity     TEXT NOT NULL DEFAULT '',
    entity_id  TEXT NOT NULL DEFAULT '',
    detail     TEXT NOT NULL DEFAULT '{}',
    ip         TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_audit_at ON audit_log(at DESC);
  CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);

  -- Repeated identical problems collapse into one row with a counter.
  CREATE TABLE issues (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL UNIQUE,
    kind        TEXT NOT NULL CHECK (kind IN ('server_error','client_error','user_report','payment','courier')),
    severity    TEXT NOT NULL DEFAULT 'error' CHECK (severity IN ('info','warning','error')),
    message     TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    url         TEXT NOT NULL DEFAULT '',
    user_id     INTEGER,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
    count       INTEGER NOT NULL DEFAULT 1,
    first_seen  TEXT NOT NULL DEFAULT (${NOW}),
    last_seen   TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_issues_status ON issues(status, last_seen DESC);

  CREATE TABLE ai_usage (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    at            TEXT NOT NULL DEFAULT (${NOW}),
    user_id       INTEGER,
    feature       TEXT NOT NULL,
    model         TEXT NOT NULL DEFAULT '',
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros   INTEGER NOT NULL DEFAULT 0,
    ok            INTEGER NOT NULL DEFAULT 1,
    duration_ms   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_ai_usage_at ON ai_usage(at DESC);
`;

// v4: safe retries and reorder levels.
// client_ref is a random id the app sends with a create/adjust. If the phone's connection drops and the
// request is sent again, the server sees the same client_ref and returns the first result instead of
// saving it twice (no duplicate items, no double-counted stock, no duplicate orders).
const V4 = `
  ALTER TABLE items ADD COLUMN reorder_level INTEGER NOT NULL DEFAULT 0 CHECK (reorder_level >= 0);
  ALTER TABLE items ADD COLUMN client_ref TEXT;
  CREATE UNIQUE INDEX idx_items_client_ref ON items(client_ref) WHERE client_ref IS NOT NULL;
  ALTER TABLE stock_movements ADD COLUMN client_ref TEXT;
  CREATE UNIQUE INDEX idx_movements_client_ref ON stock_movements(client_ref) WHERE client_ref IS NOT NULL;
  ALTER TABLE orders ADD COLUMN client_ref TEXT;
  CREATE UNIQUE INDEX idx_orders_client_ref ON orders(client_ref) WHERE client_ref IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_movements_created ON stock_movements(created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
`;

// v5: staff sign in with a username (email optional for staff; a placeholder keeps the column unique).
const V5 = `
  ALTER TABLE users ADD COLUMN username TEXT COLLATE NOCASE;
  CREATE UNIQUE INDEX idx_users_username ON users(username) WHERE username IS NOT NULL;
  UPDATE users SET username = 'admin' WHERE id = (SELECT MIN(id) FROM users WHERE role = 'admin');
`;

function migrate(db, sql, version) {
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function migrateV3(db) {
  db.exec('BEGIN');
  try {
    db.exec(V3);
    db.exec('PRAGMA user_version = 3');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function migrateV2(db) {
  db.exec('BEGIN');
  try {
    db.exec(V2);
    // Every existing stock item becomes the only variant of its own product.
    const items = db.prepare('SELECT id, name, category, notes FROM items').all();
    const addProduct = db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)');
    const link = db.prepare('UPDATE items SET product_id = ? WHERE id = ?');
    for (const it of items) {
      const info = addProduct.run(it.name, it.category, it.notes);
      link.run(Number(info.lastInsertRowid), it.id);
    }
    db.exec('PRAGMA user_version = 2');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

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
    if (v < 5) backupDb(db, dataDir, `pre-v${v + 1}`);
  }
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version < 1) db.exec(V1);
  if (version < 2) migrateV2(db);
  if (version < 3) migrateV3(db);
  if (version < 4) migrate(db, V4, 4);
  if (version < 5) migrate(db, V5, 5);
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
