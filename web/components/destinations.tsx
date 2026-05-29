"use client";

import { useEffect, useState } from "react";

type Channel = "telegram" | "discord" | "email" | "x";

interface ChannelStatus {
  channel: Channel;
  configured: boolean;
  reason: string | null;
}

interface DeliveryResult {
  channel: Channel;
  recipient?: string;
  ok: boolean;
  error?: string;
  status?: number;
  externalId?: string;
}

interface ChannelMeta {
  label: string;
  needsRecipient: boolean;
  placeholder: string;
  helper: string;
  icon: () => React.ReactElement;
}

function IconTelegram() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="m21.5 4.5-3 16-7-5.5-3.5 3v-4.5l11-8.5-13 7.5-3-1L21.5 4.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function IconDiscord() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="M19 5.5A14 14 0 0 0 14.7 4l-.4.9a12.4 12.4 0 0 0-4.6 0L9.3 4A14 14 0 0 0 5 5.5C2 10 1.3 14.2 1.7 18.4c2 1.5 4 2.4 5.9 3l1-1.5a8.5 8.5 0 0 1-2-1l.5-.4a10.5 10.5 0 0 0 9.8 0l.5.4c-.6.4-1.3.7-2 1l1 1.5c2-.6 4-1.5 5.9-3 .4-5-.7-9.1-3.3-13ZM8.7 15.5c-1.1 0-2-1-2-2.3 0-1.2.9-2.3 2-2.3s2 1 2 2.3c0 1.3-.9 2.3-2 2.3Zm6.6 0c-1.1 0-2-1-2-2.3 0-1.2.9-2.3 2-2.3s2 1 2 2.3c0 1.3-.9 2.3-2 2.3Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function IconMail() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <rect
        x="3"
        y="5"
        width="18"
        height="14"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path d="m3 7 9 6 9-6" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}
function IconX() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
      <path d="M18.244 2H21.5l-7.5 8.575L23 22h-6.83l-5.36-7.012L4.7 22H1.44l8.05-9.2L1 2h7.005l4.85 6.4L18.244 2Zm-1.2 18h1.81L7.05 4H5.12l11.924 16Z" />
    </svg>
  );
}

const CHANNEL_META: Record<Channel, ChannelMeta> = {
  telegram: {
    label: "Telegram",
    needsRecipient: true,
    placeholder: "123456789",
    helper:
      "Your chat_id. DM your bot once, then visit api.telegram.org/bot<TOKEN>/getUpdates.",
    icon: IconTelegram,
  },
  discord: {
    label: "Discord",
    needsRecipient: true,
    placeholder: "https://discord.com/api/webhooks/.../...",
    helper:
      "Server Settings → Integrations → Webhooks → New Webhook → Copy URL.",
    icon: IconDiscord,
  },
  email: {
    label: "Email",
    needsRecipient: true,
    placeholder: "you@example.com",
    helper: "Sent via the project's configured SMTP relay.",
    icon: IconMail,
  },
  x: {
    label: "X / Twitter",
    needsRecipient: false,
    placeholder: "",
    helper:
      "Tweets are posted publicly from the project's own X handle (Pattern A).",
    icon: IconX,
  },
};

const CHANNELS: Channel[] = ["telegram", "discord", "email", "x"];

interface DestinationsProps {
  contextAddress?: string;
  selectedEvents?: {
    name: string;
    signature: string;
    topicHash: string;
  }[];
  onSubscribed?: (ids: string[]) => void;
}

export function Destinations({
  contextAddress,
  selectedEvents,
  onSubscribed,
}: DestinationsProps) {
  const contextEvent = selectedEvents?.[0];
  const [statuses, setStatuses] = useState<ChannelStatus[]>([]);
  const [enabled, setEnabled] = useState<Record<Channel, boolean>>({
    telegram: false,
    discord: false,
    email: false,
    x: false,
  });
  const [recipients, setRecipients] = useState<Record<Channel, string>>({
    telegram: "",
    discord: "",
    email: "",
    x: "",
  });
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState<DeliveryResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subscribing, setSubscribing] = useState(false);
  const [subscribeMsg, setSubscribeMsg] = useState<string | null>(null);
  // M2-C: brief cooldown after a successful subscribe so a double-click
  // doesn't fire two POSTs and create duplicate rows on the server.
  const [subscribeCooldown, setSubscribeCooldown] = useState(false);

  // M2-A: refresh channel statuses on mount, on window focus, and every 60s
  // so env-var changes propagate without a hard reload.
  useEffect(() => {
    let cancelled = false;
    function refresh() {
      fetch("/api/alerts/status")
        .then((r) => r.json())
        .then((env) => {
          if (cancelled) return;
          const channels = env?.data?.channels ?? env?.channels ?? [];
          setStatuses(channels);
        })
        .catch(() => {});
    }
    refresh();
    const interval = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  const statusOf = (c: Channel) => statuses.find((s) => s.channel === c);

  const activeDestinations = CHANNELS.filter((c) => {
    if (!enabled[c]) return false;
    const meta = CHANNEL_META[c];
    if (meta.needsRecipient && recipients[c].trim().length === 0) return false;
    return true;
  });

  const canSend = activeDestinations.length > 0 && !sending;

  async function sendTest() {
    setSending(true);
    setError(null);
    setResults(null);
    try {
      const res = await fetch("/api/alerts/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          destinations: activeDestinations.map((c) => ({
            channel: c,
            recipient: CHANNEL_META[c].needsRecipient
              ? recipients[c].trim()
              : undefined,
          })),
          payload: {
            title: contextEvent
              ? `Test: ${contextEvent.name} on ${contextAddress}`
              : "Test alert from OnchainEmissary",
            body: contextEvent
              ? `This is a delivery test for ${contextEvent.signature}. When this event fires onchain, alerts will look like this.`
              : "If you can see this, your channel is wired up correctly.",
            contractAddress: contextAddress,
            eventName: contextEvent?.name,
            eventSignature: contextEvent?.signature,
            topic0: contextEvent?.topicHash,
          },
        }),
      });
      const env = await res.json();
      if (env.ok && env.data?.results) {
        setResults(env.data.results as DeliveryResult[]);
      } else if (!env.ok) {
        setError(env.error ?? `Request failed (${res.status})`);
      } else {
        setResults([]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function subscribe() {
    if (!contextAddress || !selectedEvents || selectedEvents.length === 0) {
      setSubscribeMsg(
        "Select at least one event in section 02 before subscribing."
      );
      return;
    }
    if (activeDestinations.length === 0) {
      setSubscribeMsg(
        "Enable a configured channel and add a recipient first."
      );
      return;
    }
    setSubscribing(true);
    setSubscribeMsg(null);
    setError(null);
    try {
      const res = await fetch("/api/subscriptions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contract: contextAddress,
          events: selectedEvents.map((e) => ({
            topic0: e.topicHash,
            name: e.name,
            signature: e.signature,
          })),
          channels: activeDestinations.map((c) => ({
            channel: c,
            recipient: CHANNEL_META[c].needsRecipient
              ? recipients[c].trim()
              : undefined,
          })),
        }),
      });
      const env = await res.json();
      if (!env.ok) {
        setError(env.error ?? `Subscribe failed (${res.status})`);
        return;
      }
      const ids: string[] = (env.data?.subscriptions ?? []).map(
        (s: { id: string }) => s.id
      );
      // persist to localStorage so the active-subs panel can fetch them later
      try {
        const KEY = "emissary.subscriptions";
        const existing = JSON.parse(
          localStorage.getItem(KEY) ?? "[]"
        ) as string[];
        const merged = Array.from(new Set([...existing, ...ids]));
        localStorage.setItem(KEY, JSON.stringify(merged));
      } catch {}
      setSubscribeMsg(
        `Subscribed to ${ids.length} event${ids.length === 1 ? "" : "s"}. The watcher will deliver alerts when they fire onchain.`
      );
      // M2-C: brief cooldown so a double-click can't fire two POSTs.
      setSubscribeCooldown(true);
      setTimeout(() => setSubscribeCooldown(false), 2000);
      onSubscribed?.(ids);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubscribing(false);
    }
  }

  const enabledCount = CHANNELS.filter((c) => enabled[c]).length;
  const canSubscribe =
    !!contextAddress &&
    (selectedEvents?.length ?? 0) > 0 &&
    activeDestinations.length > 0 &&
    !subscribing &&
    !subscribeCooldown;

  return (
    <div className="section">
      <div className="section-head">
        <span className="section-num">03 /</span>
        <span className="section-title">Destinations</span>
        <span className="section-meta">
          <strong>{enabledCount}</strong> channel
          {enabledCount === 1 ? "" : "s"} active
        </span>
      </div>

      <div className="channels">
        {CHANNELS.map((c) => {
          const meta = CHANNEL_META[c];
          const Icon = meta.icon;
          const status = statusOf(c);
          const configured = status?.configured ?? false;
          const isEnabled = enabled[c];
          return (
            <div
              key={c}
              className={`channel${isEnabled ? " enabled" : ""}${!configured ? " unconfigured" : ""}`}
            >
              <label className="channel-row">
                <input
                  type="checkbox"
                  checked={isEnabled}
                  onChange={() =>
                    setEnabled((prev) => ({ ...prev, [c]: !prev[c] }))
                  }
                  disabled={!configured}
                />
                <span className="channel-icon">
                  <Icon />
                </span>
                <span className="channel-name">{meta.label}</span>
                <span className="channel-status">
                  {configured ? (
                    <span className="pill pill-ok">Ready</span>
                  ) : (
                    <span className="pill pill-warn">Not configured</span>
                  )}
                </span>
              </label>

              {isEnabled && (
                <div className="channel-body">
                  {meta.needsRecipient ? (
                    <>
                      <input
                        type="text"
                        className="channel-input"
                        placeholder={meta.placeholder}
                        value={recipients[c]}
                        onChange={(e) =>
                          setRecipients((prev) => ({
                            ...prev,
                            [c]: e.target.value,
                          }))
                        }
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="none"
                      />
                      <div className="channel-helper">{meta.helper}</div>
                    </>
                  ) : (
                    <div className="channel-helper">{meta.helper}</div>
                  )}
                </div>
              )}

              {!configured && status?.reason && (
                <div className="channel-reason">{status.reason}</div>
              )}
            </div>
          );
        })}
      </div>

      <div className="send-bar">
        <button
          type="button"
          className="send-btn subscribe"
          disabled={!canSubscribe}
          onClick={subscribe}
          title="Persist this as a real subscription. The watcher will deliver alerts when this event fires onchain."
        >
          {subscribing ? (
            <>
              <span className="spinner" />
              <span>Subscribing</span>
            </>
          ) : (
            <span>
              Subscribe to{" "}
              {selectedEvents?.length ?? 0} event
              {(selectedEvents?.length ?? 0) === 1 ? "" : "s"} →
            </span>
          )}
        </button>
        <button
          type="button"
          className="send-btn ghost"
          disabled={!canSend}
          onClick={sendTest}
          title="Fire a one-off test message without creating a subscription."
        >
          {sending ? (
            <>
              <span className="spinner" />
              <span>Dispatching</span>
            </>
          ) : (
            <span>Send test alert</span>
          )}
        </button>
        {!sending && !subscribing && activeDestinations.length === 0 && (
          <span className="send-hint">
            Enable a configured channel and add a recipient.
          </span>
        )}
      </div>

      {subscribeMsg && (
        <div
          className="subscribe-msg fade-in"
          style={{
            marginTop: 14,
            padding: "10px 14px",
            background: "rgba(74,222,128,0.08)",
            border: "1px solid rgba(74,222,128,0.3)",
            borderRadius: 8,
            fontFamily: "var(--mono)",
            fontSize: 12,
            color: "var(--green)",
          }}
        >
          {subscribeMsg}
        </div>
      )}

      {error && (
        <div className="error" style={{ marginTop: 16 }}>
          {error}
        </div>
      )}

      {results && (
        <div className="results fade-in">
          {results.map((r, i) => (
            <div
              key={i}
              className={`result ${r.ok ? "result-ok" : "result-fail"}`}
            >
              <span className="result-channel">{r.channel}</span>
              <span className="result-status">
                {r.ok ? "DELIVERED" : "FAILED"}
              </span>
              <span className="result-detail">
                {r.ok
                  ? r.externalId
                    ? `id: ${r.externalId}`
                    : "sent"
                  : r.error ?? "unknown error"}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
