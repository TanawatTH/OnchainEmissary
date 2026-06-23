import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Mock the chain-touching M1 helpers the route calls before creating a sub.
const holder = vi.hoisted(() => ({
  isContract: true,
  proxy: { isProxy: false } as Record<string, unknown>,
  head: 1000n,
}));
vi.mock("@m1/contract/detector", () => ({
  isContract: async () => holder.isContract,
}));
vi.mock("@m1/contract/proxy", () => ({
  resolveProxy: async () => holder.proxy,
}));
vi.mock("@m1/provider", () => ({
  getClient: () => ({ getBlockNumber: async () => holder.head }),
}));

const DB_PATH = path.join(os.tmpdir(), `emissary-route-${process.pid}.db`);
process.env.EMISSARY_DB_PATH = DB_PATH;

import { POST, GET } from "@/app/api/subscriptions/route";
import { getSubscription } from "@/lib/db/subscriptions";

const CONTRACT = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const TRANSFER_TOPIC0 =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function postReq(body: unknown): Request {
  return new Request("http://localhost/api/subscriptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const validBody = {
  contract: CONTRACT,
  events: [
    {
      topic0: TRANSFER_TOPIC0,
      name: "Transfer",
      signature: "Transfer(address,address,uint256)",
    },
  ],
  channels: [{ channel: "telegram", recipient: "555000111" }],
};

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

describe("POST /api/subscriptions (alert setup)", () => {
  it("creates a subscription and persists it (permissionless — no auth)", async () => {
    const res = await POST(postReq(validBody));
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.subscriptions).toHaveLength(1);

    const created = json.data.subscriptions[0];
    expect(created.contract).toBe(CONTRACT);
    expect(created.topic0).toBe(TRANSFER_TOPIC0);
    // startBlock captured from the (mocked) chain head.
    expect(created.lastBlock).toBe(1000);

    // Round-trips through the real SQLite layer.
    const fromDb = getSubscription(created.id);
    expect(fromDb).not.toBeNull();
    expect(fromDb!.eventName).toBe("Transfer");
    expect(fromDb!.active).toBe(true);
  });

  it("rejects a malformed address with 400", async () => {
    const res = await POST(postReq({ ...validBody, contract: "0xnope" }));
    expect(res.status).toBe(400);
    expect((await res.json()).ok).toBe(false);
  });

  it("rejects a non-contract (EOA) address with 404", async () => {
    holder.isContract = false;
    try {
      const res = await POST(postReq(validBody));
      expect(res.status).toBe(404);
    } finally {
      holder.isContract = true;
    }
  });

  it("rejects a subscription with no channels", async () => {
    const res = await POST(postReq({ ...validBody, channels: [] }));
    expect(res.status).toBe(400);
  });
});

describe("GET /api/subscriptions", () => {
  it("returns subscriptions by id", async () => {
    const created = await (await POST(postReq(validBody))).json();
    const id = created.data.subscriptions[0].id;

    const res = await GET(
      new Request(`http://localhost/api/subscriptions?ids=${id}`)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.subscriptions).toHaveLength(1);
    expect(json.data.subscriptions[0].id).toBe(id);
    // New subscriptions carry an empty delivery history.
    expect(json.data.subscriptions[0].recentDeliveries).toEqual([]);
  });

  it("returns an empty list when no ids are given", async () => {
    const res = await GET(new Request("http://localhost/api/subscriptions"));
    const json = await res.json();
    expect(json.data.subscriptions).toEqual([]);
  });
});
