import { describe, it, expect } from "vitest";
import { getAddress, keccak256, stringToHex } from "viem";

import {
  TEMPLATES,
  getTemplate,
  CATEGORY_LABELS,
  BUSY_PER_DAY,
  QUIET_PER_DAY,
  VOLUME_MEASURED_AT,
} from "@/lib/templates/catalog";
import volume from "@/lib/templates/volume.json";
import { GET as listTemplates } from "@/app/api/templates/route";
import { GET as getTemplateRoute } from "@/app/api/templates/[id]/route";

// The catalog is static data, so everything below runs offline. The live ABI
// check at the bottom is opt-in (EMISSARY_LIVE_SMOKE=1) like live-smoke.test.ts.

describe("template catalog", () => {
  it("ships templates", () => {
    expect(TEMPLATES.length).toBeGreaterThan(0);
  });

  it("has unique ids", () => {
    const ids = TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("stores checksummed Arbitrum addresses", () => {
    for (const t of TEMPLATES) {
      expect(t.address, t.id).toBe(getAddress(t.address));
    }
  });

  it("uses known categories", () => {
    for (const t of TEMPLATES) {
      expect(Object.keys(CATEGORY_LABELS), t.id).toContain(t.category);
    }
  });

  it("pre-selects at least one event per template", () => {
    for (const t of TEMPLATES) {
      expect(t.recommendedCount, t.id).toBeGreaterThan(0);
      expect(t.recommendedCount).toBe(
        t.events.filter((e) => e.recommended).length
      );
    }
  });

  it("writes canonical signatures with no whitespace", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        expect(e.signature, `${t.id}/${e.name}`).toMatch(
          /^[A-Za-z_$][A-Za-z0-9_$]*\([^\s]*\)$/
        );
      }
    }
  });

  /**
   * topic0 is derived in the catalog via viem's `toEventSelector`. Re-deriving
   * it here straight from keccak256(signature) means a wrong hash can't pass
   * just because both sides share one helper — this is the check that a
   * hand-edited signature is what actually gets subscribed to.
   */
  it("derives topic0 as keccak256 of the signature", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        expect(e.topic0, `${t.id}/${e.signature}`).toBe(
          keccak256(stringToHex(e.signature))
        );
      }
    }
  });

  it("derives the event name from the signature", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        expect(e.signature.startsWith(`${e.name}(`), e.signature).toBe(true);
      }
    }
  });

  it("has no duplicate events within a template", () => {
    for (const t of TEMPLATES) {
      const topics = t.events.map((e) => e.topic0);
      expect(new Set(topics).size, t.id).toBe(topics.length);
    }
  });

  it("explains every event", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        expect(e.why.length, `${t.id}/${e.name}`).toBeGreaterThan(10);
      }
    }
  });

  /**
   * `quietReason` is what excuses a pre-selected event from the 30-day
   * liveness check, so it has to carry an actual argument. A one-word marker
   * would turn the check back into the silent zero it was built to replace.
   */
  it("makes every quiet-event exception argue its case", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        if (e.quietReason === undefined) continue;
        expect(e.quietReason.length, `${t.id}/${e.name}`).toBeGreaterThan(40);
      }
    }
  });

  it("only excuses events that are actually pre-selected", () => {
    // An unticked event nobody subscribes to by default doesn't need one, and
    // an unused excuse is an excuse nobody reviewed.
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        if (e.quietReason === undefined) continue;
        expect(e.recommended, `${t.id}/${e.name}`).toBe(true);
      }
    }
  });

  it("looks up by id", () => {
    expect(getTemplate(TEMPLATES[0]!.id)?.id).toBe(TEMPLATES[0]!.id);
    expect(getTemplate("nope")).toBeNull();
  });
});

/**
 * `highVolume` is derived from volume.json rather than hand-set, so the thing
 * worth testing is that the derivation covers the catalog in both directions:
 * no event ships unmeasured (it would silently render as quiet), and no
 * measurement outlives the event it described.
 */
describe("measured event volume", () => {
  it("measures every event in every template", () => {
    const unmeasured: string[] = [];
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        if (e.perDay === null) unmeasured.push(`${t.id}/${e.name}`);
      }
    }
    expect(
      unmeasured,
      "run `node scripts/measure-template-volume.mjs` after adding events"
    ).toEqual([]);
  });

  it("carries no rates for events the catalog dropped", () => {
    const live = new Set(
      TEMPLATES.flatMap((t) => t.events.map((e) => `${t.id}/${e.name}`))
    );
    const stale: string[] = [];
    for (const [id, events] of Object.entries(volume.rates)) {
      for (const name of Object.keys(events)) {
        if (!live.has(`${id}/${name}`)) stale.push(`${id}/${name}`);
      }
    }
    expect(stale).toEqual([]);
  });

  it("bands every measured event, and flags only the busy ones", () => {
    for (const t of TEMPLATES) {
      for (const e of t.events) {
        const where = `${t.id}/${e.name} @ ${e.perDay}/day`;
        if (e.perDay === null) {
          expect(e.band, where).toBeNull();
        } else if (e.perDay >= BUSY_PER_DAY) {
          expect(e.band, where).toBe("busy");
        } else if (e.perDay <= QUIET_PER_DAY) {
          expect(e.band, where).toBe("quiet");
        } else {
          expect(e.band, where).toBe("moderate");
        }
        expect(e.highVolume, where).toBe(e.band === "busy");
      }
    }
  });

  it("leaves a band between quiet and busy rather than one cutoff", () => {
    // The gap is the whole point: a single threshold made events near it flip
    // between runs. Collapsing it back to a cutoff should fail here.
    expect(BUSY_PER_DAY).toBeGreaterThan(QUIET_PER_DAY * 2);
  });

  it("sums the pre-selected rate server-side", () => {
    for (const t of TEMPLATES) {
      const expected = t.events
        .filter((e) => e.recommended)
        .reduce((sum, e) => sum + (e.perDay ?? 0), 0);
      expect(t.preselectedPerDay, t.id).toBe(expected);
      expect(t.preselectedHighVolume, t.id).toBe(expected >= BUSY_PER_DAY);
    }
  });

  it("records when the sample was taken", () => {
    expect(VOLUME_MEASURED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  /**
   * Rates rot. A committed snapshot with no expiry would keep rendering a
   * confident "≈3,600/day" long after it stopped being true, so staleness
   * fails the build rather than shipping quietly.
   */
  it("ships rates measured within the last 90 days", () => {
    const ageDays =
      (Date.now() - Date.parse(VOLUME_MEASURED_AT)) / 86_400_000;
    expect(
      ageDays,
      `volume.json is ${Math.round(ageDays)} days old — run ` +
        `\`node scripts/measure-template-volume.mjs\``
    ).toBeLessThan(90);
  });

  it("records contract-level activity for every template", () => {
    // Diagnostic context for reading a 0 rate — see the measurement script.
    // Asserted only so a template can't be added without being measured at all.
    for (const t of TEMPLATES) {
      expect(
        volume.contractTotals as Record<string, number>,
        t.id
      ).toHaveProperty(t.id);
    }
  });
});

describe("GET /api/templates", () => {
  it("returns the whole catalog", async () => {
    const res = await listTemplates(
      new Request("http://localhost/api/templates")
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.total).toBe(TEMPLATES.length);
    expect(json.data.templates).toHaveLength(TEMPLATES.length);
    expect(json.data.categories.lending).toBe("Lending");
  });

  it("filters by category", async () => {
    const res = await listTemplates(
      new Request("http://localhost/api/templates?category=governance")
    );
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.templates.length).toBeGreaterThan(0);
    for (const t of json.data.templates) {
      expect(t.category).toBe("governance");
    }
  });

  it("rejects an unknown category", async () => {
    const res = await listTemplates(
      new Request("http://localhost/api/templates?category=banana")
    );
    expect(res.status).toBe(400);
    expect((await res.json()).ok).toBe(false);
  });
});

describe("GET /api/templates/[id]", () => {
  it("returns a template plus a ready-to-post event list", async () => {
    const target = TEMPLATES[0]!;
    const res = await getTemplateRoute(
      new Request(`http://localhost/api/templates/${target.id}`),
      { params: Promise.resolve({ id: target.id }) }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.template.id).toBe(target.id);
    expect(json.data.recommendedEvents).toHaveLength(target.recommendedCount);
    // Exactly the shape POST /api/subscriptions validates.
    for (const e of json.data.recommendedEvents) {
      expect(Object.keys(e).sort()).toEqual(["name", "signature", "topic0"]);
    }
  });

  it("404s on an unknown id", async () => {
    const res = await getTemplateRoute(
      new Request("http://localhost/api/templates/nope"),
      { params: Promise.resolve({ id: "nope" }) }
    );
    expect(res.status).toBe(404);
  });
});

// ─── live drift check ────────────────────────────────────
//
// Templates pin an address + signature pair that only the chain can confirm.
// This re-discovers every template contract against real Arbiscan/RPC and
// asserts each pinned event still exists in the verified ABI with the same
// topic0. It catches both a typo'd signature and a proxy upgrade that retired
// an event. Opt in with:
//
//   EMISSARY_LIVE_SMOKE=1 npm test
//
const LIVE = process.env.EMISSARY_LIVE_SMOKE === "1";

describe.skipIf(!LIVE)("template drift vs live ABI", () => {
  it(
    "every template event exists on its contract",
    async () => {
      // Imported lazily so a non-live run never loads the RPC/Arbiscan config.
      const { POST: discover } = await import("@/app/api/discover/route");
      const problems: string[] = [];

      for (const t of TEMPLATES) {
        const res = await discover(
          new Request("http://localhost/api/discover", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ address: t.address }),
          })
        );
        const json = await res.json();
        if (!json.ok) {
          problems.push(`${t.id}: discovery failed — ${json.error}`);
          continue;
        }

        const byTopic = new Map<string, string>(
          json.data.events
            .filter((e: { topicHash: string | null }) => e.topicHash !== null)
            .map((e: { topicHash: string; name: string }) => [
              e.topicHash,
              e.name,
            ])
        );

        for (const e of t.events) {
          const found = byTopic.get(e.topic0);
          if (!found) {
            problems.push(`${t.id}: ${e.signature} not in live ABI`);
          } else if (found !== e.name) {
            problems.push(
              `${t.id}: topic0 for ${e.signature} resolves to ${found}`
            );
          }
        }

        // Stay under the Arbiscan free-tier rate limit.
        await new Promise((r) => setTimeout(r, 400));
      }

      expect(problems).toEqual([]);
    },
    180_000
  );
});
