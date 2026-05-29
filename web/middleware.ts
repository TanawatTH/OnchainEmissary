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
  const pick = pickLimit(req.nextUrl.pathname, req.method);
  if (!pick) return NextResponse.next();

  const ip = ipOf(req);
  if (!take(`${ip}|${pick.bucketKey}`, pick.perMin)) {
    return NextResponse.json(
      {
        ok: false,
        error: `Rate limit exceeded: ${pick.perMin} requests per minute per IP for ${req.method} ${req.nextUrl.pathname}.`,
      },
      {
        status: 429,
        headers: { "retry-after": "30" },
      }
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
