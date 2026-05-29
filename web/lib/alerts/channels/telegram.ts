import type {
  AlertPayload,
  ChannelSender,
  Destination,
  DeliveryResult,
} from "../types";
import { formatTelegram } from "../formatters";

const API_BASE = "https://api.telegram.org";

// Cap for the in-adapter retry. Telegram occasionally returns retry_after up
// to minutes for flood-wait — those should fail fast and surface in the UI
// rather than block a dispatch slot.
const MAX_INLINE_RETRY_AFTER_SECONDS = 3;

interface TelegramResponse {
  ok: boolean;
  result?: { message_id: number };
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

/**
 * N2: per-chat serialization. With concurrent dispatch (#10), multiple subs
 * routed to the same chat_id can fire in parallel and self-impose Telegram's
 * 1 msg/sec/chat rate limit. We chain sends to the same chat through a
 * Promise so they queue.
 *
 * Promise chains aren't shared across processes — single-instance only. A
 * multi-process deployment should move rate-limit awareness server-side
 * (Redis lease, central queue, etc).
 */
const chatLocks = new Map<string, Promise<unknown>>();

function withChatLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chatLocks.get(chatId) ?? Promise.resolve();
  // Run regardless of whether prev rejected — failures shouldn't poison the
  // chain for the next send.
  const next = prev.then(fn, fn);
  // A1: GC settled entries so the map doesn't grow with every distinct
  // chat_id ever seen. The compare-by-reference avoids dropping a chain that
  // a later caller has already extended (their newer `ref` overwrites this
  // entry; when our older `ref` settles, the get() no longer matches and we
  // leave the entry alone).
  const ref: Promise<unknown> = next
    .catch(() => undefined)
    .finally(() => {
      if (chatLocks.get(chatId) === ref) chatLocks.delete(chatId);
    });
  chatLocks.set(chatId, ref);
  return next;
}

async function postOnce(
  url: string,
  body: object
): Promise<{ status: number; data: TelegramResponse }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as TelegramResponse;
  return { status: res.status, data };
}

export const telegramSender: ChannelSender = {
  channel: "telegram",

  isConfigured() {
    return !!process.env.TELEGRAM_BOT_TOKEN;
  },

  missingConfigReason() {
    if (!process.env.TELEGRAM_BOT_TOKEN) {
      return "TELEGRAM_BOT_TOKEN is not set. Create a bot with @BotFather and add the token to .env.";
    }
    return null;
  },

  async send(
    dest: Destination,
    payload: AlertPayload
  ): Promise<DeliveryResult> {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      return {
        channel: "telegram",
        ok: false,
        error: "Bot token not configured",
      };
    }
    if (!dest.recipient) {
      return {
        channel: "telegram",
        ok: false,
        error: "Missing chat_id (Telegram recipient)",
      };
    }

    const text = formatTelegram(payload);
    const url = `${API_BASE}/bot${token}/sendMessage`;
    const requestBody = {
      chat_id: dest.recipient,
      text,
      parse_mode: "MarkdownV2",
      disable_web_page_preview: false,
    };

    return withChatLock(dest.recipient, async () => {
      try {
        let { status, data } = await postOnce(url, requestBody);

        // N2: honor short retry_after with a single retry. Anything longer is
        // returned as a failure so the dispatch slot doesn't block.
        if (
          (status === 429 || data.error_code === 429) &&
          typeof data.parameters?.retry_after === "number" &&
          data.parameters.retry_after <= MAX_INLINE_RETRY_AFTER_SECONDS
        ) {
          const waitMs = data.parameters.retry_after * 1000 + 100;
          await new Promise((r) => setTimeout(r, waitMs));
          const retry = await postOnce(url, requestBody);
          status = retry.status;
          data = retry.data;
        }

        if (status !== 200 || !data.ok) {
          const reason =
            status === 429 && data.parameters?.retry_after
              ? `rate-limited (retry_after=${data.parameters.retry_after}s)`
              : data.description ?? `HTTP ${status}`;
          return {
            channel: "telegram",
            recipient: dest.recipient,
            ok: false,
            status,
            error: reason,
          };
        }
        return {
          channel: "telegram",
          recipient: dest.recipient,
          ok: true,
          status,
          externalId: data.result?.message_id?.toString(),
        };
      } catch (err) {
        return {
          channel: "telegram",
          recipient: dest.recipient,
          ok: false,
          error: (err as Error).message,
        };
      }
    });
  },
};
