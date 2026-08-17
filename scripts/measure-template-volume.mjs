#!/usr/bin/env node
/**
 * Measure how often every templated event actually fires on Arbitrum One, and
 * regenerate web/lib/templates/volume.json.
 *
 * `highVolume` used to be a hand-set boolean, which meant it recorded an
 * opinion about a protocol rather than the behaviour of a contract. Opinions
 * age badly: Balancer's Vault swap feed reads "busy" and measures ~240/day on
 * Arbitrum, while Uniswap's position manager reads "your LP activity" and
 * measures several thousand a day across its pre-selected events.
 *
 * Method — a contiguous 24-hour scan, not a sample
 *   The first version of this script sampled twelve 2,000-block windows spread
 *   over a day. That was cheap and wrong at the margin: it put Aave `Supply`
 *   at 620/day, then 1,100/day, against a true 905/day, which straddles the
 *   flag threshold in both directions. Sampling error of ±30% cannot resolve a
 *   boolean cutoff.
 *
 *   So this scans every block of the last 24 hours instead. It is also
 *   *cheaper*, because the old version queried each window twice — once
 *   unfiltered for the contract total, then once per event over the exact same
 *   range, re-fetching data the first call already returned. One unfiltered
 *   request per contract now yields both the total and every per-event count,
 *   which covers most of the catalog in a single call per template.
 *
 *   Only a contract busy enough to blow past the RPC's 10,000-log response cap
 *   needs more: those fall back to one filtered request per event, and an
 *   event that is itself over the cap gets its range halved until it fits and
 *   the rate extrapolated. That loses exactness precisely where it cannot
 *   matter — an event over the cap is running at tens of thousands a day, tens
 *   of times past any threshold. Everything near the threshold is exact, and
 *   `exact: false` is recorded for the rest rather than implied.
 *
 *   A rate of 0 from a full-day scan still means "did not fire today", not
 *   "never fires" — liquidations and governance votes are legitimately quiet.
 *   `--check-liveness` is the answer to that question; see below.
 *
 * Usage
 *   node scripts/measure-template-volume.mjs             # rewrite volume.json
 *   node scripts/measure-template-volume.mjs --dry-run   # print, write nothing
 *   node scripts/measure-template-volume.mjs --check-liveness
 *
 * `--check-liveness` asks a different question: has each pre-selected event
 * fired *at all* in the last 30 days? A daily rate of 0 is benign for a rare
 * event and fatal for a wrong one, and nothing else in the codebase can tell
 * those apart. It caught `TxToL1` on the L2 Gateway Router — present in the
 * ABI, inherited from L2ArbitrumMessenger, described as the withdrawal signal,
 * and never once emitted, because withdrawals do not route through it.
 * Events that are rare by design carry a `quietReason` string in the catalog
 * saying why, which makes each exception a reviewed claim instead of a silent
 * zero.
 *
 * Requires ARB_RPC_URL in .env. Only reads the chain.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { toEventSelector } from "viem";
import dotenv from "dotenv";

dotenv.config();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG = path.join(ROOT, "web/lib/templates/catalog.ts");
const OUT = path.join(ROOT, "web/lib/templates/volume.json");

const RPC = process.env.ARB_RPC_URL;

const DRY_RUN = process.argv.includes("--dry-run");
const LIVENESS = process.argv.includes("--check-liveness");

/** The public RPC refuses any getLogs query matching more than this. */
const RPC_LOG_CAP = 10_000;
/** Give up halving a range below this — the extrapolation stops being useful. */
const MIN_SPAN_BLOCKS = 1_000;
/** How far back --check-liveness looks for any sign of an event. */
const LIVENESS_DAYS = 30;

/**
 * Read the catalog: id, address, and per-event signature + flags.
 *
 * Parsing TypeScript with a regex is normally a bad trade, but the alternative
 * — a build step or a running server — is a worse one for a script meant to be
 * re-run by hand. It is safe here because the failure mode is loud:
 * `templates.test.ts` asserts every catalog event has a measured rate, so a
 * signature this parser misses fails the suite rather than silently defaulting
 * to "quiet".
 */
function readCatalog() {
  const src = readFileSync(CATALOG, "utf8");
  const blocks = src.split(/\n  \{\n    id: "/).slice(1);
  if (blocks.length === 0) throw new Error("no templates parsed from catalog.ts");

  return blocks.map((block) => {
    const id = block.slice(0, block.indexOf('"'));
    const address = /address:\s*"(0x[0-9a-fA-F]{40})"/.exec(block)?.[1];
    if (!address) throw new Error(`no address parsed for template '${id}'`);

    const eventsSrc = block.slice(block.indexOf("events: ["));
    // One entry per `{ signature: ... }` object in the events array.
    const entries = eventsSrc.split(/\n      \{/).slice(1);
    const events = entries.map((entry) => {
      // Long signatures wrap onto their own line, hence the optional break.
      const signature = /signature:\s*\n?\s*"([^"]+)"/.exec(entry)?.[1];
      if (!signature) throw new Error(`unparsed event entry in '${id}'`);
      return {
        signature,
        name: signature.slice(0, signature.indexOf("(")),
        topic0: toEventSelector(`event ${signature}`),
        recommended: /recommended:\s*true/.test(entry),
        // A string, not a flag: the reason is the point. Wraps to its own line
        // as often as not, so the newline is optional.
        quietReason: /quietReason:\s*\n?\s*"([^"]+)"/.exec(entry)?.[1] ?? null,
      };
    });
    if (events.length === 0) throw new Error(`no events parsed for '${id}'`);
    return { id, address, events };
  });
}

let rpcCalls = 0;

async function rpc(method, params, attempts = 4) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    rpcCalls++;
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body = await res.json();
      if (!body.error) return { result: body.result };
      // A saturated range is data, not a failure — it means "over the cap".
      if (/exceeds limit/i.test(body.error.message)) return { saturated: true };
      // A timeout is ambiguous: either the range really is too wide to scan,
      // or the public node is throttling a burst of requests. Retrying the
      // same range distinguishes them, and this loop is the cheaper place to
      // find out — the caller's response is to narrow the range, which costs
      // exactness it may not have needed to give up.
      if (/timed out|timeout|too many requests/i.test(body.error.message)) {
        if (attempt === attempts - 1) return { timedOut: true };
        await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
        continue;
      }
      if (attempt === attempts - 1) return { error: body.error.message };
    } catch (err) {
      if (attempt === attempts - 1) return { error: String(err) };
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  return { error: "exhausted retries" };
}

const hex = (n) => "0x" + n.toString(16);

function getLogs({ address, topic0, from, to }) {
  const filter = { fromBlock: hex(from), toBlock: hex(to), address };
  if (topic0) filter.topics = [topic0];
  return rpc("eth_getLogs", [filter]);
}

/**
 * Count one event over as much of `span` as the RPC will return in a single
 * response, halving the range until it fits. Returns the blocks actually
 * covered so the caller can extrapolate honestly.
 *
 * Saturation and timeout both mean "that range was too much to ask for" and
 * both are answered by narrowing it. They differ in what a narrow-enough range
 * proves: hitting the cap at the floor means a firehose, which is a real
 * measurement, while timing out at the floor means we never got an answer and
 * must say so rather than reporting a number.
 */
export async function scanEvent({ fetchLogs = getLogs, address, topic0, head, span }) {
  let width = span;
  let lastFailure = null;
  while (width >= MIN_SPAN_BLOCKS) {
    const r = await fetchLogs({ address, topic0, from: head - width, to: head });
    if (r.error) throw new Error(r.error);
    if (r.saturated || r.timedOut) {
      lastFailure = r.saturated ? "saturated" : "timedOut";
      width = Math.floor(width / 2);
      continue;
    }
    return { count: r.result.length, blocksCovered: width, exact: width >= span };
  }
  if (lastFailure === "timedOut") {
    // No successful read at any width. A fabricated count here would be
    // indistinguishable from a measured one once it lands in volume.json.
    return { unknown: true };
  }
  // Over the cap even in the narrowest window we will try: a firehose, and
  // far past any threshold that matters.
  return { count: RPC_LOG_CAP, blocksCovered: MIN_SPAN_BLOCKS, exact: false };
}

/**
 * One unfiltered request covering the whole span gives the contract total and
 * every per-event count at once. Returns null when that single request can't
 * answer — the contract is too busy, or the node gave up scanning it — and the
 * caller falls back to narrower per-event requests.
 *
 * `reason` matters downstream: saturation proves the contract emitted at least
 * the response cap, a timeout proves nothing at all, and the contract total
 * recorded for each case has to differ accordingly.
 */
export async function scanContractWhole({ fetchLogs = getLogs, address, head, span }) {
  const r = await fetchLogs({ address, from: head - span, to: head });
  if (r.error) throw new Error(r.error);
  if (r.saturated) return { tooMuch: "saturated" };
  if (r.timedOut) return { tooMuch: "timedOut" };
  const byTopic = new Map();
  for (const log of r.result) {
    byTopic.set(log.topics[0], (byTopic.get(log.topics[0]) ?? 0) + 1);
  }
  return { byTopic, total: r.result.length };
}

/** Two significant figures — day-to-day variance dwarfs the extra digits. */
function round2sf(n) {
  if (n === 0) return 0;
  const mag = Math.pow(10, Math.floor(Math.log10(n)) - 1);
  return Math.round(n / mag) * mag;
}

async function chainInfo() {
  const head = Number((await rpc("eth_blockNumber", [])).result);
  const [now, earlier] = await Promise.all([
    rpc("eth_getBlockByNumber", [hex(head), false]),
    rpc("eth_getBlockByNumber", [hex(head - 200_000), false]),
  ]);
  const secondsPerBlock =
    (Number(now.result.timestamp) - Number(earlier.result.timestamp)) / 200_000;
  return { head, secondsPerBlock, blocksPerDay: 86_400 / secondsPerBlock };
}

// ─── liveness ──────────────────────────────────────────────

/**
 * Has this event fired at all in the last N days?
 *
 * Walks backwards a day at a time and stops at the first sign of life, so a
 * live event costs one request and only a genuinely silent one pays for the
 * full window. Asking for all 30 days at once is tempting and doesn't work:
 * the node times out scanning that far for anything but the rarest events.
 *
 * Saturation counts as alive — an event over the response cap has obviously
 * fired. A timeout narrows the range rather than failing, since it means the
 * span was too wide to scan, not that the answer is unavailable.
 */
export async function firedWithin({
  fetchLogs = getLogs,
  address,
  topic0,
  head,
  span,
  chunk,
}) {
  let to = head;
  const floor = head - span;
  while (to > floor) {
    // The last window is whatever is left, which is routinely narrower than
    // MIN_SPAN_BLOCKS. That floor governs how far a *timeout* may narrow a
    // range, not the smallest range worth asking for — gating the request on
    // it made every fully-walked event report "could not scan" at the tail,
    // one step short of the silent verdict it had just earned.
    let width = Math.min(chunk, to - floor);
    let scanned = false;

    for (;;) {
      const r = await fetchLogs({ address, topic0, from: to - width, to });
      if (r.error) throw new Error(r.error);
      if (r.saturated) {
        return { status: "alive", blocksAgo: head - to, saturated: true };
      }
      if (r.timedOut) {
        if (width <= MIN_SPAN_BLOCKS) break; // nothing left to narrow
        width = Math.max(MIN_SPAN_BLOCKS, Math.floor(width / 2));
        continue;
      }
      if (r.result.length > 0) {
        // `blocksAgo` is the age of the *window* the event was found in, not
        // of the log itself — an upper bound on how long ago it last fired.
        return { status: "alive", blocksAgo: head - to, count: r.result.length };
      }
      scanned = true;
      break;
    }

    if (!scanned) {
      // Timed out even at the narrowest range. Advancing here would count an
      // unread span as empty and could report a live event as dead, so the
      // honest answer is that we don't know.
      return { status: "unknown", blocksAgo: head - to };
    }
    to -= width;
  }
  return { status: "silent" };
}

/**
 * A daily rate of 0 is benign for a rare event and fatal for a wrong one, and
 * nothing else in the codebase can tell those apart.
 */
async function checkLiveness() {
  const templates = readCatalog();
  const { head, blocksPerDay } = await chainInfo();
  const span = Math.round(LIVENESS_DAYS * blocksPerDay);

  console.log(
    `Liveness: pre-selected events over the last ${LIVENESS_DAYS} days ` +
      `(${span.toLocaleString()} blocks)\n`
  );

  const suspect = [];
  const excused = [];
  const unknown = [];

  for (const t of templates) {
    const recommended = t.events.filter((e) => e.recommended);
    if (recommended.length === 0) continue;
    console.log(t.id);
    for (const e of recommended) {
      const r = await firedWithin({
        address: t.address,
        topic0: e.topic0,
        head,
        span,
        chunk: Math.round(blocksPerDay),
      });

      if (r.status === "alive") {
        // The search stops at the first window containing a log, so the count
        // belongs to that window — at most one day — and saying "fired 917x"
        // next to a 30-day header would read as a 30-day total. Report recency
        // instead, which is both true and the thing being asked about.
        const daysAgo = Math.max(1, Math.ceil(r.blocksAgo / blocksPerDay));
        console.log(
          `  ok    ${e.name.padEnd(26)} last fired within ${daysAgo}d`
        );
        continue;
      }

      if (r.status === "unknown") {
        const daysAgo = Math.round(r.blocksAgo / blocksPerDay);
        console.log(
          `  ????  ${e.name.padEnd(26)} could not scan (node timed out ${daysAgo}d back)`
        );
        unknown.push(`${t.id}/${e.name}`);
        continue;
      }

      const mark = e.quietReason ? "rare" : "DEAD";
      console.log(
        `  ${mark}  ${e.name.padEnd(26)} silent for ${LIVENESS_DAYS}d`
      );
      (e.quietReason ? excused : suspect).push(`${t.id}/${e.name}`);
    }
    console.log("");
  }

  console.log(`${rpcCalls} RPC calls\n`);

  if (excused.length > 0) {
    console.log(
      `Quiet, and declared so in the catalog (${excused.length}):\n  ` +
        excused.join("\n  ") +
        "\n"
    );
  }

  if (unknown.length > 0) {
    // Not a verdict either way — the scan didn't complete. Surfaced loudly so
    // a run that couldn't see half the catalog isn't mistaken for a clean one.
    console.log(
      `Could not scan ${unknown.length} pre-selected event(s) — the node timed ` +
        `out repeatedly:\n  ` +
        unknown.join("\n  ") +
        "\n\nThese are neither alive nor dead as far as this run knows. Re-run " +
        "against a less loaded RPC before drawing a conclusion.\n"
    );
  }

  if (suspect.length === 0) {
    console.log(
      unknown.length > 0
        ? "Every event that could be scanned fired at least once."
        : "Every other pre-selected event fired at least once. ✓"
    );
    if (unknown.length > 0) process.exitCode = 1;
    return;
  }

  // Advisory by design: a protocol can go quiet for a month without being
  // broken. This is a prompt to go and look, not a build failure.
  console.log(
    `No sign of ${suspect.length} pre-selected event(s) in ${LIVENESS_DAYS} days:\n  ` +
      suspect.join("\n  ") +
      "\n\nEach is either wrong — the event exists in the ABI but nothing " +
      "emits it, as with TxToL1 on the gateway router — or genuinely rare, " +
      "in which case give it a `quietReason` in the catalog stating why a " +
      "silent month is expected."
  );
  process.exitCode = 1;
}

// ─── volume ────────────────────────────────────────────────

async function measureVolume() {
  const templates = readCatalog();
  const { head, secondsPerBlock, blocksPerDay } = await chainInfo();
  const span = Math.round(blocksPerDay);

  console.log(
    `head ${head} · ${secondsPerBlock.toFixed(3)}s/block · ` +
      `contiguous scan of the last ${span.toLocaleString()} blocks (24h)\n`
  );

  const rates = {};
  const contractTotals = {};
  const inexact = [];

  for (const t of templates) {
    console.log(t.id);
    rates[t.id] = {};

    const whole = await scanContractWhole({ address: t.address, head, span });

    if (!whole.tooMuch) {
      // Cheap path: one request answered everything.
      contractTotals[t.id] = whole.total;
      for (const e of t.events) {
        const count = whole.byTopic.get(e.topic0) ?? 0;
        rates[t.id][e.name] = round2sf(count);
        console.log(
          `  ${e.name.padEnd(26)} ${String(count).padStart(6)}/day  exact`
        );
      }
      console.log(`  (contract emitted ${whole.total} logs of any kind)\n`);
      continue;
    }

    console.log(
      whole.tooMuch === "saturated"
        ? "  (over the response cap unfiltered — scanning per event)"
        : "  (unfiltered scan timed out — scanning per event)"
    );
    for (const e of t.events) {
      const r = await scanEvent({ address: t.address, topic0: e.topic0, head, span });
      if (r.unknown) {
        // Writing a guess here would put a fabricated rate in front of users
        // behind a confident "≈N/day". Fail the run instead; the monthly job
        // opens no PR and the 90-day staleness test is the backstop.
        throw new Error(
          `${t.id}/${e.name}: every range from ${span.toLocaleString()} blocks ` +
            `down to ${MIN_SPAN_BLOCKS.toLocaleString()} timed out. Re-run ` +
            `against a less loaded RPC.`
        );
      }
      const perDay = round2sf((r.count / r.blocksCovered) * blocksPerDay);
      rates[t.id][e.name] = perDay;
      if (!r.exact) inexact.push(`${t.id}/${e.name}`);
      console.log(
        `  ${e.name.padEnd(26)} ${String(perDay).padStart(7)}/day  ${
          r.exact
            ? "exact"
            : `extrapolated from ${r.blocksCovered.toLocaleString()} blocks`
        }`
      );
    }

    if (whole.tooMuch === "saturated") {
      // Saturation proves the contract emitted at least the cap.
      contractTotals[t.id] = RPC_LOG_CAP;
      console.log(`  (contract emitted ≥${RPC_LOG_CAP} logs of any kind)\n`);
    } else {
      // A timeout proves nothing about the count, so claiming the cap here
      // would invent the one number this field exists to report honestly.
      contractTotals[t.id] = null;
      console.log(`  (contract total unknown — unfiltered scan timed out)\n`);
    }
  }

  const output = {
    $comment:
      "Generated by scripts/measure-template-volume.mjs — do not hand-edit. " +
      "Values are events/day on Arbitrum One from a contiguous 24-hour scan, " +
      "rounded to 2 significant figures. 0 means the event did not fire that " +
      "day, not that it never fires — run --check-liveness for that question.",
    measuredAt: new Date().toISOString().slice(0, 10),
    method: {
      mode: "contiguous-24h",
      blocksScanned: span,
      secondsPerBlock: Number(secondsPerBlock.toFixed(3)),
      // Events too busy to fit the RPC response cap, extrapolated from a
      // narrower contiguous range. All are far above any threshold.
      extrapolated: inexact.sort(),
      rpcCalls,
    },
    // Total logs of any kind per template contract over the same span, capped
    // at the RPC limit, or null where the scan couldn't determine it. Context
    // for a human reading a 0 rate — nothing is derived from it, and no test
    // thresholds on it. The check that a pre-selected event actually fires is
    // --check-liveness, which asks the question per event over 30 days rather
    // than inferring it from a contract-wide total.
    contractTotals,
    rates,
  };

  console.log(`${rpcCalls} RPC calls`);

  if (DRY_RUN) {
    console.log(JSON.stringify(output, null, 2));
    return;
  }
  writeFileSync(OUT, JSON.stringify(output, null, 2) + "\n");
  console.log(`wrote ${path.relative(ROOT, OUT)}`);
}

// Only run when invoked directly. The scan functions are exported so their
// failure modes — a saturated range, a node that times out — can be tested
// against a stubbed RPC instead of only being discovered against a real one.
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  if (!RPC) {
    console.error("ARB_RPC_URL is not set (see .env.example)");
    process.exit(1);
  }
  const run = LIVENESS ? checkLiveness : measureVolume;
  run().catch((err) => {
    console.error(`\nmeasurement failed: ${err.message}\n`);
    process.exitCode = 1;
  });
}
