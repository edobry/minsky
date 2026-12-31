import { describe, expect, test } from "bun:test";
import { evaluatePace, type PaceCheck, type PaceSnapshot } from "./service-pace";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";

const minute = 60_000;
const week = WEEK_MINUTES * minute;
const boundary = Date.UTC(2026, 11, 29, 7);
const before = boundary - minute;
const after = boundary + minute;

function windowAt(
  program: PaceCheck["program"],
  scope: string,
  at: number,
  renewal: number | null,
  used: number,
  durationMinutes = WEEK_MINUTES
): PaceCheck {
  return {
    program,
    allowance: { limitId: program, scope, durationMinutes },
    subject: "private-owner",
    expectedBy: at + 2 * minute,
    reading: {
      subject: "private-owner",
      observedAt: at,
      receivedAt: at,
      expiresAt: at + 2 * minute,
      resetAt: renewal,
      usedPercent: used,
    },
    holds: [],
  };
}

function mixed(at: number): PaceCheck[] {
  const renewed = at >= boundary;
  const end = renewed ? boundary + week : boundary;
  return [
    { ...windowAt("claude", SHARED_SCOPE, at, end, renewed ? 0 : 100), holds: ["reserved"] },
    { ...windowAt("claude", FABLE_SCOPE, at, end, renewed ? 0 : 83.3), holds: ["reserved"] },
    { ...windowAt("codex", "none", at, at + week, 61), reading: null },
    { ...windowAt("antigravity", "gemini", at, null, 0, 300), subject: null },
    windowAt("antigravity", "3p", at, boundary + 4 * 60 * minute, 35, 300),
    windowAt("grok", "all", at, boundary + 5 * 24 * 60 * minute, 10),
  ];
}

const evaluate = (at: number, checks: PaceCheck[], prior?: PaceSnapshot) =>
  evaluatePace({ now: at, checks, prior });

describe("the service evaluates each actual allowance independently", () => {
  test("a Claude week can renew while Codex is unavailable and a separate hold survives", () => {
    const initial = evaluate(before, mixed(before));
    const next = evaluate(after, mixed(after), initial.snapshot);
    expect(next.windows.map((w) => [w.program, w.allowance.scope, w.coverage])).toEqual([
      ["claude", SHARED_SCOPE, "current"],
      ["claude", FABLE_SCOPE, "current"],
      // A failed read cannot move the old deadline. This is now missed, beyond missing.
      ["codex", "none", "missed"],
      ["antigravity", "gemini", "unverified"],
      ["antigravity", "3p", "current"],
      ["grok", "all", "current"],
    ]);
    expect(next.windows.slice(0, 2).map((w) => [w.usedPercent, w.holds])).toEqual([
      [0, ["reserved"]],
      [0, ["reserved"]],
    ]);
    expect(next.changes.map((c) => c.reason)).toEqual(["renewed", "renewed", "coverage-lost"]);
    expect(JSON.stringify(next.changes)).not.toContain("private-owner");
    expect(JSON.stringify(next.changes)).not.toContain("usedPercent");
    const restored = JSON.parse(JSON.stringify(next.snapshot));
    expect(evaluate(after, mixed(after), restored).changes).toEqual([]);
    expect(evaluate(after, mixed(after), restored).snapshot).toEqual(next.snapshot);
  });
});

test("a scheduled boundary with no new reading opens one gap, then one real renewal", () => {
  const original = windowAt("codex", "none", before, boundary, 100);
  const first = evaluate(before, [original]);
  const due = evaluate(boundary, [original], first.snapshot);
  expect(due.windows[0]).toMatchObject({ coverage: "awaiting-renewal", usedPercent: null });
  expect(due.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  const absent = { ...original, reading: null, expectedBy: boundary };
  const missing = evaluate(after, [absent], due.snapshot);
  expect(missing.changes).toEqual([]);
  const next = windowAt("codex", "none", after, boundary + week, 0);
  const renewed = evaluate(after, [next], JSON.parse(JSON.stringify(missing.snapshot)));
  expect(renewed.changes.map((c) => c.reason)).toEqual(["renewed"]);
  expect(renewed.windows).toHaveLength(1);
  expect(renewed.windows[0]?.usedPercent).toBe(0);
  const replay = evaluate(after, [original], renewed.snapshot);
  expect(replay.changes).toEqual([]);
  expect(evaluate(after, [next], replay.snapshot).changes).toEqual([]);
});

test("every verified program progresses independently even if its peers or other windows do not", () => {
  const plans = [
    ["codex", "none", WEEK_MINUTES],
    ["claude", SHARED_SCOPE, WEEK_MINUTES],
    ["antigravity", "gemini", 300],
    ["antigravity", "3p", WEEK_MINUTES],
    ["grok", "all", WEEK_MINUTES],
  ] as const;
  for (const [program, scope, duration] of plans) {
    const initial = windowAt(program, scope, before, boundary, 90, duration);
    const renewed = windowAt(program, scope, after, boundary + duration * minute, 0, duration);
    const other = {
      ...windowAt("claude", FABLE_SCOPE, before, boundary + week, 85),
      reading: null,
    };
    const first = evaluate(before, [initial, other]);
    const result = evaluate(after, [other, renewed], first.snapshot);
    // The missing peer is now due too. Both obligations survive reordering independently.
    expect(result.changes).toEqual([
      { reason: "coverage-lost", windowIndex: 0 },
      { reason: "renewed", windowIndex: 1 },
    ]);
    const foreign = { ...renewed, subject: "another" };
    expect(evaluate(after, [foreign], first.snapshot).changes).toEqual([]);
    expect(
      evaluate(after, [{ ...renewed, subject: null }], first.snapshot).windows[0]?.coverage
    ).toBe("unverified");
  }
});

test("a missed collection retains a single obligation through restart until a fresh recovery", () => {
  const initial = windowAt("antigravity", "gemini", before, null, 60, 300);
  const first = evaluate(before, [initial]);
  const missed = evaluate(after, [{ ...initial, reading: null }], first.snapshot);
  expect(missed.windows[0]?.coverage).toBe("missed");
  expect(missed.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  const stale = evaluate(after, [initial], JSON.parse(JSON.stringify(missed.snapshot)));
  expect(stale.changes).toEqual([]);
  const next = windowAt("antigravity", "gemini", after, null, 58, 300);
  expect(evaluate(after, [next], stale.snapshot).changes.map((c) => c.reason)).toEqual([
    "recovered",
  ]);
});

test("an older response cannot undo the newer deadline, fresh evidence or an independent hold", () => {
  const latest = windowAt("codex", "none", after, boundary + week, 12);
  const first = evaluate(after, [latest]);
  const old = windowAt("codex", "none", before, boundary, 100);
  const late = evaluate(after, [{ ...old, holds: ["paused"] }], first.snapshot);
  expect(late.windows[0]).toMatchObject({
    coverage: "current",
    observedAt: after,
    receivedAt: after,
    expiresAt: after + 2 * minute,
    expectedBy: after + 2 * minute,
    usedPercent: 12,
    holds: ["paused"],
  });
  const expired = evaluate(after + 2 * minute, [old], late.snapshot);
  expect(expired.windows[0]?.usedPercent).toBeNull();
  expect(expired.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  const retry = evaluate(after + 3 * minute, [{ ...old, holds: ["reserved"] }], expired.snapshot);
  expect(retry.windows[0]?.holds).toEqual(["reserved"]);
  expect(retry.changes).toEqual([]);
});

test("same-time contradictory balances and a second copy cannot supply spendable capacity", () => {
  const high = windowAt("claude", SHARED_SCOPE, before, boundary, 100);
  const low = windowAt("claude", SHARED_SCOPE, before, boundary, 0);
  const first = evaluate(before, [high]);
  const conflict = evaluate(before, [low], first.snapshot);
  expect(conflict.windows[0]).toMatchObject({ coverage: "unverified", usedPercent: null });
  expect(conflict.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  expect(evaluate(before, [low], conflict.snapshot).changes).toEqual([]);
  const duplicated = evaluate(before, [high, low], first.snapshot);
  expect(duplicated.windows.every((w) => w.usedPercent === null)).toBe(true);
  expect(duplicated.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  const later = windowAt("claude", SHARED_SCOPE, before + 1, boundary, 100);
  expect(evaluate(before + 1, [later], duplicated.snapshot).changes.map((c) => c.reason)).toEqual([
    "recovered",
  ]);
});

test("the provider observation and its collection deadline have independent clocks", () => {
  const item = windowAt("antigravity", "3p", before, null, 60, 300);
  const first = evaluate(before, [{ ...item, expectedBy: boundary }]);
  const expired = evaluate(boundary, [{ ...item, expectedBy: after + minute }], first.snapshot);
  expect(expired.windows[0]?.coverage).toBe("missed");
  expect(expired.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  const retry = evaluate(boundary, [item], expired.snapshot);
  expect(retry.windows[0]?.usedPercent).toBeNull();
  expect(retry.changes).toEqual([]);
  expect(
    evaluate(after, [{ ...item, reading: null }], undefined).changes.map((c) => c.reason)
  ).toEqual(["coverage-lost"]);
});

test("untrusted or impossible samples cannot clear an exhausted week", () => {
  const original = windowAt("codex", "none", before, boundary, 100);
  const first = evaluate(before, [original]);
  const reading = original.reading;
  if (!reading) throw new Error("Expected the original reading");
  for (const invalid of [
    { ...reading, receivedAt: boundary + 1 },
    { ...reading, usedPercent: NaN },
    { ...reading, observedAt: reading.observedAt + 1 },
    { ...reading, subject: "other" },
    { ...reading, resetAt: before + week + 1 },
    { ...reading, resetAt: null },
    { ...reading, resetAt: before },
  ]) {
    const result = evaluate(before, [{ ...original, reading: invalid }], first.snapshot);
    expect(result.windows[0]).toMatchObject({ coverage: "unverified", usedPercent: null });
    expect(result.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  }
  const next = windowAt("codex", "none", before + 1, boundary, 0);
  expect(evaluate(before + 1, [next], first.snapshot).windows[0]?.usedPercent).toBeNull();
  const changed = windowAt("codex", "none", before + 1, before + 1 + week, 0);
  const pending = evaluate(before + 1, [changed], first.snapshot);
  expect(pending.windows[0]?.usedPercent).toBeNull();
  expect(pending.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
});

test("unavailable evidence cannot extend the previous collection deadline or defer a gap", () => {
  const initial = windowAt("grok", "all", before, boundary + week - minute, 10);
  const first = evaluate(before, [initial]);
  const failed = evaluate(
    after,
    [{ ...initial, reading: null, expectedBy: after + minute }],
    first.snapshot
  );
  expect(failed.windows[0]).toMatchObject({ coverage: "missed", expectedBy: after });
  const missing = evaluate(before, [{ ...initial, reading: null }]);
  expect(missing.windows[0]?.coverage).toBe("missing");
  expect(missing.changes).toEqual([]);
  const overdue = evaluate(
    after,
    [{ ...initial, reading: null, expectedBy: after + minute }],
    missing.snapshot
  );
  expect(overdue.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  expect(evaluate(after, [{ ...initial, reading: null }], overdue.snapshot).changes).toEqual([]);
});

test("a Codex replacement before the scheduled boundary needs the earlier binding and a later confirmation", () => {
  const priorAt = before - minute;
  const priorEnd = boundary + 60 * minute;
  const newEnd = boundary + week;
  const previous = evaluate(priorAt, [windowAt("codex", "none", priorAt, priorEnd, 98)]);
  const changed = windowAt("codex", "none", boundary, newEnd, 0);
  const first = evaluate(boundary, [changed], previous.snapshot);
  expect(first.windows[0]).toMatchObject({ coverage: "unverified", usedPercent: null });
  expect(first.changes.map((e) => e.reason)).toEqual(["coverage-lost"]);
  const confirmed = windowAt("codex", "none", after, newEnd, 0);
  const replacement = {
    subject: confirmed.subject,
    from: priorAt,
    to: boundary,
    confirmedAt: after,
    durationMinutes: WEEK_MINUTES,
    previousResetAt: priorEnd,
    resetAt: newEnd,
  };
  for (const invalid of [
    { ...replacement, subject: "unrelated" },
    { ...replacement, from: priorAt - 1 },
    { ...replacement, durationMinutes: 300 },
    { ...replacement, to: after },
    { ...replacement, confirmedAt: after + 1 },
    { ...replacement, previousResetAt: priorEnd - 1 },
  ]) {
    const unproven = evaluate(after, [{ ...confirmed, replacement: invalid }], first.snapshot);
    expect(unproven.changes).toEqual([]);
    expect(unproven.windows[0]?.usedPercent).toBeNull();
  }
  const renewed = evaluate(after, [{ ...confirmed, replacement }], first.snapshot);
  expect(renewed.changes.map((e) => e.reason)).toEqual(["renewed"]);
  expect(renewed.windows[0]?.usedPercent).toBe(0);
  expect(evaluate(after, [confirmed], renewed.snapshot).changes).toEqual([]);
});
