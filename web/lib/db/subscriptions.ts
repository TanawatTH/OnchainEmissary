import { randomUUID } from "node:crypto";
import { getDb } from "./index";
import type { Channel } from "@/lib/alerts/types";

export interface SubscriptionInput {
  contract: string;
  resolved: string;
  topic0: string;
  eventName: string;
  eventSignature: string;
  channels: { channel: Channel; recipient?: string }[];
  startBlock?: number;
}

export interface SubscriptionRow {
  id: string;
  contract: string;
  resolved: string;
  topic0: string;
  eventName: string;
  eventSignature: string;
  channels: { channel: Channel; recipient?: string }[];
  active: boolean;
  lastBlock: number | null;
  lastFiredAt: number | null;
  fireCount: number;
  createdAt: number;
}

interface Raw {
  id: string;
  contract: string;
  resolved: string;
  topic0: string;
  event_name: string;
  event_signature: string;
  channels: string;
  active: number;
  last_block: number | null;
  last_fired_at: number | null;
  fire_count: number;
  created_at: number;
}

function hydrate(r: Raw): SubscriptionRow {
  return {
    id: r.id,
    contract: r.contract,
    resolved: r.resolved,
    topic0: r.topic0,
    eventName: r.event_name,
    eventSignature: r.event_signature,
    channels: JSON.parse(r.channels),
    active: r.active === 1,
    lastBlock: r.last_block,
    lastFiredAt: r.last_fired_at,
    fireCount: r.fire_count,
    createdAt: r.created_at,
  };
}

export function createSubscription(
  input: SubscriptionInput
): SubscriptionRow {
  const db = getDb();
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO subscriptions
      (id, contract, resolved, topic0, event_name, event_signature, channels, active, last_block, fire_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?)`
  ).run(
    id,
    input.contract,
    input.resolved,
    input.topic0,
    input.eventName,
    input.eventSignature,
    JSON.stringify(input.channels),
    input.startBlock ?? null,
    now
  );
  return getSubscription(id)!;
}

export function getSubscription(id: string): SubscriptionRow | null {
  const r = getDb()
    .prepare("SELECT * FROM subscriptions WHERE id = ?")
    .get(id) as Raw | undefined;
  return r ? hydrate(r) : null;
}

export function getSubscriptions(ids: string[]): SubscriptionRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(`SELECT * FROM subscriptions WHERE id IN (${placeholders})`)
    .all(...ids) as Raw[];
  return rows.map(hydrate);
}

export function listActiveSubscriptions(): SubscriptionRow[] {
  const rows = getDb()
    .prepare("SELECT * FROM subscriptions WHERE active = 1")
    .all() as Raw[];
  return rows.map(hydrate);
}

export function countActiveSubscriptions(): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE active = 1")
    .get() as { n: number };
  return row.n;
}

/**
 * N-13: SQL-side lookup of email recipients across all active subscriptions.
 *
 * The previous implementation listed every sub and JSON.parse'd every
 * `channels` blob in JS, which is O(N) JSON-parsing per /api/alerts/test
 * request. SQLite's json1 extension (built into better-sqlite3) lets us
 * filter at the row level: for each subscription, expand its channels JSON
 * array, keep only entries whose .channel == 'email', and project the
 * recipient. The DB only ever touches subs that actually have email
 * channels.
 *
 * Returns lowercased addresses for case-insensitive comparison.
 */
export function listActiveEmailRecipients(): Set<string> {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT lower(json_extract(je.value, '$.recipient')) AS recipient
       FROM subscriptions s, json_each(s.channels) je
       WHERE s.active = 1
         AND json_extract(je.value, '$.channel') = 'email'
         AND json_extract(je.value, '$.recipient') IS NOT NULL`
    )
    .all() as { recipient: string | null }[];
  const out = new Set<string>();
  for (const r of rows) {
    if (r.recipient) out.add(r.recipient);
  }
  return out;
}

export function deleteSubscription(id: string): boolean {
  const info = getDb()
    .prepare("DELETE FROM subscriptions WHERE id = ?")
    .run(id);
  return info.changes > 0;
}

export function setLastBlock(id: string, block: number): void {
  getDb()
    .prepare("UPDATE subscriptions SET last_block = ? WHERE id = ?")
    .run(block, id);
}

export function recordFire(id: string, when: number): void {
  getDb()
    .prepare(
      "UPDATE subscriptions SET last_fired_at = ?, fire_count = fire_count + 1 WHERE id = ?"
    )
    .run(when, id);
}
