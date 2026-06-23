import { describe, it, expect } from "vitest";
import { extractEvents } from "@m1/events/parser";

// Leg 1 of the end-to-end flow: indexer → detection. Given a verified ABI,
// the parser must surface every event with the correct canonical signature
// and topic0 hash (and must NOT compute a topic0 for anonymous events, which
// never emit one).
describe("event detection (M1 parser)", () => {
  const abi = [
    {
      type: "event",
      name: "Transfer",
      anonymous: false,
      inputs: [
        { name: "from", type: "address", indexed: true },
        { name: "to", type: "address", indexed: true },
        { name: "value", type: "uint256", indexed: false },
      ],
    },
    {
      type: "event",
      name: "OrderFilled",
      anonymous: false,
      inputs: [
        {
          name: "order",
          type: "tuple",
          indexed: false,
          components: [
            { name: "maker", type: "address" },
            { name: "amount", type: "uint256" },
          ],
        },
      ],
    },
    {
      type: "event",
      name: "SecretPing",
      anonymous: true,
      inputs: [{ name: "n", type: "uint256", indexed: false }],
    },
    // Non-event entries must be ignored.
    { type: "function", name: "transfer", inputs: [], outputs: [] },
    { type: "constructor", inputs: [] },
  ];

  it("extracts only events, with canonical signatures", () => {
    const events = extractEvents(abi);
    expect(events.map((e) => e.name).sort()).toEqual([
      "OrderFilled",
      "SecretPing",
      "Transfer",
    ]);
  });

  it("computes the correct topic0 for Transfer", () => {
    const events = extractEvents(abi);
    const transfer = events.find((e) => e.name === "Transfer")!;
    expect(transfer.signature).toBe("Transfer(address,address,uint256)");
    // keccak256("Transfer(address,address,uint256)") — the canonical ERC-20
    // Transfer topic0.
    expect(transfer.topicHash).toBe(
      "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
    );
  });

  it("expands tuple parameters into canonical form", () => {
    const events = extractEvents(abi);
    const order = events.find((e) => e.name === "OrderFilled")!;
    expect(order.signature).toBe("OrderFilled((address,uint256))");
    expect(order.topicHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("does not compute a topic0 for anonymous events", () => {
    const events = extractEvents(abi);
    const secret = events.find((e) => e.name === "SecretPing")!;
    expect(secret.anonymous).toBe(true);
    expect(secret.topicHash).toBeNull();
  });
});
