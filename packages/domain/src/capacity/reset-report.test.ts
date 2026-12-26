import { describe, expect, test } from "bun:test";
import { assembleResetReport, updateResetReports, type ResetCloseout } from "./reset-report";
import type { ResetGainWindow } from "./reset-gain";

const S = 1_000;
const START = Date.parse("2026-12-25T21:52:23Z");
const LAST = START + 3400 * S;
const REFILL = LAST + 7_875;
const END = REFILL + 6 * S;
const ACCOUNT = "private-account";
const EVENT = "private-event";
const RUN = "private-receipt";
const resetAt = END + 7 * 24 * 3600 * S;
const period = `10080:${resetAt}`;
const verified = [
  { observedAt: START, usedPercent: 50, resetAt, durationMinutes: 10080 },
  { observedAt: LAST, usedPercent: 73, resetAt, durationMinutes: 10080 },
] as const;
const span = (from: number, to: number, a: number, b: number): ResetGainWindow => ({
  start: { at: from, usedPercent: a, period },
  end: { at: to, usedPercent: b, period },
});
function closeout() {
  return {
    account: ACCOUNT,
    event: EVENT,
    announcedAt: START - 2 * 3600 * S,
    deadline: START - 3143 * S,
    state: "confirmed",
    firstRefillAt: REFILL,
    asOf: END,
    observations: verified,
    push: {
      event: EVENT,
      account: ACCOUNT,
      start: START,
      stop: END,
      work: [{ receiptId: RUN, startMs: START, endMs: END, outcome: "merged", retries: 1 }],
      windows: [
        {
          kind: "weekly",
          accelerated: span(START, LAST, 50, 73),
          adjacent: span(START - 2145 * S, START, 48, 50),
          comparable: span(START - 6000 * S, START - 2600 * S, 39, 45),
          usableRoomPoints: 50,
          monthlyFeeUsd: 200,
          billChangeUsd: 0,
          displacedCostUsd: 0,
        },
      ],
      localTotalTokens: 110,
      usage: [
        {
          kind: "token_usage_record",
          responseId: "private-response",
          receiptId: RUN,
          account: ACCOUNT,
          atMs: LAST - 100,
          effectiveModel: "gpt-6.3-astra",
          effectiveTier: "standard",
          usage: { input: 100, cacheRead: 25, output: 10 },
        },
      ],
    },
  } as const satisfies ResetCloseout;
}
describe("private reset closeout", () => {
  test("replays the observed December 25 push without counting a new allowance or declaring cash savings", () => {
    const event = closeout();
    const report = assembleResetReport(event);
    expect(report?.work).toMatchObject({
      started: 1,
      completed: 1,
      merged: 1,
      failures: 0,
      retries: 1,
    });
    const gain = report?.windows[0];
    expect(gain).toMatchObject({
      kind: "weekly",
      refillGapMs: 7875,
      acceleratedAfterRefillMs: 6000,
      cashChangeUsd: 0,
      accelerated: { consumedPoints: 23, unusedPoints: 27, fractionOfStartingRoom: 0.46 },
    });
    expect(gain?.incrementalPoints?.low).toBeCloseTo(17, 2);
    expect(gain?.incrementalPoints?.high).toBeCloseTo(19.83, 2);
    expect(gain?.planValueUsd?.low).toBeCloseTo(((200 * 12) / 52) * 0.17, 2);
    expect(report?.tokens?.coverage.attributedTokens).toBe(110);
    expect(JSON.stringify(report)).not.toContain("private-");
    expect(assembleResetReport(structuredClone(event))).toEqual(report);
  });
  test("only locally verified endpoints for this allowance can establish gain", () => {
    const sample = closeout();
    for (const observations of [
      [],
      verified.slice(1),
      ...[
        { resetAt: resetAt + 1 },
        { usedPercent: 99 },
        { durationMinutes: 300 },
        { observedAt: LAST + 1 },
      ].map((patch) => verified.map((v) => (v.observedAt === LAST ? { ...v, ...patch } : v))),
    ]) {
      const summary = assembleResetReport({ ...sample, observations });
      expect(summary?.windows[0]).toMatchObject({
        accelerated: null,
        incrementalPoints: null,
        planValueUsd: null,
      });
      expect(summary?.work?.merged).toBe(1);
    }
    const w = sample.push.windows[0];
    const change = (p: string) => ({
      ...w,
      accelerated: {
        start: { at: START, usedPercent: 50, period: p },
        end: { at: LAST, usedPercent: 73, period: p },
      },
    });
    const wrong = assembleResetReport({
      ...sample,
      push: { ...sample.push, windows: [change("different-week")] },
    });
    expect(wrong?.windows[0]?.incrementalPoints).toBeNull();
  });

  test("credits a merge after the push while cutting usage off at the stop", () => {
    const sample = closeout();
    const first = sample.push.usage[0];
    const report = assembleResetReport({
      ...sample,
      push: {
        ...sample.push,
        stop: LAST,
        usage: [
          first,
          { ...first, atMs: LAST, responseId: "at-stop" },
          { ...first, atMs: LAST + 1, responseId: "ordinary" },
        ],
      },
    });
    expect(report?.work).toMatchObject({ started: 1, completed: 1, merged: 1 });
    expect(report?.tokens?.coverage).toMatchObject({
      attributedTokens: 110,
      unattributedRecords: 2,
    });
  });

  test("an explicit no-push control is distinct from missing receipts", () => {
    const input = { ...closeout(), push: null };
    const missing = assembleResetReport(input);
    expect(missing).toMatchObject({ activity: "unknown", work: null, tokens: null });
    const control = assembleResetReport({ ...input, noPush: true });
    expect(control).toMatchObject({
      activity: "control",
      work: { started: 0, completed: 0 },
      tokens: null,
    });
    expect(assembleResetReport({ ...closeout(), noPush: true })).toBeNull();
  });

  test("a start after the local refill cannot count as work against the previous allowance", () => {
    const input = closeout();
    const push = input.push;
    const late = { ...push.work[0], startMs: REFILL, receiptId: "another" };
    const report = assembleResetReport({ ...input, push: { ...push, work: [...push.work, late] } });
    expect(report).toMatchObject({
      activity: "push",
      work: { started: 1, merged: 1, excluded: 1 },
    });
    expect(report?.windows[0]?.acceleratedAfterRefillMs).toBe(6000);
  });

  test("a continuing worker cannot bill responses from the new week to the previous push", () => {
    const input = closeout();
    const push = input.push;
    const response = push.usage[0];
    const usage = [
      response,
      { ...response, responseId: "boundary", atMs: REFILL },
      { ...response, responseId: "after", atMs: REFILL + 1 },
    ];
    const whole = assembleResetReport({
      ...input,
      state: "expired",
      firstRefillAt: null,
      push: { ...push, usage, localTotalTokens: 330 },
    });
    expect(whole?.tokens?.coverage.attributedTokens).toBe(330);
    const report = assembleResetReport({ ...input, push: { ...push, usage } });
    expect(report?.tokens).toMatchObject({
      reconciliation: "matched",
      coverage: { attributedResponses: 1, attributedTokens: 110, unattributedRecords: 2 },
    });
    const expected = (75 * 8 + 25 * 0.4 + 10 * 40) / 1_000_000;
    expect(assembleResetReport(input)?.tokens?.apiEquivalentUsd).toBe(expected);
    expect(report?.tokens?.apiEquivalentUsd).toBe(expected);
    expect(report?.windows[0]?.acceleratedAfterRefillMs).toBe(6000);
    const unmatched = assembleResetReport({
      ...input,
      push: { ...push, usage, localTotalTokens: 330 },
    });
    expect(unmatched?.tokens).toMatchObject({ reconciliation: "conflict", apiEquivalentUsd: null });
  });

  test("reports only aggregate host pressure and rejects counters that cannot reconcile", () => {
    const input = closeout();
    const host = { checked: 12, constrained: 4 };
    const report = assembleResetReport({ ...input, host });
    expect(report?.host).toEqual(host);
    expect(assembleResetReport({ ...input, host: { ...host, constrained: 13 } })).toBeNull();
    expect(assembleResetReport(input)?.host).toBeNull();
  });

  test("never credits a service recommendation or a different account with extra work", () => {
    const event = closeout();
    for (const change of [
      { push: null },
      { account: "second" },
      { event: "new" },
      { asOf: END - 1 },
    ]) {
      const report = assembleResetReport({ ...event, ...change });
      expect(report?.work ?? null).toBeNull();
      expect(report?.tokens ?? null).toBeNull();
      expect(report?.windows ?? []).toEqual([]);
    }
  });
  test("uses launch receipts once, keeps earlier work out and reports conflicting outcomes as unknown", () => {
    const event = closeout();
    const push = event.push;
    const first = push.work[0];
    const result = assembleResetReport({
      ...event,
      push: {
        ...push,
        work: [
          first,
          { ...first },
          { ...first, receiptId: "old", startMs: START - 1 },
          { ...first, receiptId: "second", outcome: "failed" },
          { ...first, receiptId: "third", outcome: "failed" },
          { ...first, receiptId: "third", outcome: "finished" },
        ],
      },
    });
    expect(result?.work).toEqual({
      started: 2,
      completed: 1,
      merged: 1,
      failures: 1,
      retries: 2,
      ambiguous: 1,
      excluded: 1,
    });
  });
  test("rejects a claimed confirmation without local observation and a future stop", () => {
    const event = closeout();
    expect(assembleResetReport({ ...event, firstRefillAt: null })).toBeNull();
    expect(assembleResetReport({ ...event, firstRefillAt: END + 1 })).toBeNull();
    expect(assembleResetReport({ ...event, state: "cancelled" })).toBeNull();
    expect(assembleResetReport({ ...event, deadline: event.announcedAt })).toBeNull();
  });
  test("does not sum fractions of unrelated allowances", () => {
    const event = closeout(),
      push = event.push,
      w = push.windows[0];
    const result = assembleResetReport({
      ...event,
      push: { ...push, windows: [w, { ...w, kind: "shorter" }] },
    });
    expect(result?.windows.map((g) => g.kind)).toEqual(["weekly", "shorter"]);
    expect(result?.windows[1]?.planValueUsd).toBeNull();
    expect(result).not.toHaveProperty("totalPercent");
  });
});
describe("private reset reports across ticks", () => {
  test("a restart and repeat leave just one report, then late evidence replaces its contents", () => {
    const input = closeout();
    const first = updateResetReports(null, { ...input, push: null });
    expect(first?.entries).toHaveLength(1);
    const repeat = updateResetReports(structuredClone(first), { ...input, push: null });
    expect(repeat).toEqual(first);
    const late = updateResetReports(repeat, { ...input, asOf: END + S });
    expect(late?.entries).toHaveLength(1);
    expect(late?.entries[0]?.summary.work?.merged).toBe(1);
    expect(updateResetReports(late, { ...input, push: null })).toEqual(late);
    expect(updateResetReports(late, { ...input, push: null, asOf: END + 2 * S })).toEqual(late);
    expect(JSON.stringify(late?.entries[0]?.summary)).not.toContain("private-");
  });

  test("a bounded history keeps verified endpoints while later samples rotate", () => {
    const original = closeout();
    const input = { ...original, state: "expired" as const, firstRefillAt: null };
    const first = updateResetReports(null, input);
    let book = first;
    for (let i = 1; i <= 100; i++) {
      const at = END + i * S;
      const evidence = { ...verified[1], observedAt: at };
      book = updateResetReports(book, { ...input, asOf: at, observations: [evidence] });
    }
    const last = book?.entries[0];
    expect(last?.observations?.length).toBeLessThanOrEqual(80);
    expect(last?.observations).toEqual(expect.arrayContaining(verified));
    expect(last?.summary.windows[0]?.incrementalPoints ?? null).toEqual(
      first?.entries[0]?.summary.windows[0]?.incrementalPoints ?? null
    );
    expect(last?.summary.windows[0]?.accelerated?.consumedPoints).toBe(23);
  });

  test("an absent receipt cannot evict the last pre-deadline observation during a long delay", () => {
    const input = { ...closeout(), deadline: LAST, state: "expired" as const, firstRefillAt: null };
    const pending = { ...input, push: null };
    let book = updateResetReports(null, pending);
    for (let i = 1; i <= 100; i++) {
      const at = END + i * S;
      const sample = { ...verified[1], observedAt: at };
      book = updateResetReports(book, { ...pending, asOf: at, observations: [sample] });
    }
    const amended = updateResetReports(book, { ...input, asOf: END + 101 * S, observations: [] });
    expect(amended?.entries[0]?.observations?.length).toBeLessThanOrEqual(80);
    expect(amended?.entries[0]?.summary.windows[0]?.accelerated?.consumedPoints).toBe(23);
  });

  test("disagreement with an older matched sample cannot create a measured gain", () => {
    const input = closeout();
    const first = updateResetReports(null, input);
    const repeated = updateResetReports(first, {
      ...input,
      observations: [verified[0], { ...verified[1], usedPercent: 72 }],
      push: {
        ...input.push,
        windows: [{ ...input.push.windows[0], accelerated: span(START, LAST, 50, 72) }],
      },
    });
    expect(repeated?.entries[0]?.summary.windows[0]?.incrementalPoints).toBeNull();
  });

  test.each(["missing", "older", "stale tick"])(
    "conflicting endpoint evidence invalidates the measured allowance with a %s receipt",
    (arrival) => {
      const input = closeout();
      const windows = input.push.windows;
      const accelerated = windows[0].accelerated;
      const nextShort = END + 3600 * S;
      const other = {
        kind: "shorter" as const,
        adjacent: null,
        comparable: null,
        accelerated: {
          start: { ...accelerated.start, period: `300:${nextShort}` },
          end: { ...accelerated.end, period: `300:${nextShort}` },
        },
      };
      const first = updateResetReports(null, {
        ...input,
        reportedAt: END + S,
        asOf: END + S,
        observations: [
          ...verified,
          ...verified.map((p) => ({ ...p, durationMinutes: 300, resetAt: nextShort })),
        ],
        push: { ...input.push, windows: [...windows, other] },
      });
      const before = first?.entries[0]?.summary;
      expect(before?.windows[0]?.accelerated?.consumedPoints).toBe(23);
      expect(before?.windows[0]?.planValueUsd).not.toBeNull();
      expect(before?.windows[1]?.accelerated?.consumedPoints).toBe(23);
      const conflicting = updateResetReports(structuredClone(first), {
        ...input,
        asOf: arrival === "stale tick" ? END : END + 2 * S,
        observations: [{ ...verified[1], usedPercent: 72 }],
        ...(arrival === "older" ? { reportedAt: END } : { push: null }),
      });
      const after = conflicting?.entries[0]?.summary;
      expect(after?.windows[0]).toMatchObject({
        accelerated: null,
        usableRoomPoints: null,
        refillGapMs: null,
        incrementalPoints: null,
        tokenDelta: null,
        usefulCompletionDelta: null,
        allocation: null,
        planValueUsd: null,
        confidence: "unknown",
      });
      expect(after?.windows[1] ?? null).toEqual(before?.windows[1] ?? null);
      expect(after?.work ?? null).toEqual(before?.work ?? null);
      expect(after?.tokens ?? null).toEqual(before?.tokens ?? null);
      expect(after?.reportedAt).toBe(END + S);
      expect(JSON.stringify(after)).not.toContain(period);
    }
  );

  test("a later local confirmation can refine expiry, without a late frame undoing it", () => {
    const input = closeout();
    const expired = {
      ...input,
      push: null,
      state: "expired" as const,
      asOf: LAST,
      firstRefillAt: null,
    };
    const first = updateResetReports(null, expired);
    const second = updateResetReports(first, input);
    expect(second?.entries[0]?.summary.state).toBe("confirmed");
    expect(updateResetReports(second, { ...expired, asOf: END + S })).toEqual(second);
    expect(
      updateResetReports(second, { ...input, firstRefillAt: REFILL + 1, asOf: END + S })
    ).toEqual(second);
  });

  test("a new notice stays separate, and a change of owner cannot reveal another account", () => {
    const old = updateResetReports(null, closeout());
    const next = { ...closeout(), event: "new", push: null, noPush: true as const, asOf: END + S };
    const current = updateResetReports(old, next);
    expect(current?.entries.map((row) => row.summary.activity)).toEqual(["control", "push"]);
    const other = updateResetReports(current, { ...next, account: "another" });
    expect(other?.entries).toHaveLength(1);
    expect(JSON.stringify(other)).not.toContain(ACCOUNT);
    expect(updateResetReports(old, { ...next, announcedAt: END + 2 * S })).toEqual(old);
  });
});
