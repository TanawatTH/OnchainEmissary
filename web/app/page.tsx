"use client";

import { useState } from "react";
import { Destinations } from "@/components/destinations";
import { Subscriptions } from "@/components/subscriptions";
import { Templates, type AlertTemplate } from "@/components/templates";

interface EventParam {
  name: string;
  type: string;
  indexed: boolean;
}

interface DiscoveredEvent {
  name: string;
  signature: string;
  // M1-E: null for anonymous events — they don't emit topic0.
  topicHash: string | null;
  anonymous?: boolean;
  params: EventParam[];
}

interface DiscoverResult {
  address: string;
  isProxy: boolean;
  proxyType: string | null;
  implementationAddress: string | null;
  resolvedAddress: string;
  totalEvents: number;
  events: DiscoveredEvent[];
}

// M2-G: extra context returned in the error envelope when discover fails
// after proxy resolution.
interface DiscoverErrorContext {
  address?: string;
  isProxy?: boolean;
  proxyType?: string | null;
  implementationAddress?: string | null;
  resolvedAddress?: string;
}

// M6: what a template left behind after it was applied — used to pre-tick the
// event list and to report drift when the live ABI no longer matches.
interface AppliedTemplate {
  id: string;
  protocol: string;
  title: string;
  /** Event names the template asked for but discovery didn't find. */
  missing: string[];
  /** How many of the template's picks are actually selectable right now. */
  matched: number;
}

function BrandMark() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="6" cy="18" r="2.4" fill="currentColor" />
      <path
        d="M6 12C9.31 12 12 14.69 12 18"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M6 6C12.63 6 18 11.37 18 18"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <rect
        x="8"
        y="8"
        width="12"
        height="12"
        rx="2"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path
        d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"
        stroke="currentColor"
        strokeWidth="2"
      />
    </svg>
  );
}

function ArrowRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M5 12h14M13 6l6 6-6 6"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ErrorIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
      <path d="M12 8v5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <circle cx="12" cy="16" r="1" fill="currentColor" />
    </svg>
  );
}

export default function Page() {
  const [address, setAddress] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorContext, setErrorContext] =
    useState<DiscoverErrorContext | null>(null);
  const [result, setResult] = useState<DiscoverResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [subsBump, setSubsBump] = useState(0);
  const [applied, setApplied] = useState<AppliedTemplate | null>(null);
  // 0 until the catalog answers, so the "start from a template" line never
  // renders ahead of the templates it refers to.
  const [templateCount, setTemplateCount] = useState(0);

  async function discover(addr: string, template?: AlertTemplate) {
    setError(null);
    setErrorContext(null);
    setResult(null);
    setSelected(new Set());
    setApplied(null);
    setLoading(true);
    try {
      const res = await fetch("/api/discover", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: addr.trim() }),
      });
      const env = await res.json();
      if (env.ok) {
        const data = env.data as DiscoverResult;
        setResult(data);
        if (template) applyTemplateTo(template, data);
      } else {
        setError(env.error ?? `Request failed (${res.status})`);
        // M2-G: discover failures sometimes carry the resolved proxy info so
        // the user can copy/inspect the impl address even when the ABI fetch
        // failed downstream.
        if (env.data) setErrorContext(env.data as DiscoverErrorContext);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  /**
   * M6: reconcile a template against what the chain actually reports.
   *
   * Templates are pinned to a signature, and a proxy upgrade can retire an
   * event out from under one. Rather than silently ticking fewer boxes, we
   * select only the topics the live ABI still declares and surface the rest
   * as drift — a subscription on a retired event would never fire.
   */
  function applyTemplateTo(template: AlertTemplate, data: DiscoverResult) {
    const available = new Set(
      data.events
        .filter((e) => e.topicHash !== null)
        .map((e) => e.topicHash as string)
    );
    const wanted = template.events.filter((e) => e.recommended);
    const present = wanted.filter((e) => available.has(e.topic0));
    setSelected(new Set(present.map((e) => e.topic0)));
    setApplied({
      id: template.id,
      protocol: template.protocol,
      title: template.title,
      missing: wanted
        .filter((e) => !available.has(e.topic0))
        .map((e) => e.name),
      matched: present.length,
    });
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (address.trim().length > 0) discover(address);
  }

  function applyTemplate(template: AlertTemplate) {
    setAddress(template.address);
    discover(template.address, template);
  }

  function toggle(topic: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(topic)) next.delete(topic);
      else next.add(topic);
      return next;
    });
  }

  function selectAll() {
    if (!result) return;
    // M1-E: anonymous events have no topicHash, can't be subscribed to.
    setSelected(
      new Set(
        result.events
          .filter((e) => e.topicHash !== null)
          .map((e) => e.topicHash as string)
      )
    );
  }

  function clearAll() {
    setSelected(new Set());
  }

  function copy(value: string) {
    navigator.clipboard?.writeText(value).catch(() => {});
  }

  const selectedCount = selected.size;
  // N-7: only count subscribable events in the toolbar denominator. Anonymous
  // events still appear in the list (with a "(none — anonymous)" topic) but
  // can't be selected, so including them in the "X / Y selected" total would
  // make the UI look like the user missed some.
  const subscribableEvents =
    result?.events.filter((e) => e.topicHash !== null) ?? [];
  const totalCount = subscribableEvents.length;
  const anonymousCount = (result?.events.length ?? 0) - totalCount;

  return (
    <>
      <div className="statusbar">
        <div className="statusbar-left">
          <div className="statusbar-item">
            <span className="live-dot" />
            <span>SIGNAL ONLINE</span>
          </div>
          <div className="statusbar-item">
            <span className="statusbar-key">NET</span>
            <span className="statusbar-val">arbitrum-one</span>
          </div>
          <div className="statusbar-item">
            <span className="statusbar-key">CHAIN</span>
            <span className="statusbar-val">42161</span>
          </div>
        </div>
        <div className="statusbar-right">
          <div className="statusbar-item">
            <span className="statusbar-key">RPC</span>
            <span className="statusbar-val">arb1.arbitrum.io</span>
          </div>
          <div className="statusbar-item">
            <span className="statusbar-key">SRC</span>
            <span className="statusbar-val">arbiscan/v2</span>
          </div>
        </div>
      </div>

      <main className="shell">
        <div className="brand-mark">
          <BrandMark />
          <span>Onchain&nbsp;Emissary</span>
          <span className="brand-version">/ v0.1</span>
        </div>

        <Subscriptions bumpToken={subsBump} />

        <div className="hero">
          <h1>
            Listen to every<br />
            <span className="accent">onchain signal</span>
            <span className="period">.</span>
          </h1>
          <p>
            Paste any contract on Arbitrum. We resolve proxies, pull the
            verified ABI, and surface every event you can subscribe to.
            Pick what to monitor — your emissary handles the rest.
          </p>
        </div>

        <div className="search-block">
          <div className="search-prompt">
            <span className="dash">—</span>
            <span>Target address</span>
          </div>

          <form className="search" onSubmit={onSubmit}>
            <div className="search-input">
              <span className="prefix">{">"}</span>
              <input
                type="text"
                placeholder="0x794a61358D6845594F94dc1DB02A252b5b4814aD"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
              />
            </div>
            <button
              type="submit"
              disabled={loading || address.trim().length === 0}
            >
              {loading ? (
                <>
                  <span className="spinner" />
                  <span>Scanning</span>
                </>
              ) : (
                <>
                  <span>Discover</span>
                  <ArrowRight />
                </>
              )}
            </button>
          </form>

          {/* Only promise templates once we know there are some to point at —
              the section below renders nothing while loading or if the
              catalog comes back empty. */}
          {templateCount > 0 && (
            <div className="samples">
              <span>Or start from a template below.</span>
            </div>
          )}
        </div>

        <Templates
          onApply={applyTemplate}
          busy={loading}
          activeId={applied?.id ?? null}
          onLoaded={setTemplateCount}
        />

        {error && (
          <div className="error fade-in">
            <ErrorIcon />
            <div style={{ flex: 1 }}>
              <div>{error}</div>
              {errorContext &&
                (errorContext.implementationAddress ||
                  errorContext.resolvedAddress) && (
                  <div className="error-context">
                    <span className="error-context-label">Resolved before failure:</span>
                    {errorContext.isProxy && errorContext.proxyType && (
                      <div>
                        <span className="error-context-key">proxy type</span>{" "}
                        <span className="error-context-val">
                          {errorContext.proxyType}
                        </span>
                      </div>
                    )}
                    {errorContext.implementationAddress && (
                      <div>
                        <span className="error-context-key">impl address</span>{" "}
                        <span className="error-context-val">
                          {errorContext.implementationAddress}
                        </span>
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={() =>
                            copy(errorContext.implementationAddress!)
                          }
                          title="Copy impl address"
                          style={{ marginLeft: 6 }}
                        >
                          <CopyIcon />
                        </button>
                      </div>
                    )}
                  </div>
                )}
            </div>
          </div>
        )}

        {result && (
          <div className="fade-in">
            <div className="section">
              <div className="section-head">
                <span className="section-num">01 /</span>
                <span className="section-title">Target</span>
                <span className="section-meta">
                  {result.isProxy ? "PROXY · RESOLVED" : "DIRECT"}
                </span>
              </div>

              <div className="target">
                <div className="kv-label">Address</div>
                <div className="kv-value">
                  <span>{result.address}</span>
                  <button
                    type="button"
                    className="copy-btn"
                    title="Copy"
                    onClick={() => copy(result.address)}
                  >
                    <CopyIcon />
                  </button>
                </div>

                <div className="kv-label">Type</div>
                <div className="kv-value">
                  {result.isProxy ? (
                    <span className="badge badge-proxy">
                      ◆ {result.proxyType} proxy
                    </span>
                  ) : (
                    <span className="badge badge-direct">● Direct</span>
                  )}
                </div>

                {result.isProxy && result.implementationAddress && (
                  <>
                    <div className="kv-label">Implementation</div>
                    <div className="kv-value">
                      <span>{result.implementationAddress}</span>
                      <button
                        type="button"
                        className="copy-btn"
                        title="Copy"
                        onClick={() =>
                          copy(result.implementationAddress!)
                        }
                      >
                        <CopyIcon />
                      </button>
                    </div>
                  </>
                )}

                <div className="kv-label">Events</div>
                <div className="kv-value">
                  <span className="count-big">{result.totalEvents}</span>
                </div>
              </div>

              {!result.isProxy && (
                <div className="impl-warning">
                  <strong>Heads up.</strong> Logs are recorded at the address
                  that executes the transaction. If you pasted an
                  <em> implementation address</em> (e.g. logic contract behind
                  a proxy) by mistake, no alerts will fire — events are
                  emitted by the proxy that delegates to it. Paste the proxy
                  address instead.
                </div>
              )}
            </div>

            <div className="section">
              <div className="section-head">
                <span className="section-num">02 /</span>
                <span className="section-title">Events</span>
                <span className="section-meta">
                  <strong>{selectedCount}</strong> / {totalCount} selected
                  {anonymousCount > 0 && (
                    <span className="anon-note">
                      {" · "}
                      {anonymousCount} anonymous (not subscribable)
                    </span>
                  )}
                </span>
              </div>

              {applied && (
                <div
                  className={`template-banner${
                    applied.missing.length > 0 ? " drift" : ""
                  }`}
                >
                  <div>
                    <strong>{applied.protocol}</strong> template applied —{" "}
                    {applied.matched} event
                    {applied.matched === 1 ? "" : "s"} pre-selected.{" "}
                    {applied.title}. Adjust the selection freely before
                    subscribing.
                  </div>
                  {applied.missing.length > 0 && (
                    <div className="template-banner-drift">
                      Not found in the live ABI:{" "}
                      <span>{applied.missing.join(", ")}</span>. The
                      implementation was likely upgraded since this template
                      was written — those events are left unselected because a
                      subscription on them would never fire.
                    </div>
                  )}
                </div>
              )}

              {result.events.length === 0 ? (
                <div className="empty">
                  No events declared in this ABI
                </div>
              ) : (
                <>
                  <div className="toolbar">
                    <div className="toolbar-actions">
                      <button type="button" onClick={selectAll}>
                        Select all
                      </button>
                      <button type="button" onClick={clearAll}>
                        Clear
                      </button>
                    </div>
                  </div>

                  <div className="events stagger">
                    {result.events.map((evt, evtIdx) => {
                      const subscribable = evt.topicHash !== null;
                      const isSelected =
                        subscribable && selected.has(evt.topicHash!);
                      const indexed = evt.params.filter((p) => p.indexed);
                      const data = evt.params.filter((p) => !p.indexed);
                      return (
                        <div
                          key={evt.topicHash ?? `anon-${evtIdx}`}
                          className={`event${
                            isSelected ? " selected" : ""
                          }${!subscribable ? " disabled" : ""}`}
                          title={
                            subscribable
                              ? undefined
                              : "Anonymous event — no topic0; cannot subscribe."
                          }
                        >
                          <label className="event-head">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              disabled={!subscribable}
                              onChange={() =>
                                subscribable && toggle(evt.topicHash!)
                              }
                            />
                            <span>
                              <span className="event-name">
                                {evt.name}
                              </span>
                              <span className="event-arity">
                                {evt.params.length} param
                                {evt.params.length === 1 ? "" : "s"}
                                {evt.anonymous && " · anonymous"}
                              </span>
                            </span>
                          </label>

                          <div className="event-body">
                            {indexed.length > 0 && (
                              <div className="tags">
                                <span className="tags-label">
                                  Indexed
                                </span>
                                {indexed.map((p, i) => (
                                  <span key={i} className="tag">
                                    <span>{p.name || "_"}</span>
                                    <span className="tag-type">
                                      {p.type}
                                    </span>
                                  </span>
                                ))}
                              </div>
                            )}
                            {data.length > 0 && (
                              <div className="tags">
                                <span className="tags-label">Data</span>
                                {data.map((p, i) => (
                                  <span
                                    key={i}
                                    className="tag tag-data"
                                  >
                                    <span>{p.name || "_"}</span>
                                    <span className="tag-type">
                                      {p.type}
                                    </span>
                                  </span>
                                ))}
                              </div>
                            )}
                            <div className="event-topic">
                              <span className="event-topic-label">
                                topic0
                              </span>
                              <span>
                                {evt.topicHash ??
                                  "(none — anonymous event)"}
                              </span>
                              {evt.topicHash && (
                                <button
                                  type="button"
                                  className="copy-btn"
                                  title="Copy"
                                  onClick={() => copy(evt.topicHash!)}
                                >
                                  <CopyIcon />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <Destinations
              contextAddress={result.address}
              selectedEvents={result.events
                .filter(
                  (e) => e.topicHash !== null && selected.has(e.topicHash)
                )
                .map((e) => ({
                  name: e.name,
                  signature: e.signature,
                  topicHash: e.topicHash as string,
                }))}
              onSubscribed={() => setSubsBump((n) => n + 1)}
            />
          </div>
        )}
      </main>
    </>
  );
}
