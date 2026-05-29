import { getAddress } from "viem";
import {
  createSubscription,
  getSubscriptions,
  countActiveSubscriptions,
  type SubscriptionRow,
} from "@/lib/db/subscriptions";
import { recentDeliveriesForMany } from "@/lib/db/deliveries";
import { isContract } from "@m1/contract/detector";
import { resolveProxy } from "@m1/contract/proxy";
import { getClient } from "@m1/provider";
import { maskDiscordWebhook } from "@/lib/alerts/channels/discord";
import { ok, fail } from "@/lib/api/response";
import type { Channel } from "@/lib/alerts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_CHANNELS: Channel[] = ["telegram", "discord", "email", "x"];

// #9: caps to bound resource use on a permissionless API.
const MAX_EVENTS_PER_REQUEST = 50;
const MAX_CHANNELS_PER_SUB = 10;
const DEFAULT_MAX_ACTIVE_SUBS = 5000;
const RECIPIENT_MAX_LEN = 512;

interface CreateRequest {
  contract?: unknown;
  events?: {
    topic0?: string;
    name?: string;
    signature?: string;
  }[];
  channels?: { channel?: string; recipient?: string }[];
}

/** #7: redact webhook tokens on any read endpoint. */
function redactForRead(sub: SubscriptionRow): SubscriptionRow {
  return {
    ...sub,
    channels: sub.channels.map((c) => {
      if (c.channel === "discord" && c.recipient) {
        return { ...c, recipient: maskDiscordWebhook(c.recipient) };
      }
      return c;
    }),
  };
}

export async function POST(req: Request) {
  let body: CreateRequest;
  try {
    body = (await req.json()) as CreateRequest;
  } catch {
    return fail("Invalid JSON body");
  }

  if (typeof body.contract !== "string") {
    return fail("Missing 'contract' (address)");
  }
  let contract: string;
  try {
    contract = getAddress(body.contract);
  } catch {
    return fail(`Invalid address: ${body.contract}`);
  }

  if (!Array.isArray(body.events) || body.events.length === 0) {
    return fail("Provide at least one event in 'events'");
  }
  if (body.events.length > MAX_EVENTS_PER_REQUEST) {
    return fail(
      `Too many events in one request (max ${MAX_EVENTS_PER_REQUEST})`
    );
  }
  for (const e of body.events) {
    if (
      !e ||
      typeof e.topic0 !== "string" ||
      typeof e.name !== "string" ||
      typeof e.signature !== "string"
    ) {
      return fail("Each event needs {topic0, name, signature}");
    }
  }

  if (!Array.isArray(body.channels) || body.channels.length === 0) {
    return fail("Provide at least one channel");
  }
  if (body.channels.length > MAX_CHANNELS_PER_SUB) {
    return fail(
      `Too many channels per subscription (max ${MAX_CHANNELS_PER_SUB})`
    );
  }
  const channels: { channel: Channel; recipient?: string }[] = [];
  for (const c of body.channels) {
    if (
      !c?.channel ||
      !VALID_CHANNELS.includes(c.channel as Channel)
    ) {
      return fail(`Channel must be one of: ${VALID_CHANNELS.join(", ")}`);
    }
    const channel = c.channel as Channel;
    const recipientRaw =
      typeof c.recipient === "string" ? c.recipient.trim() : "";
    if (recipientRaw.length > RECIPIENT_MAX_LEN) {
      return fail(`recipient too long (max ${RECIPIENT_MAX_LEN})`);
    }

    if (channel === "x") {
      if (recipientRaw.length > 0) {
        return fail(
          "X channel does not accept a per-recipient value — tweets are posted from the project's own account."
        );
      }
      channels.push({ channel });
      continue;
    }

    if (recipientRaw.length === 0) {
      return fail(`Channel ${channel} requires a recipient`);
    }
    channels.push({ channel, recipient: recipientRaw });
  }

  // Capacity check
  const maxActive = Number(
    process.env.EMISSARY_MAX_ACTIVE_SUBS ?? DEFAULT_MAX_ACTIVE_SUBS
  );
  const currentActive = countActiveSubscriptions();
  if (currentActive + body.events.length > maxActive) {
    return fail(
      `Subscription limit reached (${currentActive}/${maxActive}). Operators can raise EMISSARY_MAX_ACTIVE_SUBS.`,
      503
    );
  }

  // M4-V: each RPC call gets its own try/catch so failures are tagged.
  let hasCode: boolean;
  try {
    hasCode = await isContract(contract);
  } catch (err) {
    return fail(
      `Arbitrum RPC error checking contract: ${(err as Error).message}`,
      503
    );
  }
  if (!hasCode) {
    return fail("Address is not a contract on Arbitrum", 404);
  }

  let proxy;
  try {
    proxy = await resolveProxy(contract);
  } catch (err) {
    return fail(
      `Arbitrum RPC error resolving proxy: ${(err as Error).message}`,
      503
    );
  }
  // M4-D/E + N-6: distinguish transient vs definitive impl problems.
  if (proxy.isProxy && proxy.implError) {
    return fail(
      `${proxy.implError} (Retry shortly; this is usually a transient RPC issue.)`,
      503
    );
  }
  if (proxy.isProxy && proxy.implWarning) {
    return fail(
      `${proxy.implWarning} (Use the working proxy / impl address.)`,
      422
    );
  }
  const resolved = proxy.implementationAddress ?? contract;

  let head: bigint;
  try {
    const client = getClient();
    head = await client.getBlockNumber();
  } catch (err) {
    return fail(
      `Arbitrum RPC error reading head block: ${(err as Error).message}`,
      503
    );
  }
  const startBlock = Number(head);

  const created = body.events.map((e) =>
    createSubscription({
      contract,
      resolved,
      topic0: e.topic0!,
      eventName: e.name!,
      eventSignature: e.signature!,
      channels,
      startBlock,
    })
  );

  return ok(
    { subscriptions: created.map(redactForRead) },
    { status: 201 }
  );
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const idsParam = searchParams.get("ids");
  if (!idsParam) {
    return ok({ subscriptions: [] });
  }
  const ids = idsParam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const subs = getSubscriptions(ids);

  const deliveriesBySub = recentDeliveriesForMany(
    subs.map((s) => s.id),
    3
  );

  const result = subs.map((s) => ({
    ...redactForRead(s),
    recentDeliveries: deliveriesBySub.get(s.id) ?? [],
  }));

  return ok({ subscriptions: result });
}
