import { describe, it, expect } from "vitest";

// @ts-expect-error — plain .mjs script, no types, imported for its scan logic.
import {
  scanEvent,
  scanContractWhole,
  firedWithin,
} from "../../scripts/measure-template-volume.mjs";

/**
 * The measurement script talks to a public RPC that answers "no" in three
 * different ways: a normal empty result, a response-cap refusal, and a
 * timeout. Those look nothing alike in code and the timeout path is the one
 * that never shows up in a good run — it shipped unhandled at two of three
 * call sites and crashed with `r.result is not iterable`.
 *
 * The chain that made it worth a test: measure crashes → the monthly job opens
 * no PR → volume.json ages past 90 days → the staleness test fails the build.
 * So the RPC is stubbed here and every refusal is exercised deliberately.
 */

const SPAN = 343_648; // ~24h of Arbitrum blocks
const log = (topic0: string) => ({ topics: [topic0] });

/** A stub that replies from a script, one entry per call, in order. */
function replies(...queue: unknown[]) {
  const calls: { from: number; to: number }[] = [];
  const fetchLogs = async ({ from, to }: { from: number; to: number }) => {
    calls.push({ from, to });
    return (queue[Math.min(calls.length - 1, queue.length - 1)] ?? {
      result: [],
    }) as never;
  };
  return { fetchLogs, calls };
}

describe("scanContractWhole", () => {
  it("buckets one unfiltered response by topic0", async () => {
    const { fetchLogs, calls } = replies({
      result: [log("0xaa"), log("0xbb"), log("0xaa")],
    });
    const r = await scanContractWhole({ fetchLogs, address: "0x1", head: 100, span: 50 });
    expect(r.total).toBe(3);
    expect(r.byTopic.get("0xaa")).toBe(2);
    expect(r.byTopic.get("0xbb")).toBe(1);
    // The whole point of the single-request path: one call, not one per event.
    expect(calls).toHaveLength(1);
  });

  it("reports saturation so the caller can fall back", async () => {
    const { fetchLogs } = replies({ saturated: true });
    const r = await scanContractWhole({ fetchLogs, address: "0x1", head: 100, span: 50 });
    expect(r.tooMuch).toBe("saturated");
  });

  it("survives a timeout instead of crashing on r.result", async () => {
    const { fetchLogs } = replies({ timedOut: true });
    // Previously: TypeError: r.result is not iterable.
    const r = await scanContractWhole({ fetchLogs, address: "0x1", head: 100, span: 50 });
    expect(r.tooMuch).toBe("timedOut");
  });

  it("distinguishes the two, because only one implies a busy contract", async () => {
    const sat = await scanContractWhole({
      ...replies({ saturated: true }),
      address: "0x1",
      head: 100,
      span: 50,
    });
    const out = await scanContractWhole({
      ...replies({ timedOut: true }),
      address: "0x1",
      head: 100,
      span: 50,
    });
    expect(sat.tooMuch).not.toBe(out.tooMuch);
  });
});

describe("scanEvent", () => {
  it("counts exactly when the whole span fits in one response", async () => {
    const { fetchLogs } = replies({ result: [log("0xaa"), log("0xaa")] });
    const r = await scanEvent({ fetchLogs, address: "0x1", topic0: "0xaa", head: 1e6, span: SPAN });
    expect(r).toMatchObject({ count: 2, blocksCovered: SPAN, exact: true });
  });

  it("halves the range on saturation and extrapolates from what fits", async () => {
    const { fetchLogs, calls } = replies(
      { saturated: true },
      { saturated: true },
      { result: [log("0xaa")] }
    );
    const r = await scanEvent({ fetchLogs, address: "0x1", topic0: "0xaa", head: 1e6, span: SPAN });
    expect(r.exact).toBe(false);
    expect(r.blocksCovered).toBe(Math.floor(Math.floor(SPAN / 2) / 2));
    expect(calls).toHaveLength(3);
    // Each retry asks for a narrower range than the last.
    expect(calls[1]!.to - calls[1]!.from).toBeLessThan(calls[0]!.to - calls[0]!.from);
  });

  it("narrows on a timeout too, rather than crashing", async () => {
    const { fetchLogs } = replies({ timedOut: true }, { result: [log("0xaa")] });
    // Previously: TypeError: Cannot read properties of undefined (reading 'length').
    const r = await scanEvent({ fetchLogs, address: "0x1", topic0: "0xaa", head: 1e6, span: SPAN });
    expect(r.count).toBe(1);
    expect(r.exact).toBe(false);
  });

  it("returns unknown rather than a number when every range times out", async () => {
    const { fetchLogs } = replies({ timedOut: true });
    const r = await scanEvent({ fetchLogs, address: "0x1", topic0: "0xaa", head: 1e6, span: SPAN });
    // A fabricated count here would be indistinguishable from a measured one
    // once it reached volume.json and rendered as "≈N/day".
    expect(r.unknown).toBe(true);
    expect(r.count).toBeUndefined();
  });

  it("still reports a firehose as the cap when saturation goes all the way down", async () => {
    const { fetchLogs } = replies({ saturated: true });
    const r = await scanEvent({ fetchLogs, address: "0x1", topic0: "0xaa", head: 1e6, span: SPAN });
    // Saturation at the narrowest range is a real measurement — a lower bound.
    expect(r.unknown).toBeUndefined();
    expect(r.count).toBe(10_000);
    expect(r.exact).toBe(false);
  });
});

describe("firedWithin", () => {
  const base = { address: "0x1", topic0: "0xaa", head: 1_000_000, span: 30_000, chunk: 1_000 };

  it("stops at the first window containing a log", async () => {
    const { fetchLogs, calls } = replies({ result: [log("0xaa")] });
    const r = await firedWithin({ fetchLogs, ...base });
    expect(r.status).toBe("alive");
    expect(calls).toHaveLength(1);
  });

  it("reports how recently it fired, not a total it never counted", async () => {
    // Empty for two chunks, then a hit — the caller renders recency from this,
    // because the count only ever covers the one window that was scanned.
    const { fetchLogs } = replies({ result: [] }, { result: [] }, { result: [log("0xaa")] });
    const r = await firedWithin({ fetchLogs, ...base });
    expect(r.status).toBe("alive");
    expect(r.blocksAgo).toBe(2_000);
  });

  it("walks the full span before calling an event silent", async () => {
    const { fetchLogs, calls } = replies({ result: [] });
    const r = await firedWithin({ fetchLogs, ...base });
    expect(r.status).toBe("silent");
    expect(calls).toHaveLength(base.span / base.chunk);
  });

  it("scans a final partial window instead of giving up on it", async () => {
    // A span that isn't a whole number of chunks leaves a remainder narrower
    // than the halving floor. Refusing to request it reported every silent
    // event as unscannable — one step short of the verdict it had earned.
    const { fetchLogs, calls } = replies({ result: [] });
    const r = await firedWithin({ fetchLogs, ...base, span: 30_500 });
    expect(r.status).toBe("silent");
    expect(calls).toHaveLength(31);
    const last = calls.at(-1)!;
    expect(last.to - last.from).toBe(500);
  });

  it("covers the whole requested span exactly once, with no gaps", async () => {
    const { fetchLogs, calls } = replies({ result: [] });
    await firedWithin({ fetchLogs, ...base, span: 30_500 });
    // Windows must abut: each one starts where the previous ended.
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i]!.to).toBe(calls[i - 1]!.from);
    }
    expect(calls[0]!.to).toBe(base.head);
    expect(calls.at(-1)!.from).toBe(base.head - 30_500);
  });

  it("treats saturation as alive", async () => {
    const { fetchLogs } = replies({ saturated: true });
    const r = await firedWithin({ fetchLogs, ...base });
    expect(r.status).toBe("alive");
    expect(r.saturated).toBe(true);
  });

  it("says unknown rather than silent when a window can't be scanned", async () => {
    const { fetchLogs } = replies({ timedOut: true });
    const r = await firedWithin({ fetchLogs, ...base });
    // Counting an unread span as empty would report a live event as DEAD and
    // send someone deleting a perfectly good template.
    expect(r.status).toBe("unknown");
  });

  it("does not crawl the span one floor-width at a time on repeated timeouts", async () => {
    const { fetchLogs, calls } = replies({ timedOut: true });
    await firedWithin({ fetchLogs, ...base, span: 10_000_000, chunk: 343_648 });
    // Bails out on the first unscannable window instead of grinding through
    // 10,000 of them.
    expect(calls.length).toBeLessThan(20);
  });
});
