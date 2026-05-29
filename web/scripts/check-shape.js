const Database = require("better-sqlite3");
const path = require("path");
const db = new Database(path.resolve(__dirname, "..", "data", "emissary.db"));
console.log(
  "deliveries.results notnull:",
  db.prepare("PRAGMA table_info(deliveries)").all().find((c) => c.name === "results")
);
console.log(
  "idx_subs_active columns:",
  db.prepare("PRAGMA index_info('idx_subs_active')").all()
);
console.log(
  "legacy sub survived:",
  db.prepare("SELECT id, event_name FROM subscriptions WHERE id = 'legacy-sub-1'").get()
);
console.log(
  "legacy delivery survived:",
  db.prepare("SELECT subscription, tx_hash FROM deliveries WHERE tx_hash = '0xdeadbeef'").get()
);
db.close();
