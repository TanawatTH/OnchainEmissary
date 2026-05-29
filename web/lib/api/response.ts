import { NextResponse } from "next/server";

/**
 * M4-H: standardized API response envelope.
 *
 *   success: { ok: true,  data: T }
 *   failure: { ok: false, error: string }
 *
 * Always check `ok` first on the client side. HTTP status carries the same
 * intent (200 for success, 4xx/5xx for failure), so probes that only look at
 * status still work — but the JSON body is the source of truth for "what
 * actually happened" because some endpoints intentionally return 200 with
 * partial failures embedded (e.g. /api/alerts/test).
 */
export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

export interface ApiFailure {
  ok: false;
  error: string;
}

export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure;

export function ok<T>(data: T, init?: ResponseInit): NextResponse {
  return NextResponse.json({ ok: true, data }, init);
}

export function fail(error: string, status = 400): NextResponse {
  return NextResponse.json({ ok: false, error }, { status });
}
