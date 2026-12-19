import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'stock.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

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
      created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    -- A barcode identifies one item; blank/NULL barcodes (manual items) may repeat.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_items_barcode
      ON items(barcode) WHERE barcode IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);

    -- Every quantity change is recorded, so stock history is auditable.
    CREATE TABLE IF NOT EXISTS stock_movements (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      delta      INTEGER NOT NULL,
      reason     TEXT    NOT NULL DEFAULT '',
      created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_movements_item ON stock_movements(item_id, id DESC);
  `);
  return db;
}
