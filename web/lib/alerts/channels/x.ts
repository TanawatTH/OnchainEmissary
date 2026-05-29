import type {
  AlertPayload,
  ChannelSender,
  Destination,
  DeliveryResult,
} from "../types";
import { formatX } from "../formatters";

type V2Client = {
  v2: {
    tweet: (text: string) => Promise<{ data: { id: string; text: string } }>;
  };
};

interface XCreds {
  appKey: string;
  appSecret: string;
  accessToken: string;
  accessSecret: string;
}

function readCreds(): XCreds | null {
  const appKey = process.env.X_API_KEY;
  const appSecret = process.env.X_API_SECRET;
  const accessToken = process.env.X_ACCESS_TOKEN;
  const accessSecret = process.env.X_ACCESS_TOKEN_SECRET;
  if (!appKey || !appSecret || !accessToken || !accessSecret) return null;
  return { appKey, appSecret, accessToken, accessSecret };
}

// N4: no client cache. Constructing per send is cheap and ensures rotated
// credentials take effect without a restart.
async function makeClient(creds: XCreds): Promise<V2Client> {
  const mod = await import("twitter-api-v2");
  const TwitterApi = (
    mod as unknown as { TwitterApi: new (opts: XCreds) => V2Client }
  ).TwitterApi;
  return new TwitterApi(creds);
}

/**
 * X1: single global lock chain.
 *
 * Pattern A means *one* X account posts everything. Parallel tweets through
 * the same account hit two real walls:
 *   - app-level posting rate limits (per-app, per-15min);
 *   - X duplicate-content rejection — back-to-back identical tweets get a
 *     "Status is a duplicate" error and the second call fails.
 *
 * Chaining all xSender.send() calls through one Promise keeps them strictly
 * sequential per process. (Multi-process deploys need a central lease.)
 */
let xLock: Promise<unknown> = Promise.resolve();

function withXLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = xLock.then(fn, fn);
  xLock = next.catch(() => undefined);
  return next;
}

/**
 * X3: dedup of duplicate firings.
 *
 * If subscriptions A, B, C all listen to the same event on the same contract
 * and a tx fires it, every claim records one delivery row (different sub
 * IDs) — but the X content for all three is identical. Tweeting three times
 * burns rate limit and the 2nd/3rd would 403 with "Status is a duplicate".
 *
 * We cache the first tweet ID per (txHash, logIndex). Subsequent sends with
 * the same key short-circuit and return the cached ID — the user still sees
 * "delivered" in their dashboard, pointing at the tweet that was already
 * sent.
 *
 * LRU bound by insertion order (Map preserves it) — capped at MAX_RECENT to
 * keep the cache size predictable under a high-volume contract.
 */
const MAX_RECENT_TWEETS = 1000;
const recentTweets = new Map<string, string>();

function dedupKey(payload: AlertPayload): string | null {
  if (!payload.txHash || payload.logIndex === undefined) return null;
  return `${payload.txHash}:${payload.logIndex}`;
}

function rememberTweet(key: string, id: string): void {
  recentTweets.set(key, id);
  while (recentTweets.size > MAX_RECENT_TWEETS) {
    const first = recentTweets.keys().next().value;
    if (first === undefined) break;
    recentTweets.delete(first);
  }
}

export const xSender: ChannelSender = {
  channel: "x",

  isConfigured() {
    return readCreds() !== null;
  },

  missingConfigReason() {
    if (readCreds() !== null) return null;
    const missing = [
      "X_API_KEY",
      "X_API_SECRET",
      "X_ACCESS_TOKEN",
      "X_ACCESS_TOKEN_SECRET",
    ].filter((k) => !process.env[k]);
    return `X (Twitter) is not configured. Missing: ${missing.join(", ")}.`;
  },

  async send(
    _dest: Destination,
    payload: AlertPayload
  ): Promise<DeliveryResult> {
    const creds = readCreds();
    if (!creds) {
      return {
        channel: "x",
        ok: false,
        error: "X API credentials not configured",
      };
    }

    return withXLock(async () => {
      // Check the dedup cache *inside* the lock — outside, two concurrent
      // sends for the same key could both miss and both try to tweet.
      const key = dedupKey(payload);
      if (key) {
        const existing = recentTweets.get(key);
        if (existing) {
          return {
            channel: "x",
            ok: true,
            externalId: existing,
          };
        }
      }

      const text = formatX(payload);
      try {
        const client = await makeClient(creds);
        const res = await client.v2.tweet(text);
        if (key) rememberTweet(key, res.data.id);
        return {
          channel: "x",
          ok: true,
          externalId: res.data.id,
        };
      } catch (err) {
        const e = err as { message?: string; data?: { detail?: string } };
        return {
          channel: "x",
          ok: false,
          error: e.data?.detail ?? e.message ?? "X API error",
        };
      }
    });
  },
};
