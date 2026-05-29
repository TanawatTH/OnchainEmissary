import type {
  AlertPayload,
  ChannelSender,
  Destination,
  DeliveryResult,
} from "../types";
import { formatDiscord } from "../formatters";

const ALLOWED_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
]);

// D1: cap for the in-adapter retry. Discord 429s can carry retry_after up to
// many seconds — those should surface as failures rather than block a
// dispatch slot.
const MAX_INLINE_RETRY_AFTER_SECONDS = 3;

function isValidWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    if (!ALLOWED_HOSTS.has(u.hostname)) return false;
    // #14: anchor at end + reject query strings.
    if (u.search.length > 0) return false;
    return /^\/api\/webhooks\/\d+\/[\w-]+$/.test(u.pathname);
  } catch {
    return false;
  }
}

// #7: mask the token portion when surfacing webhook URLs via read APIs.
export function maskDiscordWebhook(url: string): string {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^(\/api\/webhooks\/\d+)\/([\w-]+)$/);
    if (!m) return url;
    const tail = m[2];
    const masked =
      tail.length > 8 ? `${tail.slice(0, 4)}…${tail.slice(-4)}` : "…";
    return `${u.protocol}//${u.host}${m[1]}/${masked}`;
  } catch {
    return url;
  }
}

/**
 * D1: per-webhook serialization, mirroring the Telegram pattern. Discord
 * applies per-route (per-webhook-URL) rate limits — parallel dispatches to
 * the same webhook can self-impose a 429. Chaining sends through a Promise
 * per webhook url keeps them in order without blocking sends to other
 * webhooks.
 *
 * GC pattern mirrors A1: settled chains delete themselves, compare-by-ref
 * to keep newer callers' chains alive.
 */
const webhookLocks = new Map<string, Promise<unknown>>();

function withWebhookLock<T>(
  url: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = webhookLocks.get(url) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const ref: Promise<unknown> = next
    .catch(() => undefined)
    .finally(() => {
      if (webhookLocks.get(url) === ref) webhookLocks.delete(url);
    });
  webhookLocks.set(url, ref);
  return next;
}

interface DiscordResponse {
  id?: string;
  message?: string;
  // Discord returns retry_after in seconds as a float.
  retry_after?: number;
  global?: boolean;
}

async function postOnce(
  url: string,
  body: object
): Promise<{ status: number; data: DiscordResponse; retryAfterHeader: string | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let data: DiscordResponse;
  try {
    data = (await res.json()) as DiscordResponse;
  } catch {
    data = {};
  }
  return {
    status: res.status,
    data,
    retryAfterHeader: res.headers.get("retry-after"),
  };
}

export const discordSender: ChannelSender = {
  channel: "discord",

  isConfigured() {
    return true;
  },

  missingConfigReason() {
    return null;
  },

  async send(
    dest: Destination,
    payload: AlertPayload
  ): Promise<DeliveryResult> {
    if (!dest.recipient) {
      return {
        channel: "discord",
        ok: false,
        error: "Missing Discord webhook URL",
      };
    }
    if (!isValidWebhook(dest.recipient)) {
      return {
        channel: "discord",
        ok: false,
        error: "Recipient is not a valid Discord webhook URL",
      };
    }

    const { content, embeds } = formatDiscord(payload);
    // ?wait=true makes Discord return the created message object so we can
    // capture the message ID and confirm successful delivery (vs the default
    // 204-no-body response).
    const url = `${dest.recipient}?wait=true`;
    const body = {
      username: "OnchainEmissary",
      content,
      embeds,
    };

    return withWebhookLock(dest.recipient, async () => {
      try {
        let { status, data, retryAfterHeader } = await postOnce(url, body);

        if (status === 429) {
          // Discord puts retry_after in the JSON (seconds, float) and also in
          // the standard Retry-After header. Prefer the JSON value.
          const retryAfter =
            typeof data.retry_after === "number"
              ? data.retry_after
              : retryAfterHeader
                ? Number(retryAfterHeader)
                : null;
          if (
            retryAfter !== null &&
            retryAfter > 0 &&
            retryAfter <= MAX_INLINE_RETRY_AFTER_SECONDS
          ) {
            await new Promise((r) => setTimeout(r, retryAfter * 1000 + 100));
            const retry = await postOnce(url, body);
            status = retry.status;
            data = retry.data;
            retryAfterHeader = retry.retryAfterHeader;
          }
        }

        if (status < 200 || status >= 300) {
          const reason =
            status === 429 && data.retry_after !== undefined
              ? `rate-limited (retry_after=${data.retry_after}s)`
              : data.message ?? `HTTP ${status}`;
          return {
            channel: "discord",
            ok: false,
            status,
            error: reason,
          };
        }

        return {
          channel: "discord",
          ok: true,
          status,
          externalId: data.id,
        };
      } catch (err) {
        return {
          channel: "discord",
          ok: false,
          error: (err as Error).message,
        };
      }
    });
  },
};
