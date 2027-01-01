import { expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";
import { projectWorkInstruction } from "./work-pace-instruction";

const at = Date.UTC(2026, 11, 28, 8);
const owner = "a".repeat(64);
const resetAt = at + 160 * HOUR_MS;
const until = at + 40 * HOUR_MS;
const instruction = {
  sourceRef: "operator-choice",
  confirmedBy: "operator",
  owner,
  resetAt,
  effectiveAt: at - 10,
  validUntil: until,
  target: { kind: "work-deadline", at: until },
  guideMs: 4 * HOUR_MS,
  tolerancePoints: 2,
  priority: ["eligible-work"],
  reservePoints: 0,
  stopLinePercent: 100,
};
const reading = {
  shortWindows: [],
  owner,
  resetAt,
  observedAt: at - 1200,
  receivedAt: at - 50,
  expiresAt: at + 60000,
  usedPercent: 20,
};
const issuer = {
  serviceId: "verified",
  tenure: "current",
  generation: 5,
  since: at - 1000,
  expiresAt: at + 20000,
};
const basis = { instruction, reading, issuer, holds: [], announcement: null };
const proposal = (input: unknown, now = at) => projectWorkInstruction(input, now, 2);

test("a work deadline can be used without public reset evidence and cannot assert a refill", () => {
  const result = proposal(basis);
  expect(result?.direction).toEqual({
    program: "codex",
    subject: owner,
    allowance: { scope: "none", limitId: "codex", durationMinutes: WEEK_MINUTES },
    mode: "pace",
    revision: 2,
    recordedAt: at - 10,
    validUntil: until,
    workingHorizon: { at: until, resetAt },
    priority: ["eligible-work"],
    guideMs: 4 * HOUR_MS,
    tolerancePoints: 2,
    reservePoints: 0,
    stopLinePercent: 100,
    estimate: null,
  });
  expect(result?.evidenceUntil).toBe(issuer.expiresAt);
  expect(proposal({ ...basis, holds: ["maintenance"] })?.holds).toEqual(["maintenance"]);
  expect(proposal({ ...basis, reading: { ...reading, usedPercent: 0 } })?.reading.usedPercent).toBe(
    0
  );
  expect(proposal(basis, issuer.expiresAt)).toBeNull();
  expect(proposal({ ...basis, reading: { ...reading, observedAt: at - 120000 } })).toBeNull();
});

test("a general pause stays a pause, preserving restrictions on separate operations", () => {
  const value = proposal({
    ...basis,
    instruction: { ...instruction, target: { kind: "pause" } },
    holds: ["other"],
  });
  expect(value?.direction.mode).toBe("pause");
  expect(value?.direction.estimate).toBeNull();
  expect(value?.direction).not.toHaveProperty("workingHorizon");
  expect(value?.holds).toEqual(["other"]);
});

test("estimates require the actual selected hour, date, time zone and matching notice", () => {
  const target = {
    kind: "estimate",
    at: until,
    localDate: "2026-12-29",
    localTime: "16:00",
    zone: "America/Los_Angeles",
    noticeRevision: "notice-1",
  };
  const announcement = {
    kind: "day",
    revision: "notice-1",
    date: target.localDate,
    observedAt: at - 500,
    expiresAt: at + 5000,
  };
  const data = { ...basis, instruction: { ...instruction, target }, announcement };
  expect(proposal(data)?.direction.estimate).toEqual({
    at: until,
    resetAt,
    noticeRevision: "notice-1",
  });
  expect(proposal(data)?.evidenceUntil).toBe(at + 5000);
  expect(proposal({ ...data, announcement: null })).toBeNull();
  expect(proposal({ ...data, announcement: { ...announcement, revision: "notice-2" } })).toBeNull();
  expect(proposal({ ...data, announcement: { ...announcement, expiresAt: at } })).toBeNull();
  for (const change of [
    { zone: "invalid" },
    { localDate: "2026-12-30" },
    { localTime: "15:59" },
    { localTime: null },
    { at: until - 1 },
  ]) {
    expect(
      proposal({ ...data, instruction: { ...instruction, target: { ...target, ...change } } })
    ).toBeNull();
  }
});

test("unknown, late, crossed or contradictory evidence never carries the chosen rate", () => {
  for (const change of [
    { reading: null },
    { issuer: null },
    { holds: null },
    { instruction: null },
    { authority: "forged" },
    ...[
      { owner: "b".repeat(64) },
      { expiresAt: at },
      { receivedAt: at + 1 },
      { usedPercent: -1 },
      { observedAt: at + 1 },
      { resetAt: resetAt + 1 },
    ].map((r) => ({ reading: { ...reading, ...r } })),
    ...[
      { effectiveAt: at + 1 },
      { confirmedBy: "worker" },
      { resetAt: resetAt + 1 },
      { validUntil: at },
      { validUntil: until + 1 },
      { tolerancePoints: NaN },
      { guideMs: 0 },
      { sourceRef: " " },
    ].map((i) => ({ instruction: { ...instruction, ...i } })),
    ...[{ generation: 0 }, { tenure: "" }, { since: at + 1 }].map((i) => ({
      issuer: { ...issuer, ...i },
    })),
  ])
    expect(proposal({ ...basis, ...change })).toBeNull();
  expect(projectWorkInstruction(basis, at, 0)).toBeNull();
});

test("planning targets at and beyond the signed end use only this week's hours", () => {
  const target = {
    kind: "estimate",
    at: until,
    zone: "America/Los_Angeles",
    localDate: "2026-12-29",
    localTime: "16:00",
    noticeRevision: null,
  };
  const announcement = { kind: "none", observedAt: at - 10, expiresAt: at + 1000 };
  for (const end of [until, at + 30 * HOUR_MS]) {
    const data = {
      ...basis,
      reading: { ...reading, resetAt: end },
      instruction: { ...instruction, resetAt: end, target },
      announcement,
    };
    const result = proposal(data);
    expect(result?.direction).toMatchObject({
      mode: "pace",
      validUntil: end,
      estimate: { at: end, resetAt: end, noticeRevision: null },
    });
    const deadline = proposal({
      ...data,
      instruction: {
        ...instruction,
        resetAt: end,
        target: { kind: "work-deadline", at: until },
      },
    });
    expect(deadline?.direction.workingHorizon).toEqual({ at: end, resetAt: end });
    expect(deadline?.direction.validUntil).toBe(end);
    expect(proposal(data, end)).toBeNull();
  }
});

test("the signed observation must explicitly cover every live short limit once", () => {
  const short = { durationMinutes: 300, usedPercent: 23.5, resetAt: at + 9000 };
  const input = (shortWindows: unknown) => ({ ...basis, reading: { ...reading, shortWindows } });
  expect(proposal(input([short]))?.evidenceUntil).toBe(short.resetAt);
  for (const bad of [
    undefined,
    [short, short],
    [{ ...short, usedPercent: 101 }],
    [{ ...short, resetAt: at }],
    [{ ...short, durationMinutes: WEEK_MINUTES }],
    [{ ...short, durationMinutes: 0 }],
    [{ ...short, resetAt: at + 6 * HOUR_MS }],
  ])
    expect(proposal(input(bad))).toBeNull();
});
