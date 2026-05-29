export type Channel = "telegram" | "discord" | "email" | "x";

export interface Destination {
  channel: Channel;
  // Channel-specific recipient:
  //   telegram → numeric chat ID (e.g. "123456789")
  //   discord  → full webhook URL
  //   email    → recipient email address
  //   x        → undefined (Pattern A always tweets from project account)
  recipient?: string;
}

export interface AlertPayload {
  title: string;
  body: string;
  contractAddress?: string;
  eventName?: string;
  eventSignature?: string;
  topic0?: string;
  link?: string;
  isTest?: boolean;
  // Carried for channel-side dedup (X3) — multiple subs firing on the same
  // (txHash, logIndex) tuple should produce one tweet, not N.
  txHash?: string;
  logIndex?: number;
}

export interface DeliveryResult {
  channel: Channel;
  recipient?: string;
  ok: boolean;
  error?: string;
  status?: number;
  // Provider-specific identifier of the delivered message (tweet ID, Telegram message_id, etc.)
  externalId?: string;
}

export interface ChannelSender {
  channel: Channel;
  // Returns true when all required env vars are present so dispatcher can
  // surface "not configured" instead of attempting a doomed send.
  isConfigured(): boolean;
  // Human-readable reason a channel is unavailable (for the UI / API).
  missingConfigReason?(): string | null;
  send(dest: Destination, payload: AlertPayload): Promise<DeliveryResult>;
}
