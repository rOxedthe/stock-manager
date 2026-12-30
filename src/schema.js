// Database schema and upgrades. Runs on both the local SQLite file and Cloudflare's SQLite.
import { tx } from './http.js';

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

// v6: classes and subclasses (e.g. Clothing > Hoodies). items.category is the class, items.subclass the subclass.
const V6 = `
  ALTER TABLE items ADD COLUMN subclass TEXT NOT NULL DEFAULT '';
  CREATE TABLE categories (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT NOT NULL COLLATE NOCASE,
    parent_id INTEGER REFERENCES categories(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX idx_categories_name ON categories(coalesce(parent_id, 0), name);
  INSERT INTO categories (name) SELECT DISTINCT category FROM items WHERE category <> '';
`;

// v7: in-store sales, end-of-day cash close, cost prices (profit), stock counts.
const V7 = `
  ALTER TABLE items ADD COLUMN cost INTEGER CHECK (cost IS NULL OR cost >= 0);
  ALTER TABLE order_items ADD COLUMN unit_cost INTEGER;
  CREATE TABLE sales (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    number     TEXT NOT NULL UNIQUE,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    payment    TEXT NOT NULL CHECK (payment IN ('cash','qr','card')),
    subtotal   INTEGER NOT NULL,
    discount   INTEGER NOT NULL DEFAULT 0,
    total      INTEGER NOT NULL,
    cash_given INTEGER,
    discount_reason TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',
    customer   TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done','void')),
    client_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_sales_client_ref ON sales(client_ref) WHERE client_ref IS NOT NULL;
  CREATE INDEX idx_sales_created ON sales(created_at);
  CREATE TABLE sale_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id    INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
    name       TEXT NOT NULL,
    variant    TEXT NOT NULL DEFAULT '',
    unit_price INTEGER NOT NULL,
    unit_cost  INTEGER,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    line_total INTEGER NOT NULL
  );
  CREATE INDEX idx_sale_items_sale ON sale_items(sale_id);
  ALTER TABLE stock_movements ADD COLUMN sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL;
  CREATE TABLE cash_closes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    day        TEXT NOT NULL,
    expected   INTEGER NOT NULL,
    counted    INTEGER NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE TABLE counts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','applied','cancelled')),
    note       TEXT NOT NULL DEFAULT '',
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    closed_at  TEXT
  );
  CREATE TABLE count_lines (
    count_id   INTEGER NOT NULL REFERENCES counts(id) ON DELETE CASCADE,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    counted    INTEGER NOT NULL CHECK (counted >= 0),
    system_qty INTEGER,
    updated_at TEXT NOT NULL DEFAULT (${NOW}),
    PRIMARY KEY (count_id, item_id)
  );
`;

// v8: deliveries from suppliers, and returns / exchanges.
const V8 = `
  CREATE TABLE suppliers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
    phone      TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE TABLE deliveries (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    number      TEXT NOT NULL UNIQUE,
    supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
    invoice     TEXT NOT NULL DEFAULT '',
    note        TEXT NOT NULL DEFAULT '',
    total_cost  INTEGER,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    client_ref  TEXT,
    created_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_deliveries_ref ON deliveries(client_ref) WHERE client_ref IS NOT NULL;
  CREATE TABLE delivery_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    item_id     INTEGER REFERENCES items(id) ON DELETE SET NULL,
    name        TEXT NOT NULL,
    variant     TEXT NOT NULL DEFAULT '',
    quantity    INTEGER NOT NULL CHECK (quantity > 0),
    unit_cost   INTEGER
  );
  CREATE INDEX idx_delivery_items_d ON delivery_items(delivery_id);
  CREATE TABLE returns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    number     TEXT NOT NULL UNIQUE,
    sale_id    INTEGER REFERENCES sales(id) ON DELETE SET NULL,
    method     TEXT NOT NULL CHECK (method IN ('cash','qr','card')),
    refund     INTEGER NOT NULL,
    reason     TEXT NOT NULL DEFAULT '',
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    client_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_returns_ref ON returns(client_ref) WHERE client_ref IS NOT NULL;
  CREATE INDEX idx_returns_sale ON returns(sale_id);
  CREATE TABLE return_items (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    return_id    INTEGER NOT NULL REFERENCES returns(id) ON DELETE CASCADE,
    sale_item_id INTEGER REFERENCES sale_items(id) ON DELETE SET NULL,
    item_id      INTEGER REFERENCES items(id) ON DELETE SET NULL,
    name         TEXT NOT NULL,
    variant      TEXT NOT NULL DEFAULT '',
    quantity     INTEGER NOT NULL CHECK (quantity > 0),
    refund       INTEGER NOT NULL,
    unit_cost    INTEGER,
    restock      INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX idx_return_items_si ON return_items(sale_item_id);
`;

// v9: staff permissions, extra photos, discount codes, settings (alerts, second backup).
const V9 = `
  ALTER TABLE users ADD COLUMN perms TEXT;
  ALTER TABLE items ADD COLUMN highlight TEXT CHECK (highlight IS NULL OR highlight IN ('yellow','red','green','blue'));
  ALTER TABLE items ADD COLUMN highlight_note TEXT NOT NULL DEFAULT '';
  ALTER TABLE items ADD COLUMN highlight_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE items ADD COLUMN highlight_at TEXT;
  CREATE TABLE item_photos (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    photo      TEXT NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_item_photos_item ON item_photos(item_id, position);
  CREATE TABLE discount_codes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    code       TEXT NOT NULL COLLATE NOCASE UNIQUE,
    kind       TEXT NOT NULL CHECK (kind IN ('percent','amount')),
    value      INTEGER NOT NULL CHECK (value > 0),
    min_total  INTEGER NOT NULL DEFAULT 0,
    max_uses   INTEGER,
    uses       INTEGER NOT NULL DEFAULT 0,
    ends_at    TEXT,
    active     INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  ALTER TABLE orders ADD COLUMN discount_code TEXT;
  ALTER TABLE orders ADD COLUMN discount INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (${NOW})
  );
`;

// v10: customers with loyalty points and store credit, gift cards, expenses, supplier payments.
const V10 = `
  CREATE TABLE customers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_key  TEXT UNIQUE,
    name       TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    email      TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',
    points     INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
    credit     INTEGER NOT NULL DEFAULT 0 CHECK (credit >= 0),
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE TABLE customer_ledger (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('points','credit')),
    delta       INTEGER NOT NULL,
    reason      TEXT NOT NULL DEFAULT '',
    sale_id     INTEGER REFERENCES sales(id) ON DELETE SET NULL,
    return_id   INTEGER REFERENCES returns(id) ON DELETE SET NULL,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_ledger_customer ON customer_ledger(customer_id, id);
  ALTER TABLE sales ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;
  ALTER TABLE sales ADD COLUMN credit_used INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sales ADD COLUMN gift_used INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sales ADD COLUMN gift_card_id INTEGER;
  ALTER TABLE sales ADD COLUMN points_used INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sales ADD COLUMN points_earned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE returns ADD COLUMN to_credit INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE gift_cards (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    code        TEXT NOT NULL UNIQUE,
    initial     INTEGER NOT NULL CHECK (initial > 0),
    balance     INTEGER NOT NULL CHECK (balance >= 0),
    method      TEXT NOT NULL CHECK (method IN ('cash','qr','card','free')),
    buyer       TEXT NOT NULL DEFAULT '',
    note        TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    client_ref  TEXT,
    created_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_gift_ref ON gift_cards(client_ref) WHERE client_ref IS NOT NULL;
  CREATE TABLE expenses (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    day        TEXT NOT NULL,
    category   TEXT NOT NULL,
    amount     INTEGER NOT NULL CHECK (amount > 0),
    method     TEXT NOT NULL CHECK (method IN ('cash','qr','card','bank')),
    from_till  INTEGER NOT NULL DEFAULT 0,
    note       TEXT NOT NULL DEFAULT '',
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    client_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_expenses_ref ON expenses(client_ref) WHERE client_ref IS NOT NULL;
  CREATE INDEX idx_expenses_day ON expenses(day);
  CREATE TABLE supplier_payments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    amount      INTEGER NOT NULL CHECK (amount > 0),
    method      TEXT NOT NULL CHECK (method IN ('cash','qr','card','bank')),
    from_till   INTEGER NOT NULL DEFAULT 0,
    note        TEXT NOT NULL DEFAULT '',
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    client_ref  TEXT,
    created_at  TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE UNIQUE INDEX idx_supplier_pay_ref ON supplier_payments(client_ref) WHERE client_ref IS NOT NULL;
  CREATE INDEX idx_supplier_pay ON supplier_payments(supplier_id);
`;

export const SCHEMA_VERSION = 10;

/** Bring the database up to date. `version` reads/writes the schema version ({ get, set }). */
export function migrateSchema(db, version) {
  const v = version.get();
  const step = (n, fn) => { if (v < n) tx(db, () => { fn(); version.set(n); }); };
  step(1, () => db.exec(V1));
  step(2, () => {
    db.exec(V2);
    // Every existing stock item becomes the only variant of its own product.
    for (const it of db.prepare('SELECT id, name, category, notes FROM items').all()) {
      const info = db.prepare('INSERT INTO products (name, category, description) VALUES (?, ?, ?)').run(it.name, it.category, it.notes);
      db.prepare('UPDATE items SET product_id = ? WHERE id = ?').run(Number(info.lastInsertRowid), it.id);
    }
  });
  step(3, () => db.exec(V3));
  step(4, () => db.exec(V4));
  step(5, () => db.exec(V5));
  step(6, () => db.exec(V6));
  step(7, () => db.exec(V7));
  step(8, () => db.exec(V8));
  step(9, () => db.exec(V9));
  step(10, () => {
    db.exec(V10);
    // Past shop sales with a phone number in the Customer box become saved customers.
    for (const sale of db.prepare("SELECT id, customer FROM sales WHERE customer <> ''").all()) {
      const m = sale.customer.match(/\+?\d[\d\s-]{6,}\d/);
      const phone = m ? m[0].replace(/[\s-]/g, '') : '';
      const digits = phone.replace(/\D/g, '');
      if (digits.length < 7) continue;
      const key = digits.slice(-10);
      const name = sale.customer.replace(m[0], '').replace(/[,;/]+/g, ' ').replace(/\s+/g, ' ').trim();
      let c = db.prepare('SELECT id FROM customers WHERE phone_key = ?').get(key);
      if (!c) c = { id: Number(db.prepare('INSERT INTO customers (phone_key, name, phone) VALUES (?, ?, ?)').run(key, name, phone).lastInsertRowid) };
      db.prepare('UPDATE sales SET customer_id = ? WHERE id = ?').run(c.id, sale.id);
    }
  });
}
