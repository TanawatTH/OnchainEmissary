// Recreates a DB with the pre-fix schema (results NOT NULL, composite index)
// so we can verify the runtime migration upgrades it cleanly.
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dbPath = path.resolve(__dirname, "..", "data", "emissary.db");
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.rmSync(dbPath, { force: true });
fs.rmSync(`${dbPath}-wal`, { force: true });
fs.rmSync(`${dbPath}-shm`, { force: true });

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE subscriptions (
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
  -- PRE-FIX composite index (review #19)
  CREATE INDEX idx_subs_active ON subscriptions(active, resolved, topic0);

  -- PRE-FIX results NOT NULL (review R1)
  CREATE TABLE deliveries (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    subscription  TEXT NOT NULL,
    block_number  INTEGER NOT NULL,
    tx_hash       TEXT NOT NULL,
    log_index     INTEGER NOT NULL,
    delivered_at  INTEGER NOT NULL,
    results       TEXT NOT NULL,
    FOREIGN KEY (subscription) REFERENCES subscriptions(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX idx_dels_log ON deliveries(subscription, tx_hash, log_index);
  CREATE INDEX idx_dels_recent ON deliveries(subscription, delivered_at DESC);
`);

// Seed a legacy row so we can verify it survives the migration.
db.prepare(
  `INSERT INTO subscriptions (id, contract, resolved, topic0, event_name, event_signature, channels, active, last_block, last_fired_at, fire_count, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
).run(
  "legacy-sub-1",
  "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  "0xb76c1a8da369FC39AAdCF39D2446828BcDF6Ee56",
  "0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0",
  "Borrow",
  "Borrow(address,address,address,uint256,uint8,uint256,uint16)",
  JSON.stringify([{ channel: "discord", recipient: "https://discord.com/api/webhooks/1/x" }]),
  467800000,
  null,
  0,
  Date.now()
);
db.prepare(
  `INSERT INTO deliveries (subscription, block_number, tx_hash, log_index, delivered_at, results)
   VALUES (?, ?, ?, ?, ?, ?)`
).run(
  "legacy-sub-1",
  467800001,
  "0xdeadbeef",
  0,
  Date.now(),
  JSON.stringify([{ channel: "discord", ok: false, error: "test" }])
);

console.log("Pre-fix DB created.");
console.log(
  "deliveries.results notnull:",
  db.prepare("PRAGMA table_info(deliveries)").all().find((c) => c.name === "results")
);
console.log(
  "idx_subs_active columns:",
  db.prepare("PRAGMA index_info('idx_subs_active')").all()
);
db.close();
