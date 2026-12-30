import { expect, test } from "bun:test";
import { assessResetCycle, type ResetJournal } from "./reset-cycle";
import { matchResetInterval } from "./reset-interval";
import { parseResetJournal, projectResetOutlook, supervisorOutlook } from "./reset-journal";
import { WEEK_MINUTES } from "./reset-use";

const minute = 60_000;
const now = Date.UTC(2026, 11, 26);
const week = WEEK_MINUTES * minute;
const original = now + week / 2;
const renewal = now + week - 3 * minute;
const binding = "c".repeat(64);
const offer = {
  id: "52",
  sourceUrl: "https://x.com/thsottiaux/status/52",
  announcedAt: now - minute,
  status: "scheduled" as const,
  forecast: null,
  deadline: now + 12 * minute,
  verifiedUntil: now + 10 * minute,
  checkedAt: now,
};

type Options = {
  signed?: number;
  passive?: number;
  used?: number;
  credits?: number;
  plan?: string;
  binding?: string;
  missing?: boolean;
  changed?: boolean;
  short?: number;
};

function tick(prior: ResetJournal | null, i: number, resetAt = renewal, options: Options = {}) {
  const at = now + i * minute;
  const plan = options.plan ?? "promax";
  const rows = (observedAt: number) => {
    const row = {
      planType: plan,
      scope: "none",
      limitId: "codex",
      observedAt,
      receivedAt: at,
      resetAt,
      durationMinutes: WEEK_MINUTES,
      usedPercent: options.used ?? (resetAt === original ? 100 : 0),
    };
    return options.short === undefined
      ? [row]
      : [
          row,
          { ...row, durationMinutes: 300, resetAt: now + 30 * minute, usedPercent: options.short },
        ];
  };
  const input = {
    prior,
    now: at,
    binding: options.binding ?? binding,
    rows: [],
    offer: options.changed ? { ...offer, deadline: offer.deadline + minute } : offer,
    meter: {
      matched: true,
      direct: rows(options.signed ?? at),
      passive: options.missing ? [] : rows(options.passive ?? at),
      plan,
      localPlan: plan,
      availableResetCredits: options.credits ?? 0,
    },
    policy: { enabled: true, supervisorOnly: true as const, until: offer.deadline },
    host: null,
    work: null,
    applied: null,
  };
  return parseResetJournal(structuredClone(assessResetCycle(input, matchResetInterval)));
}

test("corroboration uses consecutive fresh pairs and survives compaction and restart", () => {
  const baseline = tick(null, 0, original);
  const pending = tick(baseline, 1);
  const result = tick(pending, 2, renewal, { used: 1 });
  expect(result.decision.end).toBeNull();
  expect(result.currentPeriod).toMatchObject({ resetAt: renewal, confirmedAt: now + 2 * minute });
  const rejected: Options[] = [
    { signed: now + minute },
    { passive: now + minute },
    { missing: true },
    { changed: true },
    { credits: 1 },
    { plan: "plus" },
    { binding: "e".repeat(64) },
  ];
  for (const options of rejected) {
    const broken = tick(pending, 2, renewal, options);
    expect(broken.currentPeriod).toBeUndefined();
    expect(tick(broken, 3).currentPeriod).toBeUndefined();
  }
  expect(tick(pending, 3).currentPeriod).toBeUndefined();
  expect(tick(result, 3, renewal, { used: 0 }).currentPeriod).toBeUndefined();
  expect(tick(pending, 2, original + minute).currentPeriod).toBeUndefined();
  const back = tick(result, 3, original);
  expect(back.currentPeriod).toBeUndefined();
  const returning = tick(back, 4, renewal, { used: 1 });
  expect(returning.currentPeriod).toBeUndefined();
  let latest = tick(returning, 5, renewal, { used: 1 });
  for (let i = 6; i <= 14; i++) latest = tick(latest, i, renewal, { used: i });
  expect(latest.currentPeriod?.confirmedAt).toBe(now + 2 * minute);
  expect(latest.frames.length).toBeLessThanOrEqual(5);
});

test("the private observation expires, respects shorter limits and leaves public advice unchanged", () => {
  const at = now + 14 * minute;
  const start = tick(null, 0, original);
  const before = tick(start, 13, renewal, { short: 100 });
  const settled = tick(before, 14, renewal, { short: 100 });
  const weekly = {
    limitId: "codex",
    scope: "none",
    planType: "promax",
    durationMinutes: WEEK_MINUTES,
    resetAt: renewal,
    usedPercent: 0,
    observedAt: at,
    receivedAt: at,
  };
  const short = { ...weekly, durationMinutes: 300, resetAt: now + 30 * minute, usedPercent: 100 };
  const both = [weekly, short];
  const read = (
    history = both,
    live = both,
    plan = "promax",
    credits = 0,
    clock = at,
    key = binding
  ) => supervisorOutlook(settled, key, live, clock, offer, history, plan, credits);
  expect(projectResetOutlook(settled, binding, both, at, offer)).toEqual(settled.decision.outlook);
  expect(read()).toMatchObject({
    status: "expired",
    confirmation: "unknown",
    recommended: "normal",
    currentPeriod: {
      resetAt: renewal,
      confirmedAt: at,
      observedAt: at,
      expiresAt: at + minute,
      usedPercent: 0,
      exhausted: true,
      timing: "overlap",
      timingReason: "The reported new week began before the old reading.",
    },
  });
  expect(read()?.currentPeriod).not.toHaveProperty("previous");
  for (const answer of [
    read([weekly]),
    read(both, [weekly]),
    read(both, both, "plus"),
    read(both, both, "promax", 1),
    read(both, both, "promax", 0, at + minute),
    read(both, both, "promax", 0, at, "d".repeat(64)),
    read([{ ...weekly, usedPercent: 50 }, short]),
    read([{ ...weekly, receivedAt: at + 1 }, short]),
    read(both, [{ ...weekly, observedAt: at - 1 }, short]),
    read([{ ...weekly, planType: "plus" }, short]),
    read([{ ...weekly, resetAt: original }, short]),
  ])
    expect(answer?.currentPeriod).toBeUndefined();
});

test("stored evidence rejects forged clocks, mixed windows and an invented confirmation", () => {
  const baseline = tick(null, 0, original);
  const pending = tick(baseline, 1, renewal, { short: 90 });
  const saved = tick(pending, 2, renewal, { short: 100 });
  const evidence = saved.currentPeriod;
  if (!evidence) throw new Error("Missing settled period");
  const weekly = saved.windows.find((w) => w.durationMinutes === WEEK_MINUTES);
  if (!weekly) throw new Error("Missing matched weekly observation");
  for (const patch of [
    { currentPeriod: { ...evidence, confirmedAt: now + 4 * minute } },
    {
      currentPeriod: {
        ...evidence,
        previous: { ...evidence.previous, observedAt: now + 2 * minute },
      },
    },
    { periodCandidate: { ...saved.periodCandidate, usedPercent: 99 } },
    { windows: [weekly] },
    { windows: saved.windows.map((row) => (row === weekly ? row : { ...row, usedPercent: 4 })) },
  ])
    expect(() => parseResetJournal({ ...saved, ...patch })).toThrow("Invalid reset decision");
  expect(parseResetJournal(baseline)).toEqual(baseline);
});

test("a natural renewal or a strictly timed refill remains separate", () => {
  const natural = tick(null, 0, now + minute);
  expect(tick(tick(natural, 1), 2).currentPeriod).toBeUndefined();
  const ordinary = tick(null, 0, original);
  const moved = now + minute + week;
  const observed = tick(tick(ordinary, 1, moved), 2, moved);
  expect(observed.decision.end?.by).toBe(now + minute);
  expect(observed.currentPeriod).toBeUndefined();
});

test("restored corroboration must agree with the retained pair on both clocks", () => {
  const base = tick(null, 0, original);
  const firstPair = tick(base, 1, renewal, { used: 2 });
  const saved = tick(firstPair, 2, renewal, { used: 3 });
  const current = saved.currentPeriod;
  if (!current) throw new Error("Missing current week");
  const previous = current.previous;
  for (const patch of [
    { usedPercent: 1 },
    { passiveAt: previous.passiveAt + 1 },
    { observedAt: previous.observedAt - 1 },
  ]) {
    const altered = { ...current, previous: { ...previous, ...patch } };
    expect(() => parseResetJournal({ ...saved, currentPeriod: altered })).toThrow(
      "Invalid reset decision"
    );
  }
  expect(parseResetJournal(saved).currentPeriod).toEqual(current);
});

test("a genuinely later week can replace a confirmation, but cannot roll back", () => {
  const base = tick(null, 0, original);
  const first = tick(tick(base, 1), 2);
  const later = renewal + 4 * minute;
  const one = tick(first, 6, later);
  expect(one.currentPeriod).toBeUndefined();
  const two = tick(one, 7, later);
  expect(two.currentPeriod).toMatchObject({ resetAt: later, confirmedAt: now + 7 * minute });
  const rollback = tick(tick(two, 8), 9);
  expect(rollback.currentPeriod).toBeUndefined();
  const again = tick(tick(rollback, 10, later), 11, later);
  expect(again.currentPeriod?.confirmedAt).toBe(now + 7 * minute);
});

test("the old weekly expiry does not conceal a previously established replacement", () => {
  const close = now + 5 * minute;
  const first = tick(tick(tick(null, 0, close), 1), 2);
  expect(first.currentPeriod).toBeDefined();
  let latest = first;
  for (const i of [3, 4, 5, 6]) {
    latest = tick(latest, i);
    expect(latest.currentPeriod).toMatchObject({ resetAt: renewal, confirmedAt: now + 2 * minute });
  }
  const natural = tick(tick(tick(null, 0, close), 5), 6);
  expect(natural.currentPeriod).toBeUndefined();
});

test("the reason for an uncertain transition survives the deadline without inventing overlap", () => {
  const old = tick(null, 0, original);
  const backwards = tick(old, 1, original - 3 * minute);
  const next = tick(tick(backwards, 13), 14);
  expect(next.decision.outlook.status).toBe("expired");
  expect(next.currentPeriod).toMatchObject({
    timing: "uncertain",
    timingReason: "Weekly expiry moved backwards.",
  });
});
