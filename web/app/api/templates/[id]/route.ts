import { getTemplate } from "@/lib/templates/catalog";
import { ok, fail } from "@/lib/api/response";

export const runtime = "nodejs";

/**
 * M6: a single template by id, shaped so the response can be turned into a
 * POST /api/subscriptions body with nothing but a channel added:
 *
 *   { contract: template.address, events: template.recommendedEvents, channels: [...] }
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const template = getTemplate(id);
  if (!template) {
    return fail(`No template with id '${id}'`, 404);
  }

  return ok(
    {
      template,
      // Ready-to-post subset — the events pre-ticked in the UI.
      recommendedEvents: template.events
        .filter((e) => e.recommended)
        .map((e) => ({
          topic0: e.topic0,
          name: e.name,
          signature: e.signature,
        })),
    },
    { headers: { "cache-control": "public, max-age=300, s-maxage=3600" } }
  );
}
