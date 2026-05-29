import type { TickStats } from "./poller";
import { closeDb } from "@/lib/db";

// #12: HMR-resilient tick. In Next dev, editing poller.ts hot-reloads the
// module, but setInterval keeps a reference to the OLD tick closure. Dynamic
// import inside the scheduled callback resolves the freshest export each call.
// In production this is just a module-cache lookup (no extra IO).
async function callTick(): Promise<TickStats> {
  const mod = await import("./poller");
  return mod.tick();
}

const DEFAULT_INTERVAL_MS = 10_000;

interface WatcherState {
  timer: NodeJS.Timeout | null;
  startedAt: number | null;
  lastTickAt: number | null;
  lastTickStats: TickStats | null;
  tickCount: number;
  shutdownHooked: boolean;
}

const KEY = Symbol.for("emissary.watcher.state");

function getState(): WatcherState {
  const g = globalThis as unknown as Record<symbol, WatcherState>;
  if (!g[KEY]) {
    g[KEY] = {
      timer: null,
      startedAt: null,
      lastTickAt: null,
      lastTickStats: null,
      tickCount: 0,
      shutdownHooked: false,
    };
  }
  return g[KEY];
}

export function startWatcher(): void {
  const state = getState();
  if (state.timer) return; // already running
  const intervalMs = Number(
    process.env.EMISSARY_POLL_INTERVAL_MS ?? DEFAULT_INTERVAL_MS
  );
  state.startedAt = Date.now();

  // Run one tick immediately so the first poll happens promptly, then
  // schedule recurring ticks. We don't await — fire-and-forget into the loop.
  const runOnce = async () => {
    try {
      const stats = await callTick();
      state.lastTickAt = Date.now();
      state.lastTickStats = stats;
      state.tickCount++;
      if (stats.errors.length > 0) {
        console.warn(
          "[watcher] tick errors:",
          stats.errors.slice(0, 3).join(" | ")
        );
      }
    } catch (err) {
      console.error("[watcher] uncaught tick error:", err);
    }
  };

  // initial tick
  void runOnce();
  state.timer = setInterval(runOnce, intervalMs);

  // Shutdown hook (only once, even across HMR — the flag lives on the
  // symbol-keyed global state). Clears the interval so the process can exit
  // promptly under SIGTERM/SIGINT instead of waiting for an in-flight tick.
  if (!state.shutdownHooked) {
    state.shutdownHooked = true;
    const onExit = (signal: string) => () => {
      console.log(`[watcher] received ${signal}, stopping`);
      stopWatcher();
    };
    process.once("SIGTERM", onExit("SIGTERM"));
    process.once("SIGINT", onExit("SIGINT"));
  }

  console.log(`[watcher] started; polling every ${intervalMs}ms`);
}

export function stopWatcher(): void {
  const state = getState();
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  // A3: close the SQLite handle synchronously so the WAL checkpoint completes
  // before Node exits. Static import is safe here — lib/watcher is only ever
  // pulled into the Node runtime (instrumentation-node + nodejs API routes),
  // never into edge bundles.
  //
  // Note: if a tick is in flight at SIGTERM time, the running
  // `await client.getLogs(...)` (RPC round-trip) keeps the event loop alive
  // until it resolves — typically a few seconds. The "[watcher] received
  // <signal>, stopping" log will therefore appear *before* the process
  // actually exits. Tightening this would require making tick() cancellable,
  // which is non-trivial under viem's API.
  try {
    closeDb();
  } catch {
    // best-effort; ignore errors during shutdown
  }
}

export function watcherStatus() {
  const s = getState();
  return {
    running: s.timer !== null,
    startedAt: s.startedAt,
    lastTickAt: s.lastTickAt,
    lastTickStats: s.lastTickStats,
    tickCount: s.tickCount,
  };
}
