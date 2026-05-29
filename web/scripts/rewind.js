// Dev helper: rewind every subscription's last_block by N to force a backfill.
const Database = require("better-sqlite3");
const path = require("path");
const N = Math.max(0, Number(process.argv[2] ?? 1500));
const db = new Database(path.resolve(__dirname, "..", "data", "emissary.db"));
const before = db.prepare("SELECT id, last_block FROM subscriptions").all();
console.log("Before:", before);
// Clamp at 0 so we never end up scanning from a negative block (which SQLite
// would happily store and the watcher would fail on at the RPC layer).
db.prepare(
  "UPDATE subscriptions SET last_block = MAX(0, last_block - ?)"
).run(N);
const after = db.prepare("SELECT id, last_block FROM subscriptions").all();
console.log("After:", after);
db.close();
