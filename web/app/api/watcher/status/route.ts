import { watcherStatus } from "@/lib/watcher";
import { ok } from "@/lib/api/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// N-5: wrap under named key for envelope consistency. Clients access
// `env.data.watcher.X` like every other endpoint exposes `env.data.<thing>.X`.
export async function GET() {
  return ok({ watcher: watcherStatus() });
}
