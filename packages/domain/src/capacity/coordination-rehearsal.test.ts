import { expect, test } from "bun:test";
import { rehearsePace, rehearseDelivery } from "./coordination-rehearsal-pace";
import { rehearseHandoff } from "./coordination-rehearsal-receipts";
import { rehearseTransfer, replayOperations, contestSlot } from "./coordination-rehearsal";

test("a lost commit reply stays pending across transfer, with no resend or inherited receipt", async () => {
  const trace = await rehearseHandoff();
  expect(trace.afterLoss).toMatchObject({ pending: 1, settled: 0, proposals: 0 });
  expect(trace.noIssuer).toBe("conflict");
  expect(trace.staleIssuer).toBe("conflict");
  expect(trace.lateReceipt).toMatchObject({ pending: 1, settled: 0, proposals: 0 });
  expect(trace.reacquired).toMatchObject({ pending: 1, settled: 0, proposals: 0 });
  expect(trace.submissions).toBe(1);
  expect(trace.committed).toBe(1);
  expect(trace.originalRecovered).toBe(true);
  expect(trace.remaining).toEqual([trace.originalRequest]);
  expect(trace.starts).toBe(0);
});

test("a later owner cannot free a new reservation with the earlier return", async () => {
  const sequence = await replayOperations();
  expect(sequence.offers).toEqual(["validation", "publication", "merge"]);
  expect(sequence.order).toEqual([
    ["12:12:29", "validation", "started"],
    ["12:19:48", "validation", "returned"],
    ["12:21:12", "publication", "started"],
    ["12:23:28", "publication", "returned"],
    ["12:30:10", "merge", "started"],
    ["12:30:33", "merge", "returned"],
  ]);
  expect(sequence.unconfirmed).toMatchObject({ proposals: 0, returns: 0, refusedEvents: 1 });
  expect(sequence.intervening).toEqual(["started"]);
  expect(sequence.duplicates).toBe(0);
  expect(sequence.recovered).toBe(true);
  expect(sequence.unpriced).toBe(true);
  expect(sequence.outstanding).toEqual([]);
  expect(await replayOperations()).toEqual(sequence);
});

test("priority cannot interrupt protected work or admit an unverified route", async () => {
  const report = await contestSlot();
  expect(report.whileOccupied).toEqual([0, 0, 0]);
  expect(report.blockedRoutes).toEqual([0, 0, 0, 0]);
  expect(report.offers).toEqual(["ordinary", "urgent", "dependency"]);
  expect(report.beforeExpiry).toEqual(["dependency"]);
  expect(report.expired).toEqual(["expired"]);
  expect(report.lateAcceptance).toBe(1);
  expect(report.ambiguous).toBe(1);
});

test("renewal and a day-only announcement change the advice but preserve the pause", async () => {
  const trial = await rehearsePace();
  expect(trial.renewals).toBe(1);
  expect(trial.pausedOffers).toBe(0);
  expect(trial.dayNotices).toBe(1);
  expect(trial.disputedBasis).not.toBe("announced");
  expect(trial.resumed).toBe(1);
  expect(trial.basis).toBe("operator-estimate");
  expect(trial.pointsPerHour).toBeCloseTo(69 / 6);
  expect(trial.unchanged).toBe(0);
  expect(trial.proposals).toEqual(["eligible"]);
  expect(trial.eligible).toEqual(["advise", "held", "inactive"]);
  expect(trial.incumbentTokens).toBeNull();
});

test.each(["applied", "held"] as const)(
  "the original Interchat obligation survives every interruption (%s)",
  async (outcome) => {
    const trace = await rehearseDelivery(outcome);
    expect(trace.unavailable).toMatchObject({ pending: 1, proposals: 0, settled: 0 });
    // Acknowledgment only becomes due once insertion is verified.
    expect(trace.acceptance).toMatchObject({
      pending: 1,
      pendingAcknowledgments: 0,
      recipients: [{ inserted: false, acknowledged: false }],
    });
    expect(trace.insertion.pendingAcknowledgments).toBe(1);
    expect(trace.insertion.recipients).toMatchObject([
      { inserted: true, acknowledged: false, decided: false, resolved: false },
    ]);
    expect(trace.acknowledgment).toMatchObject({
      pending: 1,
      settled: 0,
      pendingAcknowledgments: 0,
    });
    expect(trace.mismatch).toMatchObject({ pending: 1, settled: 0 });
    expect(trace.decision.recipients).toMatchObject([
      { held: outcome === "held", worked: false, decided: true },
    ]);
    expect(trace.worked).toBe(outcome === "applied");
    expect(trace.returned).toBe(outcome === "applied");
    expect(trace.settled).toBe(1);
    expect(trace.stats).toMatchObject({ submissions: 1, committed: 1 });
    expect(trace.overnight).toEqual({ proposals: 0, changes: 0, lookups: 0, remaining: 0 });
  }
);

test("a transfer keeps occupied slots and never renews an offer from a former issuer", async () => {
  const trace = await rehearseTransfer();
  expect(trace.vacant).toBe("conflict");
  expect(trace.noWrite).toBe(true);
  expect(trace.whileRunning).toMatchObject({ proposals: 0, returns: 0, refusedEvents: 1 });
  expect(trace.afterExit).toMatchObject({ proposals: 1, returns: 1 });
  expect(trace.rollback).toMatchObject({ proposals: 0, refusedEvents: 1 });
  expect(trace.superseded).toBe("conflict");
  expect(trace.issuers).toEqual(["one", "two", "three"]);
  expect(trace.final).toEqual(["returned", "expired", "returned"]);
  expect(trace.starts).toEqual(["protected", "urgent"]);
  expect(trace.recovered).toBe(true);
});

test("dated comparisons credit only the three scoped openings and no unsourced costs", async () => {
  const result = await replayOperations();
  expect(result.compared).toEqual([
    ["work:validation", "offered", true],
    ["work:publication", "offered", true],
    ["work:merge", "offered", true],
  ]);
  expect(result.missedHolds).toBe(0);
  expect(result.obligations).toBeGreaterThan(result.compared.length);
  expect(result.unpriced).toBe(true);
});

test.each([null, 11.5])(
  "only material changes generate notices and only eligible guidance reaches work (cap %s)",
  async (rate) => {
    const trial = await rehearsePace(rate);
    expect(trial.attempts).toEqual([0]);
    expect(trial.notices).toEqual([
      ["renewed", 1, "held"],
      // The dispute and the later dated replacement are separate changes.
      ["disputed", 1, "held"],
      ["day", 1, "held"],
      ["resumed", 1, "returned"],
    ]);
    expect(trial.unsettled).toEqual([]);
    expect(trial.extraSubmissions).toBe(0);
    expect(trial.actions).toEqual(["eligible"]);
    expect(trial.receipts).toBe(4);
  }
);

test("the original chat, successor service and returning chat each submit as their own tenure", async () => {
  const trace = await rehearseHandoff();
  expect(trace.writes).toEqual([
    ["chat", "a", "one", 1],
    ["service", "b", "two", 2],
    ["chat", "c", "three", 3],
  ]);
  expect(trace.successors).toEqual([
    { sender: "service", pending: 1, settled: 1, held: true },
    { sender: "chat", pending: 1, settled: 1, held: true },
  ]);
  expect(trace.foreign).toEqual(["unavailable", "unavailable"]);
  expect(trace.remaining).toEqual([trace.originalRequest]);
  expect(trace.starts).toBe(0);
});

test("each material pace change survives loss as a pinned duty until the same receipt settles it", async () => {
  const trial = await rehearsePace();
  expect(trial.dispatches).toEqual([
    ["renewed", 1, 1, 1, "held"],
    ["disputed", 1, 1, 1, "held"],
    ["day", 1, 1, 1, "held"],
    ["resumed", 1, 1, 1, "returned"],
  ]);
  expect(trial.ledger.requests).toHaveLength(4);
  expect(new Set(trial.ledger.requests).size).toBe(4);
  expect(trial.ledger.settled).toEqual(trial.ledger.requests);
  expect(trial.ledger.recipientHolders).toEqual(
    Array(4).fill("00000000-0000-4000-8000-000000000011")
  );
  expect(trial.ledger.pending).toEqual([]);
  expect(trial.ledger.recovered).toBe(4);
  expect(trial.ledger.writes).toBe(4);
  expect(trial.ledger.commitLosses).toBe(1);
  expect(trial.ledger.lateLookups).toBe(0);
});

test("the dated openings compare competing jobs and expose disagreement on changed inputs", async () => {
  const trial = await replayOperations();
  expect(trial.contenders).toEqual([8, 8, 8]);
  expect(trial.releases).toEqual([0, 0, 0]);
  expect(trial.proposals).toEqual([
    ["validation", "test-model", "included", 1],
    ["publication", "test-model", "included", 1],
    ["merge", "test-model", "included", 1],
  ]);
  expect(trial.controls).toEqual([
    ["unchanged", "validation", true],
    ["reverse", "validation", true],
    ["higher-priority", "ordinary", false],
    ["released", "independent", false],
    ["fits", "oversize", false],
    ["priced", "unpriced", false],
    ["supported", "wrong-model", false],
    ["pace", null, false],
    ["funding", null, false],
    ["quota", null, false],
  ]);
  expect(trial.duplicates).toBe(0);
  expect(trial.outstanding).toEqual([]);
});

test("revoked senders cannot reach the repository during either vacancy or after reacquisition", async () => {
  const trace = await rehearseHandoff();
  expect(trace.revoked).toEqual([
    ["vacant", "chat", "unavailable", 0],
    ["service", "chat", "unavailable", 0],
    ["rollback-gap", "service", "unavailable", 0],
    ["returned", "service", "unavailable", 0],
    ["returned", "chat", "unavailable", 0],
  ]);
  expect(trace.writes.length).toBe(3);
  expect(trace.remaining).toEqual([trace.originalRequest]);
});
