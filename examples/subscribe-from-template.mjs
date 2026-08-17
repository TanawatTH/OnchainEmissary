#!/usr/bin/env node
/**
 * OnchainEmissary — subscribe from a protocol template.
 *
 * A complete, dependency-free integration in one file. Everything it does is
 * two HTTP calls against a public Emissary instance:
 *
 *   GET  /api/templates/<id>   → the curated event set for a known protocol
 *   POST /api/subscriptions    → start delivering those events to a channel
 *
 * There is no account, key, or signup step — that is the whole point of the
 * API, and this script is the shortest proof of it.
 *
 * Usage:
 *   node examples/subscribe-from-template.mjs list
 *   node examples/subscribe-from-template.mjs show aave-v3-pool
 *   node examples/subscribe-from-template.mjs subscribe aave-v3-pool --telegram 123456789
 *   node examples/subscribe-from-template.mjs subscribe arbitrum-core-governor \
 *        --discord https://discord.com/api/webhooks/... --email you@example.com
 *   node examples/subscribe-from-template.mjs status <id>[,<id>...]
 *
 * Channels (at least one required for `subscribe`):
 *   --telegram <chat_id>
 *   --discord <webhook_url>
 *   --email <address>
 *   --x                 no recipient — the server posts from its own account
 *
 * Options:
 *   --api <url>       Emissary base URL (default $EMISSARY_API or http://localhost:3000)
 *   --events A,B,C    Override the template's pre-selected events by name
 *   --all             Subscribe to every event in the template, not just the picks
 *
 * Requires Node 18+ (global fetch).
 */

const DEFAULT_API = process.env.EMISSARY_API ?? "http://localhost:3000";

/**
 * Flags that take no value. Every other flag consumes the next argv entry.
 *
 * `x` is here because the X channel has no recipient — the server posts from
 * the project's own account. Treating it like a valued flag would make
 * `--x --telegram 123` swallow the telegram flag and drop that channel
 * silently, which is the worst possible failure for an alerts client.
 */
const VALUELESS_FLAGS = new Set(["all", "x"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);

    if (VALUELESS_FLAGS.has(key)) {
      if (eq !== -1) throw new Error(`--${key} takes no value`);
      flags[key] = true;
      continue;
    }

    const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    // A missing value, or the next flag standing where a value should be, is
    // an error rather than a silently mis-assigned channel.
    if (value === undefined || (eq === -1 && value.startsWith("--"))) {
      throw new Error(`--${key} needs a value`);
    }
    if (eq === -1) i++;
    flags[key] = value;
  }
  return { positional, flags };
}

/** Unwraps the { ok, data } / { ok, error } envelope every route returns. */
async function call(api, path, init) {
  const res = await fetch(`${api}${path}`, init);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`${path} returned non-JSON (HTTP ${res.status})`);
  }
  if (!body.ok) {
    throw new Error(body.error ?? `${path} failed (HTTP ${res.status})`);
  }
  return body.data;
}

/**
 * Channels are collected from flags. Note X takes no recipient — the server
 * posts from the project's own account — while the rest are addressed
 * per-subscriber. The API enforces this too; mirroring it here just produces a
 * better error message before the round trip.
 */
function collectChannels(flags) {
  const channels = [];
  if (flags.telegram) channels.push({ channel: "telegram", recipient: flags.telegram });
  if (flags.discord) channels.push({ channel: "discord", recipient: flags.discord });
  if (flags.email) channels.push({ channel: "email", recipient: flags.email });
  if (flags.x) channels.push({ channel: "x" });
  return channels;
}

async function cmdList(api) {
  const data = await call(api, "/api/templates");
  console.log(`\n${data.total} templates available at ${api}\n`);
  for (const t of data.templates) {
    const cat = (data.categories[t.category] ?? t.category).padEnd(10);
    console.log(`  ${t.id.padEnd(28)} ${cat} ${t.protocol} — ${t.title}`);
    console.log(
      `  ${" ".repeat(28)} ${" ".repeat(10)} ${t.address}  ` +
        `(${t.recommendedCount}/${t.events.length} pre-selected)`
    );
  }
  console.log("");
}

async function cmdShow(api, id) {
  const { template, recommendedEvents } = await call(api, `/api/templates/${id}`);
  console.log(`\n${template.protocol} — ${template.title}`);
  console.log(`${template.address}  [${template.category}]\n`);
  console.log(`${template.summary}\n`);
  for (const e of template.events) {
    // Print the measured rate for every event, not just the busy ones: the
    // number is what an integrator's users will actually receive, and hiding
    // it below a threshold hides it exactly where the threshold is least sure.
    const rate =
      e.perDay === null || e.perDay === undefined
        ? ""
        : e.perDay === 0
          ? "  (none today)"
          : `  (≈${e.perDay.toLocaleString()}/day)`;
    console.log(`  ${e.recommended ? "◆" : "◇"} ${e.name}${rate}`);
    console.log(`    ${e.signature}`);
    console.log(`    ${e.topic0}`);
    console.log(`    ${e.why}\n`);
  }
  console.log(
    `Pre-selected: ${recommendedEvents.map((e) => e.name).join(", ") || "(none)"}\n`
  );
}

async function cmdSubscribe(api, id, flags) {
  const channels = collectChannels(flags);
  if (channels.length === 0) {
    throw new Error(
      "Pick at least one channel: --telegram <chat_id> | --discord <webhook_url> | --email <address> | --x"
    );
  }

  const { template, recommendedEvents } = await call(api, `/api/templates/${id}`);

  // Three ways to choose events, in precedence order: an explicit --events
  // list, --all, or the template's own picks.
  let events;
  if (flags.events) {
    const wanted = new Set(flags.events.split(",").map((s) => s.trim()));
    events = template.events
      .filter((e) => wanted.has(e.name))
      .map((e) => ({ topic0: e.topic0, name: e.name, signature: e.signature }));
    const found = new Set(events.map((e) => e.name));
    const unknown = [...wanted].filter((n) => !found.has(n));
    if (unknown.length > 0) {
      throw new Error(
        `Not in the ${id} template: ${unknown.join(", ")}. ` +
          `Available: ${template.events.map((e) => e.name).join(", ")}`
      );
    }
  } else if (flags.all) {
    events = template.events.map((e) => ({
      topic0: e.topic0,
      name: e.name,
      signature: e.signature,
    }));
  } else {
    events = recommendedEvents;
  }

  console.log(
    `\nSubscribing to ${events.length} event(s) on ${template.protocol} ` +
      `(${template.address})`
  );
  console.log(`  events:   ${events.map((e) => e.name).join(", ")}`);
  console.log(`  channels: ${channels.map((c) => c.channel).join(", ")}\n`);

  // One POST creates one subscription row per event, all sharing the channels.
  const data = await call(api, "/api/subscriptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contract: template.address, events, channels }),
  });

  console.log(`Created ${data.subscriptions.length} subscription(s):`);
  for (const s of data.subscriptions) {
    console.log(`  ${s.id}  ${s.eventName}`);
  }

  // Subscriptions are identified by id alone — there is no account to look
  // them up under, so an integrator has to persist these to show or cancel
  // them later. The web UI keeps the same list in localStorage.
  const ids = data.subscriptions.map((s) => s.id).join(",");
  console.log(`\nKeep these ids. Check delivery history with:`);
  console.log(`  node examples/subscribe-from-template.mjs status ${ids}\n`);
}

async function cmdStatus(api, ids) {
  const data = await call(api, `/api/subscriptions?ids=${encodeURIComponent(ids)}`);
  if (data.subscriptions.length === 0) {
    console.log("\nNo subscriptions found for those ids.\n");
    return;
  }
  console.log("");
  for (const s of data.subscriptions) {
    const last = s.lastFiredAt ? new Date(s.lastFiredAt).toISOString() : "never";
    console.log(`${s.eventName}  ${s.id}`);
    console.log(`  contract:  ${s.contract}`);
    console.log(`  active:    ${s.active}   fired: ${s.fireCount}x   last: ${last}`);
    for (const d of s.recentDeliveries ?? []) {
      // results is one entry per channel — a delivery can partially fail.
      const outcome = (d.results ?? [])
        .map((r) => `${r.channel}:${r.ok ? "ok" : r.error ?? "failed"}`)
        .join(" ");
      console.log(
        `  delivery:  block ${d.blockNumber}  tx ${String(d.txHash).slice(0, 10)}…  ${outcome}`
      );
    }
    console.log("");
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const api = (flags.api ?? DEFAULT_API).replace(/\/$/, "");
  const [command, arg] = positional;

  switch (command) {
    case "list":
      return cmdList(api);
    case "show":
      if (!arg) throw new Error("Usage: show <template-id>");
      return cmdShow(api, arg);
    case "subscribe":
      if (!arg) throw new Error("Usage: subscribe <template-id> --telegram <chat_id>");
      return cmdSubscribe(api, arg, flags);
    case "status":
      if (!arg) throw new Error("Usage: status <id>[,<id>...]");
      return cmdStatus(api, arg);
    default:
      console.log(
        [
          "",
          "OnchainEmissary template client",
          "",
          "  list                          all protocol templates",
          "  show <id>                     one template, with every event explained",
          "  subscribe <id> --telegram X   start alerts from a template",
          "  status <id>[,<id>]            subscription state + recent deliveries",
          "",
          `API: ${api}  (override with --api or $EMISSARY_API)`,
          "",
        ].join("\n")
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`\nError: ${err.message}\n`);
  process.exitCode = 1;
});
