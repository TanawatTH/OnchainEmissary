import { toEventHash } from "viem";
import type { ContractEvent, EventParam } from "../types";

// expand tuple types into their canonical form, e.g. (uint256,address)
function canonicalTupleType(input: any): string {
  if (!input.components) return "tuple";
  const inner = input.components
    .map((c: any) => (c.type === "tuple" ? canonicalTupleType(c) : c.type))
    .join(",");
  // preserve array suffix if present (tuple[], tuple[2], etc.)
  const suffix = input.type.slice("tuple".length);
  return `(${inner})${suffix}`;
}

export function extractEvents(abi: any[]): ContractEvent[] {
  const events: ContractEvent[] = [];

  for (const entry of abi) {
    if (entry.type !== "event") continue;

    const params: EventParam[] = (entry.inputs || []).map((input: any) => ({
      name: input.name,
      type: input.type === "tuple" ? canonicalTupleType(input) : input.type,
      indexed: !!input.indexed,
    }));

    const paramTypes = params.map((p) => p.type).join(",");
    const signature = `${entry.name}(${paramTypes})`;
    const isAnonymous = entry.anonymous === true;

    // M1-E: don't compute topic0 for anonymous events — they don't emit one.
    // Subscribing by the computed hash would never fire a real log.
    const topicHash = isAnonymous
      ? null
      : toEventHash({
          type: "event",
          name: entry.name,
          inputs: entry.inputs,
        });

    events.push({
      name: entry.name,
      signature,
      topicHash,
      anonymous: isAnonymous ? true : undefined,
      params,
    });
  }

  return events;
}
