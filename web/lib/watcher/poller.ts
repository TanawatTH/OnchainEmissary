import type { Hex } from "viem";
import { getClient } from "@m1/provider";
import {
  listActiveSubscriptions,
  recordFire,
  setLastBlock,
  type SubscriptionRow,
} from "@/lib/db/subscriptions";
import { claimDelivery, updateDeliveryResults } from "@/lib/db/deliveries";
import { dispatch } from "@/lib/alerts/dispatcher";
import type { AlertPayload, Destination } from "@/lib/alerts/types";

// Cap the per-call block range so RPC providers don't reject the request.
const MAX_RANGE = 2000;
// Cap on logs processed per group per tick. If a fetch returns more than this,
// we deliberately do NOT advance last_block past the unprocessed blocks — the
// remaining logs are picked up on subsequent ticks. (Fixes review #1.)
const MAX_LOGS_PER_FETCH = 200;
// Default confirmation depth. Arbitrum reorgs are rare but not impossible;
// scanning only up to `head - confirmations` avoids firing for blocks that
// might later be replaced. (Fixes review #6.)
const DEFAULT_CONFIRMATIONS = 5;
// Default max parallel dispatches per tick (#10). Sequential dispatch made the
// watcher bottleneck on per-channel network latency — at 500ms/Telegram call
// with 200 logs/tick, sequential takes 100s and we never catch up to head.
// Concurrency 10 brings that to ~10s. Tunable via EMISSARY_DISPATCH_CONCURRENCY.
const DEFAULT_DISPATCH_CONCURRENCY = 10;

/**
 * Tiny bounded-concurrency runner. No external dep.
 * Runs at most `limit` tasks in flight; resolves when all complete.
 *
 * N3: each worker call is wrapped in a try/catch so a throwing worker can't
 * (a) interrupt the other in-flight workers via Promise.all rejection, or
 * (b) leak unhandled rejections. Currently `worker` is documented as
 * non-throwing (dispatch + DB writes have their own catches), but this turns
 * that invariant into a real guard rather than a load-bearing assumption.
 */
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  onError?: (err: unknown, item: T) => void
): Promise<void> {
  if (items.length === 0) return;
  const n = Math.max(1, Math.min(limit, items.length));
  let idx = 0;
  const runners = Array.from({ length: n }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      try {
        await worker(items[i]);
      } catch (err) {
        if (onError) onError(err, items[i]);
        else console.error("[watcher] worker threw:", err);
      }
    }
  });
  await Promise.all(runners);
}

interface LogEvent {
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
  topics: readonly Hex[];
  data: Hex;
  address: Hex;
}

function buildPayload(
  sub: SubscriptionRow,
  log: LogEvent
): AlertPayload {
  const blockNum = Number(log.blockNumber);
  return {
    title: `${sub.eventName} fired on ${sub.contract}`,
    body: `Block ${blockNum} · Tx ${log.transactionHash.slice(0, 10)}…${log.transactionHash.slice(-6)}`,
    contractAddress: sub.contract,
    eventName: sub.eventName,
    eventSignature: sub.eventSignature,
    topic0: sub.topic0,
    link: `https://arbiscan.io/tx/${log.transactionHash}`,
    isTest: false,
    // For X3 (channel-side dedup of duplicate firings).
    txHash: log.transactionHash,
    logIndex: log.logIndex,
  };
}

interface GroupKey {
  // Address logs are emitted from. For proxies this is the proxy itself, not
  // the implementation (logs are recorded at the executing contract).
  emitter: string;
  topic0: string;
}

function groupSubs(
  subs: SubscriptionRow[]
): Map<string, { key: GroupKey; subs: SubscriptionRow[]; fromBlock: number }> {
  const groups = new Map<
    string,
    { key: GroupKey; subs: SubscriptionRow[]; fromBlock: number }
  >();
  for (const s of subs) {
    const k = `${s.contract.toLowerCase()}|${s.topic0}`;
    const existing = groups.get(k);
    const startBlock = (s.lastBlock ?? 0) + 1;
    if (!existing) {
      groups.set(k, {
        key: { emitter: s.contract, topic0: s.topic0 },
        subs: [s],
        fromBlock: startBlock,
      });
    } else {
      existing.subs.push(s);
      existing.fromBlock = Math.min(existing.fromBlock, startBlock);
    }
  }
  return groups;
}

// M4-N: in Next.js dev, HMR re-imports this module periodically. A
// module-local `let running` would become parallel flags in each re-imported
// copy — two ticks could then run concurrently. Pinning the flag on a
// Symbol.for-keyed globalThis slot makes every reload share the same state.
interface PollerState {
  running: boolean;
}
const POLLER_STATE_KEY = Symbol.for("emissary.poller.state");
const pollerState: PollerState = ((g: unknown) => {
  const slots = g as Record<symbol, PollerState>;
  if (!slots[POLLER_STATE_KEY]) {
    slots[POLLER_STATE_KEY] = { running: false };
  }
  return slots[POLLER_STATE_KEY];
})(globalThis);

export interface TickStats {
  subsActive: number;
  groupsScanned: number;
  // R5: number of logs we actually attempted to deliver this tick. May
  // exceed MAX_LOGS_PER_FETCH because we preserve full block boundaries when
  // the cap trips.
  logsProcessed: number;
  // A2 (rename): increments per (sub, log) work item that finished a dispatch
  // attempt, regardless of whether any channel actually succeeded. To count
  // *successful* deliveries, query the deliveries table for rows whose
  // results contain at least one ok=true entry.
  alertsAttempted: number;
  errors: string[];
  headBlock: number;
  scanHead: number;
}

export async function tick(): Promise<TickStats> {
  if (pollerState.running) {
    return {
      subsActive: 0,
      groupsScanned: 0,
      logsProcessed: 0,
      alertsAttempted: 0,
      errors: ["previous tick still running, skipped"],
      headBlock: 0,
      scanHead: 0,
    };
  }
  pollerState.running = true;
  const stats: TickStats = {
    subsActive: 0,
    groupsScanned: 0,
    logsProcessed: 0,
    alertsAttempted: 0,
    errors: [],
    headBlock: 0,
    scanHead: 0,
  };

  try {
    const subs = listActiveSubscriptions();
    stats.subsActive = subs.length;
    if (subs.length === 0) return stats;

    const client = getClient();
    const head = Number(await client.getBlockNumber());
    stats.headBlock = head;

    const confirmations = Math.max(
      0,
      Number(process.env.EMISSARY_CONFIRMATIONS ?? DEFAULT_CONFIRMATIONS)
    );
    const scanHead = head - confirmations;
    stats.scanHead = scanHead;
    if (scanHead <= 0) return stats;

    const groups = groupSubs(subs);

    for (const group of groups.values()) {
      stats.groupsScanned++;
      const from = group.fromBlock;
      if (from > scanHead) continue;
      const requestedTo = Math.min(scanHead, from + MAX_RANGE - 1);

      let logs: LogEvent[];
      try {
        // viem's getLogs has a typed overload for `event:` (decodes the log)
        // and a raw overload for `topics:` (filter-only). The latter is what we
        // want — we already know topic0 by hash and don't need to decode here —
        // but viem doesn't export a single signature covering it. Cast the args
        // through `as any` to bypass the overload picker without giving up
        // type-safety on the return value.
        logs = (await client.getLogs({
          address: group.key.emitter as Hex,
          fromBlock: BigInt(from),
          toBlock: BigInt(requestedTo),
          topics: [group.key.topic0 as Hex],
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any)) as unknown as LogEvent[];
      } catch (err) {
        stats.errors.push(
          `getLogs ${group.key.emitter} ${group.key.topic0}: ${(err as Error).message}`
        );
        continue;
      }

      // #1: If we exceed the cap, only process logs from complete blocks up to
      // a cutoff, and don't advance last_block past unprocessed blocks. Any
      // overflow is picked up on subsequent ticks.
      let effectiveTo = requestedTo;
      let processable = logs;
      if (logs.length > MAX_LOGS_PER_FETCH) {
        // R4: defensive copy — viem returns a plain array today but the
        // contract is "shouldn't be mutated". Avoid surprise if that changes.
        const sorted = [...logs].sort(
          (a, b) => Number(a.blockNumber - b.blockNumber)
        );
        // Find a block boundary at or before MAX_LOGS_PER_FETCH such that we
        // process all logs up to and including that block. The next block (and
        // beyond) is left for the next tick.
        const sliceBlock = Number(sorted[MAX_LOGS_PER_FETCH - 1].blockNumber);
        const cut = sorted.findIndex(
          (l) => Number(l.blockNumber) > sliceBlock
        );
        processable = cut === -1 ? sorted : sorted.slice(0, cut);
        effectiveTo = sliceBlock;
        stats.errors.push(
          `log cap hit for ${group.key.emitter} ${group.key.topic0}: ` +
            `processed up to block ${effectiveTo} (${processable.length}/${logs.length})`
        );
      }

      stats.logsProcessed += processable.length;

      // Tracks the earliest block where a non-recoverable error blocked a sub
      // from making progress. We won't advance past blockedAt[sub] - 1.
      // (Fixes review #2.)
      const blockedAt = new Map<string, number>();

      // #10: Phase 1 — gather + claim sequentially. Claims are tiny SQLite
      // INSERTs (microseconds), so serializing them keeps the unique-index
      // logic simple. Phase 2 below runs dispatches in parallel.
      interface WorkItem {
        sub: SubscriptionRow;
        log: LogEvent;
        destinations: Destination[];
        payload: AlertPayload;
      }
      const work: WorkItem[] = [];

      for (const log of processable) {
        for (const sub of group.subs) {
          if (
            sub.lastBlock !== null &&
            Number(log.blockNumber) <= sub.lastBlock
          ) {
            continue;
          }

          // #3: Pre-claim before dispatch.
          let claimed: boolean;
          try {
            claimed = claimDelivery({
              subscription: sub.id,
              blockNumber: Number(log.blockNumber),
              txHash: log.transactionHash,
              logIndex: log.logIndex,
            });
          } catch (err) {
            stats.errors.push(
              `claim ${sub.id} @${log.blockNumber}: ${(err as Error).message}`
            );
            const block = Number(log.blockNumber);
            const cur = blockedAt.get(sub.id);
            if (cur === undefined || block < cur) blockedAt.set(sub.id, block);
            continue;
          }
          if (!claimed) continue;

          work.push({
            sub,
            log,
            destinations: sub.channels,
            payload: buildPayload(sub, log),
          });
        }
      }

      // Phase 2: parallel dispatch with bounded concurrency.
      const concurrency = Math.max(
        1,
        Number(
          process.env.EMISSARY_DISPATCH_CONCURRENCY ??
            DEFAULT_DISPATCH_CONCURRENCY
        )
      );

      await runWithConcurrency(
        work,
        concurrency,
        async (item) => {
          // R2: dispatch() never throws — per-channel failures arrive as
          // { ok: false, error } entries.
          const results = await dispatch(item.destinations, item.payload);
          // A2: only treat a sub as "fired" if at least one channel actually
          // delivered. All-failed deliveries still record a row with the
          // captured errors so the UI can show "attempted but failed", but
          // fire_count and last_fired_at stay accurate.
          const anySuccess = results.some((r) => r.ok);
          try {
            updateDeliveryResults({
              subscription: item.sub.id,
              txHash: item.log.transactionHash,
              logIndex: item.log.logIndex,
              results,
            });
            if (anySuccess) {
              recordFire(item.sub.id, Date.now());
            }
            stats.alertsAttempted++;
          } catch (err) {
            stats.errors.push(
              `recordResults ${item.sub.id}: ${(err as Error).message}`
            );
            // Row claim succeeded, results write failed. Don't block future
            // blocks — the alert went out and the unique index prevents re-send.
          }
        },
        (err, item) => {
          stats.errors.push(
            `worker ${item.sub.id}: ${(err as Error).message}`
          );
        }
      );

      // Advance last_block per sub, capped by blockedAt if anything failed.
      for (const sub of group.subs) {
        const blocked = blockedAt.get(sub.id);
        const safe = blocked !== undefined ? blocked - 1 : effectiveTo;
        if (safe > (sub.lastBlock ?? -1)) {
          setLastBlock(sub.id, safe);
        }
      }
    }
  } catch (err) {
    stats.errors.push(`tick: ${(err as Error).message}`);
  } finally {
    pollerState.running = false;
  }
  return stats;
}
