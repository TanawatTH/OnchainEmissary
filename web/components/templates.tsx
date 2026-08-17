"use client";

import { useEffect, useMemo, useRef, useState } from "react";

export interface TemplateEvent {
  name: string;
  signature: string;
  topic0: string;
  why: string;
  recommended: boolean;
  /** Measured events/day; null if unmeasured. */
  perDay: number | null;
  band: "quiet" | "moderate" | "busy" | null;
  highVolume: boolean;
}

/**
 * Show the measured rate on every event that has one.
 *
 * It used to render only for events already flagged high-volume, which hid the
 * number in exactly the range where the flag is least trustworthy: an event at
 * 900/day and one at 3/day both showed nothing at all. The number is the
 * honest signal and the badge is the lossy summary of it, so the number is
 * what gets shown — the band only decides how loudly.
 */
function rateLabel(e: TemplateEvent): string | null {
  if (e.perDay === null) return null;
  if (e.perDay === 0) return "none today";
  return `≈${e.perDay.toLocaleString()}/day`;
}

export interface AlertTemplate {
  id: string;
  protocol: string;
  title: string;
  category: string;
  address: string;
  summary: string;
  events: TemplateEvent[];
  recommendedCount: number;
  /** Summed rate of the pre-selected events, derived server-side. */
  preselectedPerDay: number;
  preselectedHighVolume: boolean;
}

interface TemplatesProps {
  /** Runs discovery on the template's address and pre-ticks its events. */
  onApply: (template: AlertTemplate) => void;
  /** Disabled while a discovery request is already in flight. */
  busy?: boolean;
  /** Highlights the card whose template is currently loaded. */
  activeId?: string | null;
  /**
   * How many templates the catalog returned — 0 if it failed or is empty.
   * The section renders nothing in that case, so the page above it needs to
   * know before it promises the user templates "below".
   */
  onLoaded?: (count: number) => void;
}

function short(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      style={{
        transform: open ? "rotate(180deg)" : "none",
        transition: "transform 0.18s ease",
      }}
    >
      <path
        d="m6 9 6 6 6-6"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Templates({
  onApply,
  busy,
  activeId,
  onLoaded,
}: TemplatesProps) {
  const [templates, setTemplates] = useState<AlertTemplate[]>([]);
  const [categories, setCategories] = useState<Record<string, string>>({});
  const [measuredAt, setMeasuredAt] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Held in a ref so an inline parent callback — the usual way this prop gets
  // passed — can't change identity and re-run the fetch on every render.
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => {
    onLoadedRef.current = onLoaded;
  }, [onLoaded]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/templates")
      .then((r) => r.json())
      .then((env) => {
        if (cancelled) return;
        if (env?.ok) {
          const loaded: AlertTemplate[] = env.data.templates ?? [];
          setTemplates(loaded);
          setCategories(env.data.categories ?? {});
          setMeasuredAt(env.data.volumeMeasuredAt ?? null);
          onLoadedRef.current?.(loaded.length);
        } else {
          setError(env?.error ?? "Could not load templates");
          onLoadedRef.current?.(0);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError((err as Error).message);
        onLoadedRef.current?.(0);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Only offer filters for categories that actually have a template, so the
  // row never shows a chip that filters down to nothing.
  const usedCategories = useMemo(() => {
    const seen = new Set(templates.map((t) => t.category));
    return Object.entries(categories).filter(([key]) => seen.has(key));
  }, [templates, categories]);

  const visible = filter
    ? templates.filter((t) => t.category === filter)
    : templates;

  if (error) {
    return (
      <div className="section">
        <div className="section-head">
          <span className="section-num">◆ /</span>
          <span className="section-title">Templates</span>
        </div>
        <div className="empty">Templates unavailable — {error}</div>
      </div>
    );
  }

  if (templates.length === 0) return null;

  return (
    <div className="section templates-section">
      <div className="section-head">
        <span className="section-num">◆ /</span>
        <span className="section-title">Templates</span>
        <span className="section-meta">
          <strong>{templates.length}</strong> protocols · one click
        </span>
      </div>

      <p className="templates-lead">
        Curated event sets for well-known Arbitrum contracts. Applying one
        runs the same discovery as pasting the address — it just pre-selects
        the events worth watching. Rates are measured on Arbitrum One
        {measuredAt ? ` (sampled ${measuredAt})` : ""}, so a busy template says
        so up front.
      </p>

      <div className="template-filters">
        <button
          type="button"
          className={`template-filter${filter === null ? " active" : ""}`}
          onClick={() => setFilter(null)}
        >
          All
        </button>
        {usedCategories.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`template-filter${filter === key ? " active" : ""}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="template-grid stagger">
        {visible.map((t) => {
          const open = expanded === t.id;
          return (
            <div
              key={t.id}
              className={`template-card${activeId === t.id ? " active" : ""}`}
            >
              <div className="template-head">
                <div className="template-titles">
                  <span className="template-protocol">{t.protocol}</span>
                  <span className="template-title">{t.title}</span>
                </div>
                <span className={`template-cat cat-${t.category}`}>
                  {categories[t.category] ?? t.category}
                </span>
              </div>

              <p className="template-summary">{t.summary}</p>

              <div className="template-meta">
                <span className="template-addr" title={t.address}>
                  {short(t.address)}
                </span>
                <span className="template-dot">·</span>
                <span>
                  {t.recommendedCount} of {t.events.length} pre-selected
                </span>
                {t.preselectedHighVolume && (
                  <>
                    <span className="template-dot">·</span>
                    <span
                      className="template-rate"
                      title="Measured events per day for the pre-selected events. Expect this many messages."
                    >
                      ≈{t.preselectedPerDay.toLocaleString()}/day
                    </span>
                  </>
                )}
              </div>

              <div className="template-actions">
                <button
                  type="button"
                  className="template-apply"
                  disabled={busy}
                  onClick={() => onApply(t)}
                >
                  {activeId === t.id ? "Re-apply" : "Use template"}
                </button>
                <button
                  type="button"
                  className="template-toggle"
                  onClick={() => setExpanded(open ? null : t.id)}
                  aria-expanded={open}
                >
                  <span>{open ? "Hide events" : "Events"}</span>
                  <Chevron open={open} />
                </button>
              </div>

              {open && (
                <div className="template-events fade-in">
                  {t.events.map((e) => (
                    <div
                      key={e.topic0}
                      className={`template-event${
                        e.recommended ? " on" : ""
                      }`}
                    >
                      <div className="template-event-head">
                        <span className="template-event-mark">
                          {e.recommended ? "◆" : "◇"}
                        </span>
                        <span className="template-event-name">{e.name}</span>
                        {rateLabel(e) && (
                          <span
                            className={`template-event-tag band-${e.band ?? "quiet"}`}
                            title={
                              e.band === "busy"
                                ? "Measured on Arbitrum One — a busy channel will notice this one."
                                : "Measured on Arbitrum One over the last 24 hours."
                            }
                          >
                            {rateLabel(e)}
                          </span>
                        )}
                      </div>
                      <div className="template-event-why">{e.why}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
