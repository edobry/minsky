import { Database } from "bun:sqlite";
import { paceJournal } from "./service-pace-journal";
import { expect, test } from "bun:test";
import type { PaceCheck } from "./service-pace";
import type { PaceDirection } from "./service-pace-guide";
import { comparePace, type PaceEvent, type PaceInput } from "./service-pace-cycle";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";

const now = Date.UTC(2026, 11, 29, 7);
const resetAt = now + 8 * HOUR_MS;
const binding = {
  program: "grok" as const,
  subject: "proof-a",
  allowance: {
    limitId: "grok",
    scope: "all",
    durationMinutes: WEEK_MINUTES,
  },
};
const direction: PaceDirection = {
  ...binding,
  mode: "pace",
  priority: ["service"],
  revision: 7,
  recordedAt: now - 1,
  validUntil: resetAt,
  guideMs: 4 * HOUR_MS,
  reservePoints: 0,
  tolerancePoints: 2,
  stopLinePercent: 100,
  estimate: null,
};
function input(at: number, used: number): PaceInput {
  const check: PaceCheck = {
    ...binding,
    expectedBy: at + 60_000,
    holds: [],
    reading: {
      subject: binding.subject,
      observedAt: at,
      receivedAt: at,
      expiresAt: at + 60_000,
      usedPercent: used,
      resetAt,
    },
  };
  return { now: at, checks: [check], directions: [direction], duties: [], notice: null };
}

test("repeated small shifts accumulate against the last material guide, not the preceding tick", () => {
  const first = comparePace(input(now, 25));
  expect(first.changes).toEqual([{ windowIndex: 0, reason: "direction" }]);
  expect(first.manual).toContain("evaluator");
  expect(first.manual).toContain("delivery");
  const same = comparePace(input(now, 25), JSON.parse(JSON.stringify(first.snapshot)));
  expect(same.snapshot).toEqual(first.snapshot);
  expect(same.changes).toEqual([]);
  let previous = first.snapshot;
  const changes: PaceEvent[] = [];
  for (let i = 1; i <= 6; i++) {
    const step = comparePace(input(now + i * 1000, 25 + i), previous);
    changes.push(...step.changes);
    previous = step.snapshot;
    expect(step.guides[0]?.remaining).toBe(75 - i);
  }
  expect(changes).toEqual([{ windowIndex: 0, reason: "outside-guide" }]);
  expect(comparePace(input(now + 6000, 31), previous).changes).toEqual([]);
});

test("no implied resumption from a late policy, an unrelated account, or a duplicate revision", () => {
  const baselines = input(now, 50);
  const pause = { ...direction, revision: 8, mode: "pause" as const };
  const paused = comparePace({ ...baselines, directions: [pause] });
  expect(paused.guides[0]?.mode).toBe("paused");
  for (const d of [
    [direction],
    [{ ...direction, revision: 8 }],
    [pause, direction],
    [],
    [{ ...direction, subject: "someone-else" }],
  ]) {
    const next = comparePace({ ...input(now + 500, 25), directions: d }, paused.snapshot);
    expect(next.guides[0]?.mode).not.toBe("paced");
    expect(next.changes.some((change) => change.reason === "resumed")).toBe(false);
  }
  const active = { ...direction, revision: 9, recordedAt: now + 1 };
  const resumed = comparePace({ ...input(now + 1000, 50), directions: [active] }, paused.snapshot);
  expect(resumed.guides[0]?.mode).toBe("paced");
  expect(resumed.changes).toEqual([{ windowIndex: 0, reason: "resumed" }]);
  const again = comparePace({ ...input(now + 1000, 50), directions: [active] }, resumed.snapshot);
  expect(again.changes).toEqual([]);
  const held = comparePace(
    {
      ...input(now + 1000, 50),
      checks: baselines.checks.map((c) => ({ ...c, holds: ["reserved"] })),
      directions: [active],
    },
    paused.snapshot
  );
  expect(held.guides[0]?.mode).toBe("held");
  expect(held.changes.some((change) => change.reason === "resumed")).toBe(false);
});

test("the private view keeps unresolved delivery and a missed evaluator apart from quota", () => {
  const sample = input(now, 37);
  const duties = [
    { kind: "delivery" as const, key: "private-1", after: now - 100, dueAt: now, proof: null },
    { kind: "evaluator" as const, key: "private-2", after: now - 100, dueAt: now, proof: null },
  ];
  const result = comparePace({ ...sample, duties, directions: [] });
  expect(result.changes.map((c) => c.reason)).toEqual(["delivery-missed", "evaluator-missed"]);
  // Missing a numeric target alone no longer requests a decision. Unmet duties still do.
  expect(result.manual).toEqual(expect.arrayContaining(["delivery", "evaluator"]));
  expect(result.manual).not.toContain("direction");
  expect(JSON.stringify(result.changes)).not.toContain("private-");
  const more = comparePace({ ...sample, directions: [] }, result.snapshot);
  expect(more.changes).toEqual([]);
  expect(more.manual).toEqual(expect.arrayContaining(["delivery", "evaluator"]));
  expect(more.guides[0]?.remaining).toBe(63);
});

test("account changes and duplicate policy versions cannot revive an older pause or issue a positive direction", () => {
  const check = input(now, 75);
  const priors = comparePace({ ...check, directions: [{ ...direction, mode: "pause" }] });
  const [current] = check.checks;
  if (!current?.reading) throw new Error("missing checked sample");
  const stranger: PaceCheck = {
    ...current,
    subject: "new",
    reading: { ...current.reading, subject: "new" },
  };
  const changed = comparePace({ ...check, checks: [stranger] }, priors.snapshot);
  expect(changed.guides[0]?.policy).toBeNull();
  expect(changed.guides[0]?.mode).toBe("observe");
  expect(changed.manual).toContain("direction");
  const conflict = comparePace({
    ...check,
    directions: [direction, { ...direction, mode: "pause" }],
  });
  expect(conflict.guides[0]?.mode).not.toBe("paced");
  expect(conflict.manual).toContain("direction");
});

test("one missing required window keeps its own basis across disappearance without inventing a short allowance", () => {
  const a = input(now, 75);
  const initial = comparePace(a);
  const lost = comparePace({ ...a, now: now + 60_000, checks: [] }, initial.snapshot);
  expect(lost.changes.map((c) => c.reason)).toEqual(["coverage-lost"]);
  expect(lost.guides[0]?.remaining).toBeNull();
  expect(lost.guides).toHaveLength(1);
  expect(lost.manual).toContain("collection");
  const missing = comparePace({ ...a, now: now + 90_000, checks: [] }, lost.snapshot);
  expect(missing.changes).toHaveLength(0);
  const restored = comparePace(input(now + 90_001, 64), missing.snapshot);
  expect(restored.changes.map((c) => c.reason)).toEqual(["recovered"]);
});

test("expiry or a missing tick cannot revive a superseded direction after restart", () => {
  const pause = { ...direction, mode: "pause" as const, revision: 8, validUntil: now + 100 };
  const original = comparePace({ ...input(now, 50), directions: [pause] });
  const gap = comparePace({ ...input(now + 200, 50), directions: [] }, original.snapshot);
  expect(gap.guides[0]?.mode).not.toBe("paced");
  const cold = JSON.parse(JSON.stringify(gap.snapshot));
  for (const old of [
    direction,
    { ...direction, revision: 8 },
    { ...direction, revision: 9, recordedAt: now - 2 },
  ]) {
    const replay = comparePace({ ...input(now + 300, 50), directions: [old] }, cold);
    expect(replay.guides[0]?.mode).not.toBe("paced");
    expect(replay.manual).toContain("direction");
  }
  const current = { ...direction, revision: 9, recordedAt: now + 400 };
  const active = comparePace({ ...input(now + 400, 50), directions: [current] }, cold);
  expect(active.guides[0]?.mode).toBe("paced");
  expect(active.changes).toEqual([{ windowIndex: 0, reason: "resumed" }]);
  const repeated = comparePace({ ...input(now + 401, 50), directions: [current] }, active.snapshot);
  expect(repeated.changes).toEqual([]);
});

const start = now;
const step = 60_000;
const sources = [
  ["claude", "all", WEEK_MINUTES, 1],
  ["antigravity", "gemini", 300, 2],
  ["antigravity", "3p", WEEK_MINUTES, 3],
  ["grok", "all", WEEK_MINUTES, 4],
  ["codex", "none", WEEK_MINUTES, 5],
] as const;

function mixed(n: number): PaceInput {
  const now = start + n * step;
  const checks = sources.map(([program, scope, durationMinutes, end]): PaceCheck => {
    const subject = `${program}-opaque`;
    const at = start + end * step;
    const resetAt = now < at ? at : at + durationMinutes * step;
    return {
      program,
      subject,
      allowance: { limitId: program, scope, durationMinutes },
      holds: program === "claude" ? ["reserved"] : [],
      reading: {
        subject,
        observedAt: now,
        receivedAt: now,
        expiresAt: now + 2 * step,
        usedPercent: now < at ? 100 : 0,
        resetAt,
      },
      expectedBy: now + 2 * step,
    };
  });
  return { now, checks, directions: [], notice: null, duties: [] };
}

test("a five-hour Codex window needs no separate weekly announcement check", () => {
  const check = (durationMinutes: number, resetAt: number): PaceCheck => ({
    program: "codex",
    subject: binding.subject,
    allowance: { limitId: "codex", scope: "none", durationMinutes },
    holds: [],
    expectedBy: now + step,
    reading: {
      subject: binding.subject,
      observedAt: now,
      receivedAt: now,
      expiresAt: now + step,
      usedPercent: 20,
      resetAt,
    },
  });
  const short = check(300, now + 2 * HOUR_MS);
  const week = check(WEEK_MINUTES, resetAt);
  const notice = { kind: "none" as const, observedAt: now, expiresAt: now + step };
  const both = { ...input(now, 25), checks: [short, week], notice };
  const live = comparePace(both);
  expect(live.guides[0]).toMatchObject({ notice: null, pointsPerHour: 40 });
  expect(live.guides[1]).toMatchObject({ notice, pointsPerHour: 10 });
  expect(live.manual).not.toContain("announcement");
  const again = comparePace({ ...both, checks: [week, short] }, live.snapshot);
  expect(again.changes).toEqual([]);
  expect(again.manual).not.toContain("announcement");
  for (const absent of [null, { ...notice, observedAt: now - step, expiresAt: now }]) {
    const gap = comparePace({ ...both, notice: absent }, live.snapshot);
    expect(gap.manual).toContain("announcement");
    expect(gap.changes).toEqual([{ windowIndex: 1, reason: "announcement" }]);
    expect(comparePace({ ...both, notice: absent }, gap.snapshot).changes).toEqual([]);
  }
});

test("each distinct boundary is work once, and idle ticks never require a model or a sender", () => {
  let allocations = 0;
  let now = start;
  const host = {
    now: () => now,
    requestId: () => {
      allocations++;
      throw new Error("Unexpected admission");
    },
    currentIssuer: () => null,
  };
  let db = new Database(":memory:");
  try {
    let store = paceJournal(db, host);
    const renewed: string[] = [];
    for (let i = 0; i < 60; i++) {
      const input = mixed(i);
      now = input.now;
      const revision = store.read()?.revision ?? 0;
      const result = store.record(input, { revision });
      if (result.state !== "recorded") throw new Error("missing comparison");
      for (const event of result.view.changes) {
        if (!("windowIndex" in event) || event.reason !== "renewed")
          throw new Error("unexpected change");
        const current = result.view.guides[event.windowIndex];
        if (!current) throw new Error("missing guide");
        renewed.push(`${current.window.program}/${current.window.allowance.scope}`);
      }
      if (i === 2) {
        const bytes = db.serialize();
        db.close(false);
        db = Database.deserialize(bytes);
        store = paceJournal(db, host);
      }
      expect(store.record(input, { revision: revision + 1 }).state).toBe("unchanged");
      expect(store.current()).toBeNull();
    }
    expect(renewed).toEqual([
      "claude/all",
      "antigravity/gemini",
      "antigravity/3p",
      "grok/all",
      "codex/none",
    ]);
    expect(allocations).toBe(0);
    expect(store.notices()).toHaveLength(0);
  } finally {
    db.close(false);
  }
});

test("fresh allowances need no separate pace target to be available for compatible work", () => {
  const current = input(now, 0);
  const [base] = current.checks;
  if (!base) throw new Error("Missing allowance");
  const checks: PaceCheck[] = (["claude", "codex", "antigravity", "grok"] as const).map(
    (program) => ({
      ...base,
      program,
      allowance: {
        limitId: program,
        durationMinutes: WEEK_MINUTES,
        scope: program === "codex" ? "none" : program === "antigravity" ? "gemini" : "all",
      },
    })
  );
  const unpaced = { ...current, checks, directions: [] };
  const result = comparePace(unpaced);
  expect(result.manual).not.toContain("direction");
  expect(result.openedReviews).toEqual([]);
  expect(result.guides.map((g) => g.mode)).toEqual(Array(4).fill("available"));
  for (const guide of result.guides) {
    // The calculated rate to renewal stays visible. It is not an operator target.
    expect(guide).toMatchObject({ policy: null, band: null, remaining: 100 });
    expect(guide.pointsPerHour).toBe(guide.ordinaryPerHour);
  }
  const replay = comparePace(unpaced, JSON.parse(JSON.stringify(result.snapshot)));
  expect(replay.changes).toEqual([]);
  expect(replay.manual).not.toContain("direction");
  expect(replay.guides).toEqual(result.guides);
});

test("automatic use preserves actual stops, reserves and missing evidence", () => {
  const plan = {
    revision: 1,
    recordedAt: now - 1,
    validUntil: resetAt,
    limitPercent: 95,
    priority: [],
  };
  const decision = (used: number, holds: string[] = []) => {
    const current = input(now, used);
    const checks = current.checks.map((check) => ({ ...check, holds, plan }));
    return comparePace({ ...current, checks, directions: [] }).guides[0];
  };
  expect(decision(0)).toMatchObject({ mode: "available", remaining: 95 });
  expect(decision(95)).toMatchObject({ mode: "exhausted", remaining: 0 });
  expect(decision(3, ["hold"])).toMatchObject({ mode: "held", pointsPerHour: 0 });
  const recent = input(now, 20);
  const checks = recent.checks.map((check) => ({ ...check, reading: null }));
  expect(comparePace({ ...recent, checks, directions: [] }).guides[0]).toMatchObject({
    mode: "unverified",
    remaining: null,
  });
  const issued = comparePace(recent);
  const lost = comparePace({ ...recent, directions: [] }, issued.snapshot);
  expect(lost.guides[0]?.mode).not.toBe("available");
  expect(lost.manual).toContain("direction");
});

test("an expired pause never restores a positive pace on an unchanged week", () => {
  const pause = { ...direction, mode: "pause" as const, revision: 8, validUntil: now + 100 };
  const stopped = comparePace({ ...input(now, 50), directions: [pause] });
  const lost = comparePace({ ...input(now + 101, 50), directions: [] }, stopped.snapshot);
  const reopened = comparePace(
    { ...input(now + 102, 50), directions: [] },
    JSON.parse(JSON.stringify(lost.snapshot))
  );
  for (const result of [lost, reopened]) {
    expect(result.guides[0]).toMatchObject({ mode: "paused", pointsPerHour: 0 });
    expect(result.manual).toContain("direction");
    expect(result.changes.some((c) => c.reason === "resumed")).toBe(false);
  }
  const fresh = { ...direction, revision: 9, recordedAt: now + 103 };
  const next = comparePace({ ...input(now + 103, 50), directions: [fresh] }, reopened.snapshot);
  expect(next.guides[0]?.mode).toBe("paced");
  expect(next.changes.filter((c) => c.reason === "resumed")).toHaveLength(1);
});
