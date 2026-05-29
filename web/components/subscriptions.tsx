"use client";

import { useCallback, useEffect, useState } from "react";

type Channel = "telegram" | "discord" | "email" | "x";

interface Subscription {
  id: string;
  contract: string;
  resolved: string;
  topic0: string;
  eventName: string;
  eventSignature: string;
  channels: { channel: Channel; recipient?: string }[];
  lastBlock: number | null;
  lastFiredAt: number | null;
  fireCount: number;
  createdAt: number;
  recentDeliveries?: {
    blockNumber: number;
    txHash: string;
    deliveredAt: number;
  }[];
}

const STORAGE_KEY = "emissary.subscriptions";

function readIds(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function writeIds(ids: string[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {}
}

function shorten(addr: string): string {
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return `${Math.max(1, Math.floor(diff / 1000))}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export interface SubscriptionsHandle {
  reload: () => void;
}

interface Props {
  bumpToken?: number; // increment to trigger a reload from parent
}

export function Subscriptions({ bumpToken }: Props) {
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const ids = readIds();
    if (ids.length === 0) {
      setSubs([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/subscriptions?ids=${encodeURIComponent(ids.join(","))}`
      );
      const env = await res.json();
      if (!env.ok) {
        setError(env.error ?? `Failed (${res.status})`);
        setSubs([]);
        return;
      }
      const fetched: Subscription[] = env.data?.subscriptions ?? [];
      // Drop IDs the server doesn't know (e.g., deleted from another browser)
      const knownIds = new Set(fetched.map((s) => s.id));
      const filteredIds = ids.filter((id) => knownIds.has(id));
      if (filteredIds.length !== ids.length) writeIds(filteredIds);
      // Sort newest first
      fetched.sort((a, b) => b.createdAt - a.createdAt);
      setSubs(fetched);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, bumpToken]);

  // refresh every 15s so last_fired_at + fire_count update without manual reload
  useEffect(() => {
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  async function remove(id: string) {
    try {
      await fetch(`/api/subscriptions/${id}`, { method: "DELETE" });
    } catch {}
    const remaining = readIds().filter((x) => x !== id);
    writeIds(remaining);
    setSubs((prev) => prev.filter((s) => s.id !== id));
  }

  if (subs.length === 0 && !loading && !error) return null;

  return (
    <div className="active-subs">
      <div className="active-subs-head">
        <span className="section-num">00 /</span>
        <span className="section-title">Active subscriptions</span>
        <span className="section-meta">
          <strong>{subs.length}</strong> live
          {loading && <span style={{ marginLeft: 12 }}>· syncing…</span>}
        </span>
      </div>
      {error && <div className="error" style={{ marginBottom: 12 }}>{error}</div>}
      <div className="sub-note">
        Subscription IDs live in this browser only. They won&apos;t sync to
        other devices or browsers, and anyone with access to this profile can
        list them.
      </div>
      <div className="sub-list">
        {subs.map((s) => (
          <div key={s.id} className="sub-row">
            <div className="sub-event">
              <span className="sub-event-name">{s.eventName}</span>
              <span className="sub-event-sig">{s.eventSignature}</span>
            </div>
            <div className="sub-target">
              <span className="sub-target-label">on</span>
              <span className="sub-target-addr">{shorten(s.contract)}</span>
            </div>
            <div className="sub-channels">
              {s.channels.map((c, i) => (
                <span key={i} className="sub-chan">
                  {c.channel}
                </span>
              ))}
            </div>
            <div className="sub-stats">
              <div className="sub-stat">
                <span className="sub-stat-label">fires</span>
                <span className="sub-stat-val">{s.fireCount}</span>
              </div>
              <div className="sub-stat">
                <span className="sub-stat-label">last</span>
                <span className="sub-stat-val">
                  {s.lastFiredAt ? relativeTime(s.lastFiredAt) : "—"}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="sub-delete"
              onClick={() => remove(s.id)}
              title="Delete subscription"
              aria-label="Delete subscription"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
