import { getAddress } from "viem";
import { dispatch } from "@/lib/alerts/dispatcher";
import { listActiveEmailRecipients } from "@/lib/db/subscriptions";
import type {
  AlertPayload,
  Channel,
  Destination,
  DeliveryResult,
} from "@/lib/alerts/types";
import { ok, fail } from "@/lib/api/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_CHANNELS: Channel[] = ["telegram", "discord", "email", "x"];

/**
 * Issue-B follow-up: every email failure surfaced through /api/alerts/test
 * uses this exact string, regardless of whether the failure happened in the
 * pre-dispatch authorization check or in the SMTP adapter. The watcher and
 * the deliveries table still record specific SMTP errors for debugging — only
 * the test endpoint's response is normalized, so the surface that's exposed
 * to anonymous probing has no useful side-channel.
 */
const GENERIC_EMAIL_FAILURE = "Delivery failed";

// Issue-A: Solidity identifier rules. Real verified contracts emit events
// whose name matches the first regex; signatures look like name(type,type).
// Anything else either isn't a real event or is an attempted injection
// (URLs, prose, HTML) into our DKIM-signed email body — we drop the field
// rather than rendering it.
const SOLIDITY_NAME = /^[a-zA-Z$_][a-zA-Z0-9$_]*$/;
const SOLIDITY_EVENT_SIG = /^[a-zA-Z$_][a-zA-Z0-9$_]*\([\w[\],()]*\)$/;
// topic0 is keccak256 — exactly 32 bytes hex.
const TOPIC_HASH = /^0x[0-9a-fA-F]{64}$/;

interface TestRequest {
  destinations?: { channel?: string; recipient?: string }[];
  payload?: {
    contractAddress?: string;
    eventName?: string;
    eventSignature?: string;
    topic0?: string;
  };
}

function validIdentifier(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  const trimmed = s.trim();
  if (!SOLIDITY_NAME.test(trimmed)) return undefined;
  return trimmed;
}

function validSignature(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  const trimmed = s.trim();
  if (!SOLIDITY_EVENT_SIG.test(trimmed)) return undefined;
  return trimmed;
}

function validTopic(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  const trimmed = s.trim();
  if (!TOPIC_HASH.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

function validAddress(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  try {
    return getAddress(s.trim());
  } catch {
    return undefined;
  }
}

export async function POST(req: Request) {
  let body: TestRequest;
  try {
    body = (await req.json()) as TestRequest;
  } catch {
    return fail("Invalid JSON body");
  }

  if (!Array.isArray(body.destinations) || body.destinations.length === 0) {
    return fail("Provide at least one destination in 'destinations'");
  }

  // Phase 1: classify destinations into ones we'll actually dispatch vs
  // ones that get a synthetic per-channel failure recorded directly into
  // the results array. (Issue-B: this is how we make "unknown email" and
  // "valid email but SMTP error" look identical to a probing attacker.)
  const dispatchDestinations: Destination[] = [];
  const preBlocked: DeliveryResult[] = [];
  let knownEmails: Set<string> | null = null;

  for (const raw of body.destinations) {
    if (
      typeof raw?.channel !== "string" ||
      !VALID_CHANNELS.includes(raw.channel as Channel)
    ) {
      return fail(
        `Each destination needs channel ∈ ${VALID_CHANNELS.join(", ")}`
      );
    }
    const channel = raw.channel as Channel;
    const recipient =
      typeof raw.recipient === "string" ? raw.recipient.trim() : "";

    if (channel === "x") {
      return fail(
        "X channel cannot be tested via /api/alerts/test — subscribe and the next real event will deliver."
      );
    }

    if (channel === "email") {
      if (!recipient) {
        return fail("Email channel requires a recipient");
      }
      if (knownEmails === null) {
        knownEmails = listActiveEmailRecipients();
      }
      // Issue-B: don't reject the whole request. Push a synthetic per-channel
      // failure with the SAME generic error string we'll use to mask real
      // SMTP errors below (see `normalizeEmailFailure`). To a probing
      // attacker, "address not registered" and "address registered but SMTP
      // rejected" both look identical: HTTP 200, same envelope shape, same
      // result keys, same generic "Delivery failed" message. The only
      // distinguishable outcome is a true ok:true success — which is also
      // the only outcome the user expects to see for their own subscribed
      // address, so leaking that is fine.
      if (!knownEmails.has(recipient.toLowerCase())) {
        preBlocked.push({
          channel: "email",
          recipient,
          ok: false,
          error: GENERIC_EMAIL_FAILURE,
        });
        continue;
      }
    } else if (recipient.length === 0) {
      return fail(`Channel ${channel} requires a recipient`);
    }

    dispatchDestinations.push({
      channel,
      recipient: recipient.length > 0 ? recipient : undefined,
    });
  }

  // Issue-A: only well-formed Solidity identifiers and checksummed addresses
  // flow into the rendered template. Anything else gets silently dropped to
  // undefined so the template falls back to the channel-agnostic default
  // copy. Title/body are NEVER user-controlled.
  const ctx = body.payload ?? {};
  const contractAddress = validAddress(ctx.contractAddress);
  const eventName = validIdentifier(ctx.eventName);
  const eventSignature = validSignature(ctx.eventSignature);
  const topic0 = validTopic(ctx.topic0);

  const payload: AlertPayload = {
    title: eventName
      ? `Test: ${eventName}${contractAddress ? ` on ${contractAddress}` : ""}`
      : "Test alert from OnchainEmissary",
    body: eventSignature
      ? `Delivery test for ${eventSignature}. When this event fires onchain, alerts will look like this.`
      : "Delivery test from OnchainEmissary. If you can see this, your channel is wired up correctly.",
    contractAddress,
    eventName,
    eventSignature,
    topic0,
    isTest: true,
  };

  const dispatched =
    dispatchDestinations.length > 0
      ? await dispatch(dispatchDestinations, payload)
      : [];

  // Issue-B follow-up: replace specific SMTP error strings with the same
  // generic phrasing the synthetic preBlocked entries use. Successful sends
  // (ok:true) pass through unchanged. Other channels (Discord, Telegram, X)
  // pass through unchanged — only email is sensitive to enumeration because
  // only email gates on subscriber existence.
  const normalized = dispatched.map((r) => {
    if (r.channel === "email" && !r.ok) {
      return { ...r, error: GENERIC_EMAIL_FAILURE };
    }
    return r;
  });

  // M4-I: always 200 — per-channel ok carries failures.
  return ok({ results: [...preBlocked, ...normalized] });
}
