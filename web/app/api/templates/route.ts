import {
  TEMPLATES,
  CATEGORY_LABELS,
  VOLUME_MEASURED_AT,
} from "@/lib/templates/catalog";
import { ok, fail } from "@/lib/api/response";

export const runtime = "nodejs";

/**
 * M6: the template catalog.
 *
 * Static data — no chain access, no database — so unlike /api/discover this
 * costs nothing to serve and is safe to cache. Integrators call it to build a
 * "get alerts" picker without shipping their own copy of the catalog.
 *
 *   GET /api/templates
 *   GET /api/templates?category=lending
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const category = searchParams.get("category");

  let templates = TEMPLATES;
  if (category) {
    if (!(category in CATEGORY_LABELS)) {
      return fail(
        `Unknown category '${category}'. Valid: ${Object.keys(CATEGORY_LABELS).join(", ")}`
      );
    }
    templates = TEMPLATES.filter((t) => t.category === category);
  }

  return ok(
    {
      total: templates.length,
      categories: CATEGORY_LABELS,
      // Lets a caller date the per-event `perDay` rates instead of trusting
      // them indefinitely.
      volumeMeasuredAt: VOLUME_MEASURED_AT,
      templates,
    },
    {
      // Immutable within a deploy; a new catalog ships with a new build.
      headers: { "cache-control": "public, max-age=300, s-maxage=3600" },
    }
  );
}
