import {
  deleteSubscription,
  getSubscription,
  type SubscriptionRow,
} from "@/lib/db/subscriptions";
import { recentDeliveriesFor } from "@/lib/db/deliveries";
import { maskDiscordWebhook } from "@/lib/alerts/channels/discord";
import { ok, fail } from "@/lib/api/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function redactForRead(sub: SubscriptionRow): SubscriptionRow {
  return {
    ...sub,
    channels: sub.channels.map((c) => {
      if (c.channel === "discord" && c.recipient) {
        return { ...c, recipient: maskDiscordWebhook(c.recipient) };
      }
      return c;
    }),
  };
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const sub = getSubscription(id);
  if (!sub) return fail("Not found", 404);
  return ok({
    subscription: {
      ...redactForRead(sub),
      recentDeliveries: recentDeliveriesFor(id, 20),
    },
  });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const okFlag = deleteSubscription(id);
  if (!okFlag) return fail("Not found", 404);
  return ok({ deleted: true });
}
