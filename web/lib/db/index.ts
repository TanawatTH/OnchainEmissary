import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS subscriptions (
  id              TEXT PRIMARY KEY,
  contract        TEXT NOT NULL,
  resolved        TEXT NOT NULL,
  topic0          TEXT NOT NULL,
  event_name      TEXT NOT NULL,
  event_signature TEXT NOT NULL,
  channels        TEXT NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1,
  last_block      INTEGER,
  last_fired_at   INTEGER,
  fire_count      INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subs_active ON subscriptions(active);

CREATE TABLE IF NOT EXISTS deliveries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription  TEXT NOT NULL,
  block_number  INTEGER NOT NULL,
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  delivered_at  INTEGER NOT NULL,
  results       TEXT,                    -- NULL while pre-claimed; JSON after dispatch
  FOREIGN KEY (subscription) REFERENCES subscriptions(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dels_log
  ON deliveries(subscription, tx_hash, log_index);

CREATE INDEX IF NOT EXISTS idx_dels_recent
  ON deliveries(subscription, delivered_at DESC);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
`;

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface IndexColumn {
  seqno: number;
  cid: number;
  name: string;
}

/**
 * R1: real schema migration for DBs created before the pre-claim pattern.
 *
 *  - Pre-claim path inserts deliveries with results = NULL. If the existing
 *    table was created with results TEXT NOT NULL (pre-fix schema), every
 *    claimDelivery() call hard-fails.
 *  - The original idx_subs_active was the composite (active, resolved, topic0);
 *    the new one is just (active). CREATE INDEX IF NOT EXISTS won't replace it,
 *    so a deployed DB would keep paying for the larger index forever.
 *
 * Both migrations run inside a transaction; on any error we leave the DB
 * untouched and surface the issue.
 */
function migrate(db: Database.Database): void {
  // ── deliveries.results NOT NULL → nullable ─────────────────────────────
  const cols = db
    .prepare("PRAGMA table_info(deliveries)")
    .all() as ColumnInfo[];
  const resultsCol = cols.find((c) => c.name === "results");
  if (resultsCol && resultsCol.notnull === 1) {
    // N1: wrap in better-sqlite3's transaction wrapper. Any exception inside
    // triggers ROLLBACK automatically (vs raw `BEGIN; … COMMIT;` in db.exec(),
    // which leaves orphaned state if the process dies mid-string).
    //
    // The leading `DROP TABLE IF EXISTS deliveries__new;` heals from a prior
    // boot that crashed *between* CREATE deliveries__new and the rename — the
    // next boot drops the stale temp table cleanly before re-creating it.
    const run = db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS deliveries__new;
        CREATE TABLE deliveries__new (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          subscription  TEXT NOT NULL,
          block_number  INTEGER NOT NULL,
          tx_hash       TEXT NOT NULL,
          log_index     INTEGER NOT NULL,
          delivered_at  INTEGER NOT NULL,
          results       TEXT,
          FOREIGN KEY (subscription) REFERENCES subscriptions(id) ON DELETE CASCADE
        );
        INSERT INTO deliveries__new (id, subscription, block_number, tx_hash, log_index, delivered_at, results)
          SELECT id, subscription, block_number, tx_hash, log_index, delivered_at, results FROM deliveries;
        DROP TABLE deliveries;
        ALTER TABLE deliveries__new RENAME TO deliveries;
        CREATE UNIQUE INDEX idx_dels_log ON deliveries(subscription, tx_hash, log_index);
        CREATE INDEX idx_dels_recent ON deliveries(subscription, delivered_at DESC);
      `);
    });
    run();
    console.log("[db] migrated: deliveries.results → nullable");
  }

  // ── idx_subs_active composite → single-column (active) ─────────────────
  const idxCols = db
    .prepare("PRAGMA index_info('idx_subs_active')")
    .all() as IndexColumn[];
  if (idxCols.length > 1) {
    const run = db.transaction(() => {
      db.exec(`
        DROP INDEX idx_subs_active;
        CREATE INDEX idx_subs_active ON subscriptions(active);
      `);
    });
    run();
    console.log("[db] migrated: idx_subs_active → single-column");
  }
}

let cached: Database.Database | null = null;
// A3': once closeDb() has been called, refuse to re-open. Workers that race
// with shutdown (in-flight tick still doing DB writes when SIGTERM lands)
// would otherwise silently spin up a new connection and re-create the WAL
// after we just cleaned it up. Throwing here makes the race loud and
// recoverable instead of silent and corrupting.
let closed = false;

// Note (#17): `__dirname` in Next.js server bundles points at the compiled
// location, not the source. `process.cwd()` is the only path we can trust to
// equal the Next.js project root (web/) at runtime, because Next dev/start
// always launches from there. Scripts that bypass Next.js (e.g.
// scripts/rewind.js) must therefore also run from web/, or pass
// EMISSARY_DB_PATH explicitly.
export function getDb(): Database.Database {
  if (closed) {
    throw new Error(
      "Database connection has been closed (process is shutting down)"
    );
  }
  if (cached) return cached;
  const envPath = process.env.EMISSARY_DB_PATH;
  if (envPath && !path.isAbsolute(envPath)) {
    throw new Error(`EMISSARY_DB_PATH must be absolute, got: ${envPath}`);
  }
  const dbPath =
    envPath ?? path.resolve(process.cwd(), "data", "emissary.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  cached = db;
  return db;
}

/**
 * Close the cached SQLite handle. Called from stopWatcher() on graceful
 * shutdown so WAL/journal flushes complete before Node exits. Safe to call
 * multiple times.
 *
 * The explicit `wal_checkpoint(TRUNCATE)` forces SQLite to merge any pending
 * WAL pages into the main DB file and shrink the WAL back to zero. Without
 * this, `db.close()` does a passive checkpoint but leaves the WAL file at
 * whatever size it grew to — confusing during dev when the WAL appears stuck
 * at hundreds of KB even after a clean shutdown.
 */
export function closeDb(): void {
  closed = true;
  if (cached) {
    try {
      cached.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // best-effort; we still want to close even if the checkpoint fails
    }
    try {
      cached.close();
    } finally {
      cached = null;
    }
  }
}
