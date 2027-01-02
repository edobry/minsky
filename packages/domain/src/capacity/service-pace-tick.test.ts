import { promotionChangeSchema, type PromotionEvent } from "./promotions";
import { grokPlan } from "./grok";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseCodexPage } from "./codex-observation";
import { pacePlanSchema } from "./pace-plan";
import { readServicePace } from "./service-pace-reader";
import { checkStoredPace, type PaceTick } from "./service-pace-tick";
import { paceJournal, readPaceCheckpoint } from "./service-pace-journal";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";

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
  // Only the shared week was sampled. The Fable limit is still unverified.
  expect(initial.uncovered).toEqual(["claude", "antigravity", "grok"]);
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

test("Claude coverage requires both weekly scopes while retaining each known balance", () => {
  const fable = { ...weekly, scope: FABLE_SCOPE, usedPercent: 0 };
  const short = { ...fable, durationMinutes: 300, resetAt: start + 300 * minute };
  for (const { readings, missing } of [
    { readings: [weekly], missing: true },
    { readings: [fable], missing: true },
    { readings: [weekly, short], missing: true },
    { readings: [weekly, fable], missing: false },
  ]) {
    using db = new Database(":memory:");
    const recorded = checkStoredPace(db, {
      ...tick(start),
      claude: { owner: claude, readings, plans: [] },
    });
    if (recorded.state !== "recorded") throw new Error("missing comparison");
    const report = readServicePace(
      db,
      () => ({ program: "claude", subject: claude }),
      () => start
    );
    expect(recorded.uncovered.includes("claude")).toBe(missing);
    expect(report?.windows).toHaveLength(readings.length);
    expect(report?.coverage.uncovered).toEqual(recorded.uncovered);
    if (readings.includes(weekly))
      expect(report?.windows.find((row) => row.scope === SHARED_SCOPE)?.balancePoints).toBe(90);
    if (readings.includes(fable))
      expect(report?.windows.find((row) => row.scope === FABLE_SCOPE)?.balancePoints).toBe(100);
  }
});

test("coverage withholds a subscription without entitlement, an unread plan and an incomplete sibling set", () => {
  using db = new Database(":memory:");
  const plan = grokPlan(
    JSON.stringify({
      status: "ok",
      period: "weekly",
      plan: "Pro",
      usedPercent: 0,
      resetsAt: new Date(end).toISOString(),
      partialFailure: null,
      payAsYouGo: { mode: "disabled" },
    }),
    start
  );
  const info = {
    ...tick(start),
    claude: { owner: claude, readings: [weekly], plans: null },
    grok: {
      plan,
      owner: claude,
      subject: claude,
      observedAt: start,
      receivedAt: start,
      expectedBy: start + minute,
      expiresAt: start + minute,
      entitlement: null,
    },
  };
  const got = checkStoredPace(db, info);
  expect(got.uncovered).toEqual(["claude", "antigravity", "grok"]);
  const short = { ...weekly, durationMinutes: 300, resetAt: start + 5 * 60 * minute };
  const after = checkStoredPace(db, {
    ...tick(start),
    claude: { owner: "a".repeat(16), readings: [short], plans: [] },
  });
  expect(after.uncovered).toContain("claude");
});

test("a passive obligation reaches the existing reader once without an issuer or a send", () => {
  using db = new Database(":memory:");
  const journal = () =>
    paceJournal(db, {
      now: () => start + minute,
      currentIssuer: () => null,
      requestId() {
        throw new Error("no action");
      },
    });
  checkStoredPace(db, tick(start));
  const before = journal().notices();
  const missed = {
    ...tick(start + minute),
    duties: [
      {
        kind: "evaluator" as const,
        key: "private",
        after: start,
        dueAt: start + minute,
        proof: null,
      },
    ],
  };
  checkStoredPace(db, missed);
  const notices = journal().notices();
  expect(notices.slice(before.length)).toEqual([
    {
      sourceRef: expect.stringMatching(/^conductor:[a-f0-9-]{36}$/),
      reason: "evaluator-missed",
      kind: "comparison",
    },
  ]);
  checkStoredPace(db, missed);
  expect(journal().notices()).toEqual(notices);
  expect(readPaceCheckpoint(db)?.effective).toEqual([]);
  const report = readServicePace(
    db,
    () => ({ program: "codex", subject: codex }),
    () => start + minute
  );
  expect(report?.coverage?.manual).toEqual(
    expect.arrayContaining(["evaluator", "delivery", "announcement"])
  );
  // The passive report still owes a Fable check for this shared-only sample.
  expect(report?.coverage?.uncovered).toEqual(["claude", "antigravity", "grok"]);
  expect(JSON.stringify(report)).not.toContain("private");
  expect(JSON.stringify(notices)).not.toContain("private");
});

test("a reserve established for an earlier week never moves across a change in the shared meter", () => {
  using db = new Database(":memory:");
  const plan = pacePlanSchema.parse({
    name: "owner limit",
    why: "protected",
    setBy: "operator",
    strategy: "other",
    chosenAt: start,
    reservePoints: 5,
  });
  const plans = [{ plan, seq: 4, recordedAt: start }];
  const record = (now: number, reading: typeof weekly) =>
    checkStoredPace(db, { ...tick(now), claude: { owner: claude, plans, readings: [reading] } });
  const original = record(start, weekly);
  if (!original.view) throw new Error("missing period");
  const continued = record(start + minute, {
    ...weekly,
    observedAt: start + minute,
    receivedAt: start + minute,
  });
  if (!continued.view) throw new Error("missing checkpoint");
  expect(
    continued.view.guides.find((g) => g.window.program === "claude")?.window.plan?.limitPercent
  ).toBe(95);
  const other = {
    ...weekly,
    limitId: "other",
    observedAt: start + 2 * minute,
    receivedAt: start + 2 * minute,
  };
  const changed = record(start + 2 * minute, other);
  if (!changed.view) throw new Error("missing new meter");
  const row = changed.view.guides.find((g) => g.window.allowance.limitId === "other")?.window;
  expect(row?.plan).toBeUndefined();
  expect(row?.holds).toContain("plan-period-unverified");
});

const hour = 60 * minute;
const chosenAt = start - hour;
function confirmedBoost(terms = {}): PromotionEvent[] {
  return [
    {
      action: "record",
      record: {
        id: "winter",
        provider: "anthropic",
        plan: "ultra",
        source: "public-announcement",
        observedAt: chosenAt,
        timezone: "UTC",
        start: { exact: chosenAt, notBefore: null, notAfter: null },
        endsAt: start + 4 * hour,
        terms: {
          kind: "usage-boost",
          maxFactor: 2,
          provenFactor: 2,
          pools: ["all"],
          models: ["all"],
          surfaces: ["cli", "desktop-app", "mobile-app", "web-app", "ide"],
          peakExceptions: "none",
          meterBasis: "includes-boost",
          ...terms,
        },
      },
    },
    { action: "confirm", id: "winter", confirmedAt: chosenAt, availability: "shown" },
  ].map((change, i) => ({
    seq: i + 1,
    appliedAt: chosenAt,
    change: promotionChangeSchema.parse(change),
  }));
}
const boundPlan = pacePlanSchema.parse({
  name: "protected",
  why: "preserve five",
  setBy: "operator",
  strategy: "other",
  chosenAt,
  reservePoints: 5,
  stopLinePercent: 95,
  validUntil: end,
});
function pricedTick(promotionEvents: readonly PromotionEvent[] | null): PaceTick {
  const readings = [84, 84.5, 85].map((usedPercent, i) => {
    const observedAt = chosenAt + (i * hour) / 2;
    return { ...weekly, observedAt, receivedAt: observedAt, usedPercent };
  });
  return {
    ...tick(start),
    claude: {
      owner: claude,
      plans: [{ plan: boundPlan, seq: 4, recordedAt: chosenAt }],
      readings,
      promotionEvents,
    },
  };
}

test("a changed meter rate reassesses the same stop line without changing a direction or admitting work", () => {
  using db = new Database(":memory:");
  checkStoredPace(db, pricedTick([]));
  const check = (events: readonly PromotionEvent[] | null) =>
    checkStoredPace(db, pricedTick(events)).view;
  const events = confirmedBoost();
  const exact = check(events);
  expect(exact?.rateReview).toMatchObject({
    levels: ["shared-week"],
    newWorkStops: { state: "at", earliest: start + 7 * hour, latest: start + 7 * hour },
  });
  expect(exact?.guides.find((g) => g.window.program === "claude")?.window).toMatchObject({
    usedPercent: 85,
    plan: { limitPercent: 95 },
  });
  expect(check([...events].reverse())?.rateReview).toBeNull();
  const maximum = check(confirmedBoost({ provenFactor: null }));
  expect(maximum?.rateReview?.newWorkStops).toMatchObject({
    state: "at",
    earliest: start + 7 * hour,
    latest: start + 10 * hour,
  });
  expect(check(null)?.rateReview).toBeNull();
  expect(check([])?.rateReview?.newWorkStops).toMatchObject({
    state: "at",
    earliest: start + 10 * hour,
  });
  expect(check(confirmedBoost({ surfaces: ["api"] }))?.rateReview).toBeNull();
  expect(readPaceCheckpoint(db)?.effective).toEqual([]);
});

test("an unreadable promotion history keeps the comparison key and files no review", () => {
  using db = new Database(":memory:");
  const events = confirmedBoost();
  const tick = (promotionEvents: readonly PromotionEvent[] | null) => pricedTick(promotionEvents);
  checkStoredPace(db, tick([]));
  checkStoredPace(db, tick(events));
  expect(checkStoredPace(db, tick(null)).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, tick(events)).view?.rateReview).toBeNull();
  const journal = paceJournal(db, {
    now: () => start,
    currentIssuer: () => null,
    requestId() {
      throw new Error("no issue");
    },
  });
  expect(journal.notices().filter((n) => n.reason === "plan-review")).toHaveLength(1);
});

test("an unreadable first history leaves the next successful read as the baseline", () => {
  using db = new Database(":memory:");
  expect(checkStoredPace(db, pricedTick(null)).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, pricedTick(confirmedBoost())).view?.rateReview).toBeNull();
});

test("recovery after an unreadable history still reviews a real term change", () => {
  using db = new Database(":memory:");
  const events = confirmedBoost();
  checkStoredPace(db, pricedTick([]));
  checkStoredPace(db, pricedTick(events));
  expect(checkStoredPace(db, pricedTick(null)).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, pricedTick([])).view?.rateReview?.levels).toEqual(["shared-week"]);
  const journal = paceJournal(db, {
    now: () => start,
    currentIssuer: () => null,
    requestId() {
      throw new Error("no issue");
    },
  });
  expect(journal.notices().filter((n) => n.reason === "plan-review")).toHaveLength(2);
});

test("renewal jitter within one minute still reviews a withdrawn offer", () => {
  using db = new Database(":memory:");
  const events = confirmedBoost();
  checkStoredPace(db, pricedTick([]));
  checkStoredPace(db, pricedTick(events));
  const withdrawn = events.concat({
    seq: events.length + 1,
    appliedAt: chosenAt,
    change: promotionChangeSchema.parse({ action: "withdraw", id: "winter" }),
  });
  const later = start + hour;
  const base = pricedTick(withdrawn);
  if (!base.claude || !Array.isArray(base.claude.readings)) throw new Error("missing meter");
  const last = base.claude.readings[base.claude.readings.length - 1];
  if (!last) throw new Error("missing reading");
  const jittered = {
    ...base,
    now: later,
    claude: {
      ...base.claude,
      readings: [
        ...base.claude.readings,
        { ...last, observedAt: later, receivedAt: later, resetAt: last.resetAt + 400 },
      ],
    },
  };
  expect(checkStoredPace(db, jittered).view?.rateReview?.levels).toEqual(["shared-week"]);
});

test.each([
  { field: "models", from: ["opus"], to: ["sonnet"] },
  { field: "surfaces", from: ["cli"], to: ["ide"] },
])("changing $field alone prompts one review across repeat and restart", ({ field, from, to }) => {
  using db = new Database(":memory:");
  const initial = pricedTick(confirmedBoost({ [field]: from }));
  const changed = pricedTick(confirmedBoost({ [field]: to }));
  expect(checkStoredPace(db, initial).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, changed).view?.rateReview?.levels).toEqual(["shared-week"]);
  expect(checkStoredPace(db, changed).view?.rateReview).toBeNull();
  using restarted = Database.deserialize(db.serialize());
  expect(checkStoredPace(restarted, changed).view?.rateReview).toBeNull();
});

test("changing only the eligible pool prompts one shared review through restart", () => {
  using db = new Database(":memory:");
  const tick = (...pools: string[]) => pricedTick(confirmedBoost({ models: null, pools }));
  const initial = tick("model:opus");
  const changed = tick("model:sonnet");
  expect(checkStoredPace(db, initial).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, changed).view?.rateReview?.levels).toEqual(["shared-week"]);
  expect(checkStoredPace(db, changed).view?.rateReview).toBeNull();
  using restarted = Database.deserialize(db.serialize());
  expect(checkStoredPace(restarted, changed).view?.rateReview).toBeNull();
  const both = tick("model:opus", "model:sonnet");
  expect(checkStoredPace(restarted, both).view?.rateReview?.levels).toEqual(["shared-week"]);
  const reordered = tick("model:sonnet", "model:opus");
  expect(checkStoredPace(restarted, reordered).view?.rateReview).toBeNull();
});

test("reordering coverage or adding an API surface does not affect subscription terms", () => {
  using db = new Database(":memory:");
  const initial = confirmedBoost({ models: ["opus", "sonnet"], surfaces: ["cli", "ide"] });
  const same = confirmedBoost({ models: ["sonnet", "opus"], surfaces: ["ide", "api", "cli"] });
  expect(checkStoredPace(db, pricedTick(initial)).view?.rateReview).toBeNull();
  expect(checkStoredPace(db, pricedTick(same)).view?.rateReview).toBeNull();
});

test("adding API use to full subscription coverage keeps the same proven seven-hour stop", () => {
  using db = new Database(":memory:");
  checkStoredPace(db, pricedTick([]));
  const both = confirmedBoost({
    surfaces: ["api", "ide", "cli", "web-app", "mobile-app", "desktop-app"],
  });
  const measured = checkStoredPace(db, pricedTick(both)).view?.rateReview;
  expect(measured?.newWorkStops).toMatchObject({
    state: "at",
    earliest: start + 7 * hour,
    latest: start + 7 * hour,
  });
  using restarted = Database.deserialize(db.serialize());
  expect(checkStoredPace(restarted, pricedTick(confirmedBoost())).view?.rateReview).toBeNull();
  expect(checkStoredPace(restarted, pricedTick(both)).view?.rateReview).toBeNull();
});

test("a lost read across an expiry retains only the previous private comparison for that same week", () => {
  using db = new Database(":memory:");
  const rates = confirmedBoost();
  const input = pricedTick(rates);
  checkStoredPace(db, input);
  const expires = start + 4 * hour;
  const unavailable = checkStoredPace(db, { ...input, now: expires, claude: null });
  expect(unavailable.uncovered).toContain("claude");
  expect(unavailable.view?.rateReview).toBeNull();
  const now = expires + minute;
  if (!input.claude) throw new Error("missing fixture");
  const restored = {
    ...input,
    now,
    claude: {
      ...input.claude,
      readings: [{ ...weekly, observedAt: now, receivedAt: now, usedPercent: 90 }],
    },
  };
  const resumed = checkStoredPace(db, restored);
  expect(resumed.view?.rateReview?.levels).toEqual(["shared-week"]);
  expect(checkStoredPace(db, restored).view?.rateReview).toBeNull();
  expect(readPaceCheckpoint(db)?.effective).toEqual([]);
});

test("one withdrawal covers both applicable levels, keeps the pause and does not invent a short window", () => {
  using db = new Database(":memory:");
  const events = confirmedBoost();
  const base = pricedTick(events);
  if (!base.claude || !base.claude.readings || base.claude.readings === "not-due")
    throw new Error("missing meter fixture");
  const readings = base.claude.readings.flatMap((row) => [row, { ...row, scope: FABLE_SCOPE }]);
  const source = { ...base.claude, readings, holds: ["operator"] };
  checkStoredPace(db, { ...base, claude: source });
  const withdrawn = events.concat({
    seq: 3,
    appliedAt: start,
    change: promotionChangeSchema.parse({ action: "withdraw", id: "winter" }),
  });
  const check = (promotionEvents: PromotionEvent[]) =>
    checkStoredPace(db, { ...base, claude: { ...source, promotionEvents } });
  const next = check(withdrawn);
  expect(next.view?.rateReview?.levels).toEqual(["shared-week", "fable-week"]);
  expect(
    next.view?.guides.filter((g) => g.window.program === "claude").map((g) => g.window.holds)
  ).toEqual([["operator"], ["operator"]]);
  expect(check([...withdrawn].reverse()).view?.rateReview).toBeNull();
  const journal = paceJournal(db, {
    now: () => start,
    currentIssuer: () => null,
    requestId() {
      throw new Error("no issue");
    },
  });
  expect(journal.notices().filter((n) => n.reason === "plan-review")).toHaveLength(1);
  expect(readPaceCheckpoint(db)?.effective).toEqual([]);
});

test("a different owner or a renewal cannot inherit a pending price comparison", () => {
  for (const replacement of ["owner", "period"]) {
    using db = new Database(":memory:");
    checkStoredPace(db, pricedTick(confirmedBoost()));
    const after = pricedTick([]);
    if (!after.claude) throw new Error("missing meter");
    const input = {
      ...after,
      claude: {
        ...after.claude,
        owner: replacement === "owner" ? "a".repeat(16) : claude,
        readings: [{ ...weekly, resetAt: replacement === "period" ? end + 24 * hour : end }],
      },
    };
    expect(checkStoredPace(db, input).view?.rateReview).toBeNull();
  }
});
