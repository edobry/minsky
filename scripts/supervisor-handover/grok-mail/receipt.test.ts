import { describe, expect, test } from "bun:test";

import { buildReceipt, exitCodeForReceipt, phaseFromDaemon } from "./receipt";

describe("grok receipt helpers", () => {
  test("phaseFromDaemon maps queue delivery", () => {
    expect(phaseFromDaemon("AGENT_HOST_SEND_DELIVERY_QUEUE")).toBe("queued");
    expect(phaseFromDaemon("AGENT_HOST_SEND_DELIVERY_INLINE")).toBe("delivered");
  });

  test("exitCodeForReceipt maps phases to process codes", () => {
    const queued = buildReceipt({
      id: "a",
      sessionId: "11111111-1111-4111-8111-111111111111",
      sender: "x",
      phase: "queued",
      channel: "daemon",
      note: "",
      ok: true,
    });
    expect(exitCodeForReceipt(queued)).toBe(3);
    const delivered = { ...queued, phase: "delivered" as const };
    expect(exitCodeForReceipt(delivered)).toBe(0);
  });
});
