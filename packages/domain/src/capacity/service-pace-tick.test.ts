import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseCodexPage } from "./codex-observation";
import { pacePlanSchema } from "./pace-plan";
import { readServicePace } from "./service-pace-reader";
import { checkStoredPace, type PaceTick } from "./service-pace-tick";
import { readPaceCheckpoint } from "./service-pace-journal";
import { WEEK_MINUTES, SHARED_SCOPE } from "./reset-use";

const start = Date.UTC(2026, 11, 29, 7);
const minute = 60_000;
const end = start + 6 * 24 * 60 * minute;
const claude = "c".repeat(16);
const codex = "d".repeat(64);
const weekly = {
  observedAt: start,
  receivedAt: start,
  limitId: "claude",
  scope: SHARED_SCOPE,
  durationMinutes: WEEK_MINUTES,
  usedPercent: 10,
  resetAt: end,
};

function page(at: number, usedPercent: number) {
  return parseCodexPage({
    index: 0,
    prior: null,
    references: [],
    records: [
      {
        kind: "observed",
        source: "codex-app-server",
        binding: codex,
        checkedAt: at,
        observedAt: at,
        plan: "promax",
        availableResetCredits: 0,
        windows: [{ durationMinutes: WEEK_MINUTES, usedPercent, resetAt: end }],
      },
    ],
  });
}

function tick(now: number): PaceTick {
  return {
    now,
    claude: { owner: claude, readings: [weekly], plans: [] },
    codex: { owner: codex, page: page(now, 20) },
    antigravity: null,
    grok: null,
    notice: null,
    duties: [],
    directions: [],
  };
}

test("a skipped database read preserves the original lease and independently updates the Codex observation", () => {
  using db = new Database(":memory:");
  const record = (input: PaceTick) => checkStoredPace(db, input);
  const initial = record(tick(start));
  if (initial.state !== "recorded") throw new Error("missing initial observation");
  expect(initial.uncovered).toEqual(["antigravity", "grok"]);
  const now = start + 3 * minute;
  const next = record({
    ...tick(now),
    claude: { owner: claude, readings: "not-due", plans: [] },
    codex: { owner: codex, page: page(now, 25) },
  });
  if (next.state !== "recorded") throw new Error("missing follow-up");
  expect(next.view.changes).toEqual([]);
  const advice = readServicePace(
    db,
    () => ({ program: "codex", subject: codex }),
    () => now
  );
  expect(advice?.windows).toHaveLength(1);
  expect(advice?.windows[0]).toMatchObject({ observedAt: now, coverage: "current" });
  const retained = readServicePace(
    db,
    () => ({ program: "claude", subject: claude }),
    () => now
  );
  expect(retained?.windows[0]).toMatchObject({ observedAt: start, coverage: "current" });
  const plan = pacePlanSchema.parse({
    name: "owner",
    why: "reserve",
    setBy: "owner",
    chosenAt: now,
    strategy: "other",
    reservePoints: 100,
  });
  const changed = record({
    ...tick(now),
    codex: { owner: codex, page: page(now, 25) },
    claude: { owner: claude, readings: "not-due", plans: [{ seq: 2, recordedAt: now, plan }] },
  });
  if (changed.state !== "recorded") throw new Error("missing plan change");
  expect(changed.view.guides.find((g) => g.window.program === "claude")?.mode).toBe("held");
  expect(changed.view.changes).toHaveLength(1);
  expect(readPaceCheckpoint(db)?.effective).toHaveLength(0);
});

test("a failed read or lost owner is never treated as a scheduled skip and cannot delay another provider", () => {
  using db = new Database(":memory:");
  checkStoredPace(db, tick(start));
  const later = start + minute;
  const failed = checkStoredPace(db, {
    ...tick(later),
    claude: { owner: claude, readings: null, plans: [] },
  });
  if (failed.state !== "recorded") throw new Error("a missing source must be visible");
  expect(failed.uncovered).toContain("claude");
  expect(failed.view.changes.filter((x) => x.reason === "coverage-lost")).toHaveLength(1);
  const repeat = checkStoredPace(db, {
    ...tick(later),
    claude: { owner: claude, readings: "not-due", plans: [] },
  });
  if (repeat.state === "unavailable" || repeat.state === "conflict")
    throw new Error("missing second result");
  expect(repeat.uncovered).toContain("claude");
  expect(repeat.view.changes).toEqual([]);
  const switched = checkStoredPace(db, {
    ...tick(later),
    claude: { owner: "b".repeat(16), readings: "not-due", plans: [] },
  });
  expect(switched.uncovered).toContain("claude");
  expect(
    readServicePace(
      db,
      () => ({ program: "claude", subject: "b".repeat(16) }),
      () => later
    )
  ).toBeNull();
  const good = readServicePace(
    db,
    () => ({ program: "codex", subject: codex }),
    () => later
  );
  expect(good?.windows[0]?.coverage).toBe("current");
});

test("private advice keeps the work deadline separate and a quiet restart makes no request", () => {
  using db = new Database(":memory:");
  const now = Date.UTC(2026, 11, 29, 19, 39);
  const midnight = Date.UTC(2026, 11, 30);
  const owner = () => ({ program: "codex" as const, subject: codex });
  const instruction = {
    ...owner(),
    allowance: { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES },
    recordedAt: now - minute,
    revision: 3,
    validUntil: midnight,
    workingHorizon: { at: midnight, resetAt: end },
    estimate: null,
    mode: "pace" as const,
    priority: ["work"],
    guideMs: 240 * minute,
    reservePoints: 0,
    stopLinePercent: 100,
    tolerancePoints: 2,
  };
  const input = (at: number, used: number): PaceTick => ({
    ...tick(at),
    codex: { owner: codex, page: page(at, used) },
    claude: null,
    directions: [instruction],
  });
  const first = checkStoredPace(db, input(now, 87));
  if (first.state !== "recorded") throw new Error("Expected private comparison");
  expect(first.view.manual).toContain("announcement");
  const view = readServicePace(db, owner, () => now);
  expect(view?.windows).toHaveLength(1);
  expect(view?.windows[0]).toMatchObject({
    basis: "work-deadline",
    announcement: "unavailable",
    until: midnight,
    resetAt: end,
    observedAt: now,
    remaining: 13,
    mode: "paced",
  });
  expect(view?.windows[0]?.pointsPerHour).toBeCloseTo(13 / 4.35, 9);
  expect(view?.windows[0]?.ordinaryPerHour).toBeCloseTo((13 * 60 * minute) / (end - now), 9);
  const repeated = checkStoredPace(db, input(now, 87));
  if (repeated.state !== "unchanged") throw new Error("Rewrote the same evidence");
  expect(repeated.view.changes).toEqual([]);
  const updatedAt = Date.UTC(2026, 11, 29, 19, 53, 51, 42);
  const claudeAt = Date.UTC(2026, 11, 29, 19, 51, 52, 503);
  const levels = [
    { ...weekly, observedAt: claudeAt, receivedAt: claudeAt, usedPercent: 2.6 },
    {
      ...weekly,
      observedAt: claudeAt,
      receivedAt: claudeAt,
      scope: "model:fable",
      usedPercent: 0.9,
    },
  ];
  const updated = checkStoredPace(db, {
    ...input(updatedAt, 89),
    claude: { owner: claude, readings: levels, plans: [] },
  });
  if (updated.state !== "recorded") throw new Error("Expected a new quota sample");
  const current = readServicePace(db, owner, () => updatedAt);
  expect(current?.windows[0]?.remaining).toBe(11);
  expect(current?.windows[0]?.pointsPerHour).toBeCloseTo(2.68129952, 7);
  const separate = readServicePace(
    db,
    () => ({ program: "claude", subject: claude }),
    () => updatedAt
  );
  expect(separate?.windows.map((w) => [w.scope, w.observedAt, w.balancePoints])).toEqual([
    ["all", claudeAt, 97.4],
    ["model:fable", claudeAt, 99.1],
  ]);
  const beforeEnd = midnight - 2 * minute;
  const nearly = checkStoredPace(db, input(beforeEnd, 98));
  if (nearly.state !== "recorded") throw new Error("Expected updated meter");
  const same = checkStoredPace(db, { ...input(beforeEnd, 98), now: beforeEnd + minute });
  if (same.state !== "unchanged") throw new Error("A shorter interval cannot change a reading");
  expect(same.view.changes).toEqual([]);
  const lastMinute = readServicePace(db, owner, () => midnight - minute);
  expect(lastMinute?.windows[0]?.pointsPerHour).toBeCloseTo(120);
  const expired = checkStoredPace(db, input(midnight, 99));
  if (expired.state !== "recorded") throw new Error("Expected deadline review");
  expect(expired.view.changes).toHaveLength(1);
  expect(expired.view.changes[0]?.reason).not.toBe("renewed");
  expect(readServicePace(db, owner, () => midnight)?.windows[0]).toMatchObject({
    basis: "renewal",
    until: end,
    balancePoints: 1,
    band: null,
  });
  expect(readPaceCheckpoint(db)?.effective).toEqual([]);
  expect(db.query("SELECT name FROM kept WHERE name LIKE 'service-pace:change:%'").all()).toEqual(
    []
  );
});
