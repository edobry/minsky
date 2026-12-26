import { describe, expect, test } from "bun:test";
import { parseSupervisorReceipt, reconcileResetReport, type ReportSource } from "./reset-receipts";
import { parseReportBook } from "./reset-receipts";
const NOW = Date.parse("2026-12-26T02:30:00Z");
const MINUTE = 60_000;
const OWNER = "a".repeat(64);
const POST = "27";
const marker: ReportSource = {
  account: OWNER,
  event: POST,
  announcedAt: NOW - 12 * MINUTE,
  deadline: NOW - 3 * MINUTE,
  observedAt: NOW - MINUTE,
  state: "expired",
  firstRefillAt: null,
};
const header = {
  account: OWNER,
  event: POST,
  reportedAt: NOW,
  announcedAt: marker.announcedAt,
  deadline: marker.deadline,
};
const control = { ...header, kind: "control" };
const receipt = {
  ...header,
  kind: "push",
  start: NOW - 10 * MINUTE,
  stop: NOW - MINUTE,
  work: [
    {
      receiptId: "receipt",
      startMs: NOW - 9 * MINUTE,
      endMs: NOW - 2 * MINUTE,
      retries: 1,
      outcome: "finished",
    },
  ],
  windows: [],
  usage: [
    {
      kind: "token_usage_record",
      responseId: "sensitive-response",
      receiptId: "receipt",
      atMs: NOW - 4 * MINUTE,
      effectiveModel: "gpt-6.3-astra",
      effectiveTier: "standard",
      usage: { input: 20, output: 5, cacheRead: 10 },
    },
  ],
  localTotalTokens: 25,
  host: { checked: 11, constrained: 2 },
};
describe("supervisor observations and the private report", () => {
  test("an account result alone and a no-push report have different meanings", () => {
    const initial = reconcileResetReport(null, marker, null, NOW);
    expect(initial?.entries[0]?.summary.activity).toBe("unknown");
    const reported = reconcileResetReport(initial, marker, parseSupervisorReceipt(control), NOW);
    expect(reported?.entries[0]?.summary.activity).toBe("control");
    expect(reported?.entries).toHaveLength(1);
    if (!reported) throw new Error("Expected a recorded control");
    expect(parseReportBook(reported)).toEqual(reported);
  });
  test("a late refill updates a saved report without adding a second copy", () => {
    const action = parseSupervisorReceipt(receipt);
    const first = reconcileResetReport(null, marker, action, NOW);
    const next = {
      ...marker,
      observedAt: NOW + MINUTE,
      state: "confirmed" as const,
      firstRefillAt: NOW,
    };
    const late = reconcileResetReport(parseReportBook(first), next, action, NOW + MINUTE);
    expect(late?.entries).toHaveLength(1);
    const result = late?.entries[0]?.summary;
    expect(result).toMatchObject({
      state: "confirmed",
      firstRefillAt: NOW,
      host: receipt.host,
      activity: "push",
      work: { started: 1, completed: 1 },
      tokens: { reconciliation: "matched" },
    });
    if (!late) throw new Error("Expected an updated report");
    expect(parseReportBook(late)).toEqual(late);
    for (const hidden of [OWNER, "sensitive-response", "receipt"])
      expect(JSON.stringify(result)).not.toContain(hidden);
  });
  test("a later check cannot replay an older snapshot over completed work", () => {
    const complete = reconcileResetReport(null, marker, parseSupervisorReceipt(receipt), NOW);
    const old = parseSupervisorReceipt({
      ...receipt,
      reportedAt: NOW - MINUTE,
      work: [],
      usage: [],
      localTotalTokens: null,
    });
    const check = { ...marker, observedAt: NOW + MINUTE };
    const result = reconcileResetReport(parseReportBook(complete), check, old, NOW + MINUTE);
    expect(result).toEqual(complete);
  });

  test("late account confirmation preserves pre-refill work when the original snapshot was replaced", () => {
    const periodEnd = NOW + 600 * MINUTE;
    const action = parseSupervisorReceipt({
      ...receipt,
      windows: [
        {
          kind: "weekly",
          accelerated: {
            start: { at: receipt.start, usedPercent: 15, period: `10080:${periodEnd}` },
            end: { at: receipt.stop, usedPercent: 17, period: `10080:${periodEnd}` },
          },
          adjacent: null,
          comparable: null,
        },
      ],
    });
    const observations = [
      { durationMinutes: 10080, observedAt: receipt.start, resetAt: periodEnd, usedPercent: 15 },
      { durationMinutes: 10080, observedAt: receipt.stop, resetAt: periodEnd, usedPercent: 17 },
    ];
    const first = reconcileResetReport(null, { ...marker, observations }, action, NOW);
    const next = {
      ...marker,
      observedAt: NOW + MINUTE,
      state: "confirmed" as const,
      firstRefillAt: NOW,
    };
    const saved = reconcileResetReport(parseReportBook(first), next, null, NOW + MINUTE);
    expect(parseReportBook(saved).entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: NOW,
      reportedAt: NOW,
      activity: "push",
      work: { completed: 1 },
      tokens: { coverage: { attributedTokens: 25 } },
      windows: [
        {
          firstRefillAt: NOW,
          refillGapMs: MINUTE,
          stopLagMs: -MINUTE,
          acceleratedAfterRefillMs: 0,
        },
      ],
    });
  });

  test("a refill within a push invalidates totals that cannot be split without a receipt", () => {
    const first = reconcileResetReport(null, marker, parseSupervisorReceipt(receipt), NOW);
    const next = {
      ...marker,
      observedAt: NOW + MINUTE,
      state: "confirmed" as const,
      firstRefillAt: NOW - 4 * MINUTE,
    };
    const partial = reconcileResetReport(parseReportBook(first), next, null, NOW + MINUTE);
    expect(parseReportBook(partial).entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: next.firstRefillAt,
      activity: "unknown",
      tokens: null,
      work: null,
    });
    const stale = parseSupervisorReceipt({
      ...receipt,
      reportedAt: NOW - MINUTE,
      work: [],
      usage: [],
    });
    expect(reconcileResetReport(partial, next, stale, NOW + MINUTE)).toEqual(partial);
    const restored = reconcileResetReport(
      partial,
      next,
      parseSupervisorReceipt(receipt),
      NOW + MINUTE
    );
    expect(restored?.entries[0]?.summary).toMatchObject({
      activity: "push",
      work: { started: 1 },
      tokens: { coverage: { attributedTokens: 0 } },
    });
  });

  test("never borrows evidence from another event, account, publication or future receipt", () => {
    for (const patch of [
      { event: "29" },
      { account: "b".repeat(64) },
      { announcedAt: marker.announcedAt - 1 },
      { reportedAt: NOW + 1 },
      { deadline: marker.deadline + 1 },
    ]) {
      const evidence = parseSupervisorReceipt({ ...receipt, ...patch });
      expect(reconcileResetReport(null, marker, evidence, NOW)?.entries[0]?.summary.activity).toBe(
        "unknown"
      );
    }
    expect(reconcileResetReport(null, { ...marker, observedAt: NOW + 1 }, null, NOW)).toBeNull();
  });
  test("neither a forged account response nor free text can be admitted as a receipt", () => {
    for (const input of [
      { ...control, deadline: undefined },
      { ...control, deadline: marker.announcedAt },
      { ...control, firstRefillAt: NOW },
      { ...control, work: [] },
      { ...receipt, stop: NOW + 1 },
      { ...receipt, usage: [{ ...receipt.usage[0], raw: "sensitive" }] },
      { ...receipt, work: [{ ...receipt.work[0], message: "sensitive" }] },
      { ...receipt, host: { checked: 1, constrained: 2 } },
    ])
      expect(() => parseSupervisorReceipt(input)).toThrow("Invalid supervisor receipt");
    const valid = reconcileResetReport(null, marker, parseSupervisorReceipt(receipt), NOW);
    const entry = valid?.entries[0];
    if (!entry) throw new Error("Missing replay fixture");
    for (const invalid of [
      { ...valid, unknown: "value" },
      { ...valid, entries: [entry, entry] },
      { ...valid, entries: [{ ...entry, summary: { ...entry.summary, raw: "sensitive" } }] },
    ])
      expect(() => parseReportBook(invalid)).toThrow("Invalid reset report");
  });
});
