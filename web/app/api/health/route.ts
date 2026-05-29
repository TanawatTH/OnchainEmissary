import { NextResponse } from "next/server";
import { getChannelStatuses } from "@/lib/alerts/dispatcher";
import { watcherStatus } from "@/lib/watcher";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  let dbOk = false;
  let dbError: string | null = null;
  try {
    getDb().prepare("SELECT 1").get();
    dbOk = true;
  } catch (err) {
    dbError = (err as Error).message;
  }

  const watcher = watcherStatus();
  const channels = getChannelStatuses();
  const channelsReady = channels.some((c) => c.configured);

  const env = {
    rpcUrl: process.env.ARB_RPC_URL ? "set" : "default (public)",
    arbiscanApiKey: process.env.ARBISCAN_API_KEY ? "set" : "missing",
    pollIntervalMs: Number(process.env.EMISSARY_POLL_INTERVAL_MS ?? 10000),
    confirmations: Number(process.env.EMISSARY_CONFIRMATIONS ?? 5),
    dispatchConcurrency: Number(
      process.env.EMISSARY_DISPATCH_CONCURRENCY ?? 10
    ),
    maxActiveSubs: Number(process.env.EMISSARY_MAX_ACTIVE_SUBS ?? 5000),
    dbPath: process.env.EMISSARY_DB_PATH ?? "<cwd>/data/emissary.db",
  };

  const issues: string[] = [];
  if (!dbOk) issues.push(`db: ${dbError ?? "unreachable"}`);
  if (!watcher.running) issues.push("watcher not running");
  if (!process.env.ARBISCAN_API_KEY)
    issues.push("ARBISCAN_API_KEY missing (discover will fail)");
  if (!process.env.ARB_RPC_URL)
    issues.push("ARB_RPC_URL missing (using rate-limited public RPC)");
  if (!channelsReady)
    issues.push(
      "no delivery channels configured — subs will pre-claim but no alerts will go out"
    );

  const okFlag = dbOk && watcher.running && !!process.env.ARBISCAN_API_KEY;

  // Health endpoint is consumed by external probes; keep the body shape rich
  // (it always contained both ok/issues/etc). Standard envelope: wrap the
  // existing payload under `data`. Probes that read HTTP status keep working.
  return NextResponse.json(
    {
      ok: okFlag,
      data: {
        channelsReady,
        db: { ok: dbOk, error: dbError },
        watcher,
        channels: channels.map((c) => ({
          channel: c.channel,
          configured: c.configured,
          reason: c.reason,
        })),
        env,
        issues,
      },
    },
    { status: okFlag ? 200 : 503 }
  );
}
