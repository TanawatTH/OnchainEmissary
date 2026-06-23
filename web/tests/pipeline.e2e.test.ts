import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Mock the chain boundary ────────────────────────────────────────────────
// `hoisted` is evaluated before the module imports below, so the @m1/provider
// mock is wired in before the poller imports getClient. Each test swaps
// `holder.client` to script the chain for that scenario.
const holder = vi.hoisted(() => ({ client: null as any }));
vi.mock("@m1/provider", () => ({ getClient: () => holder.client }));

// ── Isolate state ──────────────────────────────────────────────────────────
// getDb() reads EMISSARY_DB_PATH lazily, so setting it here (module body runs
// after the hoisted imports) is safe — nothing opens the DB at import time.
const DB_PATH = path.join(os.tmpdir(), `emissary-pipeline-${process.pid}.db`);
process.env.EMISSARY_DB_PATH = DB_PATH;
process.env.EMISSARY_CONFIRMATIONS = "0"; // scan right up to head in tests
process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";

import {
  createSubscription,
  getSubscription,
  setLastBlock,
} from "@/lib/db/subscriptions";
import { recentDeliveriesFor } from "@/lib/db/deliveries";
import { tick } from "@/lib/watcher/poller";

const TRANSFER_TOPIC0 =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const CONTRACT = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"; // USDC.e on Arbitrum

interface FakeLog {
  blockNumber: bigint;
  transactionHash: `0x${string}`;
  logIndex: number;
  topics: `0x${string}`[];
  data: `0x${string}`;
  address: `0x${string}`;
}

function makeLog(block: number, txSuffix: string, logIndex = 0): FakeLog {
  return {
    blockNumber: BigInt(block),
    transactionHash: `0x${txSuffix.padStart(64, "0")}` as `0x${string}`,
    logIndex,
    topics: [TRANSFER_TOPIC0 as `0x${string}`],
    data: "0x" as `0x${string}`,
    address: CONTRACT as `0x${string}`,
  };
}

// A minimal viem-shaped client. getLogs honours address/topic0/block-range
// filtering so the poller's grouping + range logic runs for real.
function makeClient(head: number, logs: FakeLog[]) {
  return {
    getBlockNumber: async () => BigInt(head),
    getLogs: async (args: any): Promise<FakeLog[]> => {
      const addr = String(args.address).toLowerCase();
      const topic0 = Array.isArray(args.topics) ? args.topics[0] : undefined;
      const from = Number(args.fromBlock);
      const to = Number(args.toBlock);
      return logs.filter((l) => {
        const b = Number(l.blockNumber);
        return (
          l.address.toLowerCase() === addr &&
          l.topics[0] === topic0 &&
          b >= from &&
          b <= to
        );
      });
    },
  };
}

// Telegram delivery is the external boundary — mock fetch, capture the call.
function okFetch(messageId = 42) {
  return vi.fn(async () =>
    new Response(JSON.stringify({ ok: true, result: { message_id: messageId } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
}

function rmDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(DB_PATH + suffix);
    } catch {
      /* not there */
    }
  }
}

beforeAll(() => rmDb());
afterAll(() => rmDb());
beforeEach(() => {
  vi.unstubAllGlobals();
  holder.client = null;
});

describe("full alert pipeline: subscribe → detect → dispatch → record", () => {
  it("delivers a matching log to Telegram and records the delivery", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    holder.client = makeClient(1000, [makeLog(950, "abc123")]);

    const sub = createSubscription({
      contract: CONTRACT,
      resolved: CONTRACT,
      topic0: TRANSFER_TOPIC0,
      eventName: "Transfer",
      eventSignature: "Transfer(address,address,uint256)",
      channels: [{ channel: "telegram", recipient: "555000111" }],
      startBlock: 900,
    });

    const stats = await tick();

    // The detection leg saw and processed exactly one log.
    expect(stats.logsProcessed).toBe(1);
    expect(stats.alertsAttempted).toBe(1);
    expect(stats.errors).toEqual([]);

    // The delivery leg actually called the Telegram API with the right chat.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/bottest-bot-token/sendMessage");
    const body = JSON.parse(String(init.body));
    expect(body.chat_id).toBe("555000111");
    expect(String(body.text)).toContain("Transfer");

    // The DB recorded a successful delivery and advanced watcher state.
    const after = getSubscription(sub.id)!;
    expect(after.fireCount).toBe(1);
    expect(after.lastBlock).toBe(1000); // advanced to scanHead (head - 0 conf)

    const deliveries = recentDeliveriesFor(sub.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].results[0]).toMatchObject({
      channel: "telegram",
      ok: true,
      externalId: "42",
    });
  });

  it("never double-delivers the same log (at-most-once via claim dedup)", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    holder.client = makeClient(1000, [makeLog(950, "dedup1")]);

    const sub = createSubscription({
      contract: CONTRACT,
      resolved: CONTRACT,
      topic0: TRANSFER_TOPIC0,
      eventName: "Transfer",
      eventSignature: "Transfer(address,address,uint256)",
      channels: [{ channel: "telegram", recipient: "999" }],
      startBlock: 900,
    });

    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Rewind the watch position so the same log is re-scanned. The unique
    // delivery index must suppress a second send.
    fetchMock.mockClear();
    setLastBlock(sub.id, 900);
    await tick();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSubscription(sub.id)!.fireCount).toBe(1);
    expect(recentDeliveriesFor(sub.id)).toHaveLength(1);
  });

  it("records a failed delivery without counting it as a fire", async () => {
    const failFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: false, error_code: 400, description: "chat not found" }),
        { status: 400, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", failFetch);
    holder.client = makeClient(1000, [makeLog(950, "fail01")]);

    const sub = createSubscription({
      contract: CONTRACT,
      resolved: CONTRACT,
      topic0: TRANSFER_TOPIC0,
      eventName: "Transfer",
      eventSignature: "Transfer(address,address,uint256)",
      channels: [{ channel: "telegram", recipient: "deadchat" }],
      startBlock: 900,
    });

    await tick();

    const after = getSubscription(sub.id)!;
    // an all-failed dispatch still records the attempt, but fire_count and
    // last_fired_at stay accurate (no successful channel).
    expect(after.fireCount).toBe(0);
    expect(after.lastFiredAt).toBeNull();

    const deliveries = recentDeliveriesFor(sub.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].results[0].ok).toBe(false);
  });

  it("does not fire for logs inside the confirmation buffer", async () => {
    process.env.EMISSARY_CONFIRMATIONS = "5";
    try {
      const fetchMock = okFetch();
      vi.stubGlobal("fetch", fetchMock);
      // Log sits at block 998; head is 1000, so scanHead = 995 — below the log.
      holder.client = makeClient(1000, [makeLog(998, "tooNew")]);

      const sub = createSubscription({
        contract: CONTRACT,
        resolved: CONTRACT,
        topic0: TRANSFER_TOPIC0,
        eventName: "Transfer",
        eventSignature: "Transfer(address,address,uint256)",
        channels: [{ channel: "telegram", recipient: "111" }],
        startBlock: 990,
      });

      const stats = await tick();
      expect(stats.scanHead).toBe(995);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getSubscription(sub.id)!.fireCount).toBe(0);
    } finally {
      process.env.EMISSARY_CONFIRMATIONS = "0";
    }
  });
});
