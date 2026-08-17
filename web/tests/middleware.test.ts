import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

import { middleware } from "@/middleware";

/**
 * The middleware is the only thing standing between the public API and abuse,
 * and both of the things it does — rate limiting and CORS — are invisible in
 * a normal browser session when they regress. So they get asserted directly.
 *
 * Buckets live in module memory keyed by IP, so each test uses its own IP
 * rather than resetting global state.
 */

let seq = 0;
// TEST-NET-2, one address per test, so nothing shares a bucket by accident.
const uniqueIp = () => `198.51.100.${++seq}`;

function request(
  path: string,
  { method = "GET", ip = uniqueIp() }: { method?: string; ip?: string } = {}
) {
  return new NextRequest(`http://emissary.test${path}`, {
    method,
    headers: { "x-forwarded-for": ip },
  });
}

describe("CORS", () => {
  it("opens read and subscribe routes to any origin", () => {
    for (const path of ["/api/templates", "/api/discover", "/api/subscriptions"]) {
      const res = middleware(request(path));
      expect(res.headers.get("access-control-allow-origin"), path).toBe("*");
    }
  });

  it("never allows credentials", () => {
    const res = middleware(request("/api/templates"));
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  /**
   * The one route that emits a message to a destination the caller names. A
   * wildcard origin here would let any webpage drive it from its visitors'
   * browsers, turning a per-IP limit into a per-visitor limit.
   */
  it("keeps /api/alerts/test same-origin only", () => {
    const res = middleware(request("/api/alerts/test", { method: "POST" }));
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("does not answer preflight for /api/alerts/test either", () => {
    const res = middleware(request("/api/alerts/test", { method: "OPTIONS" }));
    expect(res.status).toBe(204);
    // 204 with no allow-origin: the browser blocks the POST it was asking about.
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers preflight for everything else", () => {
    const res = middleware(request("/api/subscriptions", { method: "OPTIONS" }));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});

describe("rate limiting", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("lets reads through unmetered", () => {
    const ip = uniqueIp();
    for (let i = 0; i < 200; i++) {
      expect(middleware(request("/api/templates", { ip })).status).not.toBe(429);
    }
  });

  it("caps test-alert sends and says why", async () => {
    const ip = uniqueIp();
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) {
      codes.push(middleware(request("/api/alerts/test", { method: "POST", ip })).status);
    }
    // Default is 5/min: the first five pass, the rest are refused.
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect(codes.slice(0, 5).every((c) => c !== 429)).toBe(true);

    const limited = middleware(request("/api/alerts/test", { method: "POST", ip }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
    const body = await limited.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/rate limit/i);
  });

  it("meters preflight instead of leaving it free", () => {
    const ip = uniqueIp();
    const codes: number[] = [];
    for (let i = 0; i < 80; i++) {
      codes.push(middleware(request("/api/subscriptions", { method: "OPTIONS", ip })).status);
    }
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });

  it("keeps a flood on one route from spending another's budget", () => {
    const ip = uniqueIp();
    for (let i = 0; i < 20; i++) {
      middleware(request("/api/alerts/test", { method: "POST", ip }));
    }
    // Same IP, different route, untouched budget.
    expect(
      middleware(request("/api/subscriptions", { method: "POST", ip })).status
    ).not.toBe(429);
  });

  it("buckets by IP, so one caller can't lock out another", () => {
    const noisy = uniqueIp();
    for (let i = 0; i < 20; i++) {
      middleware(request("/api/alerts/test", { method: "POST", ip: noisy }));
    }
    expect(
      middleware(request("/api/alerts/test", { method: "POST", ip: uniqueIp() })).status
    ).not.toBe(429);
  });

  it("still returns CORS headers on a 429 it applies them to", async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 40; i++) {
      middleware(request("/api/subscriptions", { method: "POST", ip }));
    }
    const res = middleware(request("/api/subscriptions", { method: "POST", ip }));
    expect(res.status).toBe(429);
    // Without this the browser reports an opaque network error instead of 429.
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
