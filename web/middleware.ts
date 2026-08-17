import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Per-IP token-bucket rate limiter with per-route limits.
 *
 * M4-L: different write endpoints have different abuse profiles. Discover is
 * heavy (RPC + Arbiscan); /alerts/test can be abused as a delivery relay;
 * /subscriptions POST plants persistent rows the watcher then scans. So
 * we apply tighter limits to the dangerous ones.
 *
 * Trade-offs / limitations:
 *  - Single-instance only. Map lives in module memory; multi-process deploy
 *    needs Redis/Upstash.
 *  - Edge runtime; Map and Date available, native crypto/fs not (don't need
 *    either).
 *  - Header-based IP detection is best-effort. x-forwarded-for canonical
 *    behind trusted reverse proxy; direct loopback falls back to "unknown"
 *    (one shared bucket — fine for dev).
 *  - Stale buckets GC'd lazily at 10 min idle.
 */

interface Bucket {
  tokens: number;
  last: number;
}

const STALE_MS = 10 * 60_000;

/**
 * M6: open CORS on the API.
 *
 * The integration examples embed Emissary directly in a protocol's own
 * frontend, which means the browser calls these routes from a different
 * origin. A wildcard origin is the correct setting here rather than a
 * loosening of one: the API is permissionless by design, carries no cookies
 * or auth headers, and returns nothing that isn't already public onchain
 * data. Credentials are deliberately never allowed, so no browser will attach
 * ambient session state to these requests. Abuse control stays where it
 * belongs — the per-IP rate limits below, which apply the same to same-origin
 * and cross-origin callers.
 */
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

/**
 * ...with one exception. /alerts/test sends a message to an arbitrary Telegram
 * chat id or Discord webhook — it is the only route that emits traffic to a
 * third party the caller names. Every other route reads public data or writes
 * a row.
 *
 * The per-IP limit is the abuse control for it, and a wildcard origin is
 * exactly what dissolves that: any page a victim visits can drive the route
 * from the visitor's own browser, so the attacker gets one bucket per visitor
 * instead of one bucket. A server-side attacker could always spend their own
 * IPs; what a wildcard adds is other people's.
 *
 * No integrator needs this route cross-origin — an embedded widget subscribes,
 * it doesn't send test messages — so scoping it out costs nothing. It stays
 * fully available same-origin and to any server-side caller, since CORS
 * constrains browsers only.
 */
const NO_CORS_PATHS = new Set(["/api/alerts/test"]);

function withCors(res: NextResponse, pathname: string): NextResponse {
  if (NO_CORS_PATHS.has(pathname)) return res;
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v);
  return res;
}

// Per-route limits (requests / minute / IP). Env overrides supported for
// operators who want to tune live.
const ROUTE_LIMITS: { path: string; method?: string; perMin: number }[] = [
  {
    path: "/api/discover",
    method: "POST",
    perMin: Number(process.env.EMISSARY_DISCOVER_RATE_PER_MIN ?? 30),
  },
  {
    path: "/api/alerts/test",
    method: "POST",
    perMin: Number(process.env.EMISSARY_TEST_RATE_PER_MIN ?? 5),
  },
  {
    path: "/api/subscriptions",
    method: "POST",
    perMin: Number(process.env.EMISSARY_SUBSCRIBE_RATE_PER_MIN ?? 10),
  },
];

const DEFAULT_WRITE_PER_MIN = Number(
  process.env.EMISSARY_WRITE_RATE_PER_MIN ?? 20
);

// Preflights are answered from memory, so this is generous — one embedded
// widget can legitimately fire several per page load.
const PREFLIGHT_PER_MIN = Number(
  process.env.EMISSARY_PREFLIGHT_RATE_PER_MIN ?? 60
);

// Per-(ip,route) buckets — a flood on one endpoint shouldn't burn through
// the budget for another.
const buckets = new Map<string, Bucket>();

function take(key: string, maxPerMin: number): boolean {
  const now = Date.now();
  const refillPerMs = maxPerMin / 60_000;
  let b = buckets.get(key);
  if (!b || now - b.last > STALE_MS) {
    b = { tokens: maxPerMin, last: now };
    buckets.set(key, b);
  }
  const elapsed = now - b.last;
  b.tokens = Math.min(maxPerMin, b.tokens + elapsed * refillPerMs);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function ipOf(req: NextRequest): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  const real = req.headers.get("x-real-ip");
  if (real) return real;
  return "unknown";
}

function pickLimit(
  pathname: string,
  method: string
): { perMin: number; bucketKey: string } | null {
  for (const r of ROUTE_LIMITS) {
    if (r.path === pathname && (!r.method || r.method === method)) {
      return { perMin: r.perMin, bucketKey: `${r.path}:${r.method ?? "*"}` };
    }
  }
  // Default bucket for any other write — DELETE, etc.
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    return { perMin: DEFAULT_WRITE_PER_MIN, bucketKey: "write" };
  }
  return null;
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Preflight never reaches a route handler (none of them export OPTIONS),
  // so it has to be answered here or every cross-origin POST fails. It gets
  // its own bucket rather than skipping the limiter: serving it is cheap but
  // not free, and an unmetered method is an unmetered method.
  if (req.method === "OPTIONS") {
    if (!take(`${ipOf(req)}|preflight`, PREFLIGHT_PER_MIN)) {
      // Deliberately without CORS headers — a browser that can't read the
      // preflight will not send the request it was asking about.
      return new NextResponse(null, {
        status: 429,
        headers: { "retry-after": "30" },
      });
    }
    return withCors(new NextResponse(null, { status: 204 }), pathname);
  }

  const pick = pickLimit(pathname, req.method);
  if (!pick) return withCors(NextResponse.next(), pathname);

  const ip = ipOf(req);
  if (!take(`${ip}|${pick.bucketKey}`, pick.perMin)) {
    // CORS headers on the 429 too — without them the browser reports an
    // opaque network error and the integrator can't see the real reason.
    return withCors(
      NextResponse.json(
        {
          ok: false,
          error: `Rate limit exceeded: ${pick.perMin} requests per minute per IP for ${req.method} ${req.nextUrl.pathname}.`,
        },
        {
          status: 429,
          headers: { "retry-after": "30" },
        }
      ),
      pathname
    );
  }
  return withCors(NextResponse.next(), pathname);
}

export const config = {
  matcher: "/api/:path*",
};
