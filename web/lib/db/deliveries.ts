import { getDb } from "./index";
import type { DeliveryResult } from "@/lib/alerts/types";

export interface DeliveryRow {
  id: number;
  subscription: string;
  blockNumber: number;
  txHash: string;
  logIndex: number;
  deliveredAt: number;
  results: DeliveryResult[];
}

interface Raw {
  id: number;
  subscription: string;
  block_number: number;
  tx_hash: string;
  log_index: number;
  delivered_at: number;
  results: string;
}

function hydrate(r: Raw): DeliveryRow {
  return {
    id: r.id,
    subscription: r.subscription,
    blockNumber: r.block_number,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    deliveredAt: r.delivered_at,
    results: r.results ? JSON.parse(r.results) : [],
  };
}

/**
 * Pre-claim a delivery slot. Returns true if this is a new (subscription,
 * tx_hash, log_index) tuple. Returns false if the row already exists.
 *
 * Pre-claiming before dispatch gives at-most-once semantics: if the watcher
 * crashes between claim and dispatch, the row exists with empty results and
 * the alert is silently lost — preferred over duplicate delivery.
 */
export function claimDelivery(opts: {
  subscription: string;
  blockNumber: number;
  txHash: string;
  logIndex: number;
}): boolean {
  const info = getDb()
    .prepare(
      `INSERT OR IGNORE INTO deliveries
         (subscription, block_number, tx_hash, log_index, delivered_at, results)
       VALUES (?, ?, ?, ?, 0, NULL)`
    )
    .run(
      opts.subscription,
      opts.blockNumber,
      opts.txHash,
      opts.logIndex
    );
  return info.changes > 0;
}

/** Update a claimed row with the dispatch results once delivery completes. */
export function updateDeliveryResults(opts: {
  subscription: string;
  txHash: string;
  logIndex: number;
  results: DeliveryResult[];
}): void {
  getDb()
    .prepare(
      `UPDATE deliveries
         SET results = ?, delivered_at = ?
       WHERE subscription = ? AND tx_hash = ? AND log_index = ?`
    )
    .run(
      JSON.stringify(opts.results),
      Date.now(),
      opts.subscription,
      opts.txHash,
      opts.logIndex
    );
}

export function recentDeliveriesFor(
  subscriptionId: string,
  limit = 10
): DeliveryRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM deliveries
       WHERE subscription = ? AND delivered_at > 0
       ORDER BY delivered_at DESC LIMIT ?`
    )
    .all(subscriptionId, limit) as Raw[];
  return rows.map(hydrate);
}

/**
 * #18: bulk fetch recent deliveries for many subscriptions at once.
 *
 * R3: uses a window function (ROW_NUMBER OVER PARTITION BY) so we read at
 * most `perSub` rows per subscription instead of all of them. This actually
 * uses idx_dels_recent — the previous in-memory cut returned every delivery
 * for every sub.
 */
export function recentDeliveriesForMany(
  subscriptionIds: string[],
  perSub = 3
): Map<string, DeliveryRow[]> {
  const out = new Map<string, DeliveryRow[]>();
  if (subscriptionIds.length === 0) return out;
  const placeholders = subscriptionIds.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT *,
                ROW_NUMBER() OVER (
                  PARTITION BY subscription
                  ORDER BY delivered_at DESC
                ) AS rn
         FROM deliveries
         WHERE subscription IN (${placeholders}) AND delivered_at > 0
       ) WHERE rn <= ?
       ORDER BY subscription, delivered_at DESC`
    )
    .all(...subscriptionIds, perSub) as (Raw & { rn: number })[];

  for (const r of rows) {
    const arr = out.get(r.subscription) ?? [];
    arr.push(hydrate(r));
    out.set(r.subscription, arr);
  }
  return out;
}
