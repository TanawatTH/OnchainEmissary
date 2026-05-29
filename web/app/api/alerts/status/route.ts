import { getChannelStatuses } from "@/lib/alerts/dispatcher";
import { ok } from "@/lib/api/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return ok({ channels: getChannelStatuses() });
}
