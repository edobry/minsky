import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { paceJournal } from "./service-pace-journal";
import { readServicePace } from "./service-pace-reader";
import { WEEK_MINUTES } from "./reset-use";
import { HOUR_MS } from "./pace-measure";
import type { PaceInput } from "./service-pace-cycle";
import type { PaceCheck } from "./service-pace";

const at = Date.UTC(2026, 11, 29, 7);
const expiresAt = at + 60_000;
const subject = "owner-that-must-stay-private";
const observed = { program: "claude" as const, subject };
const allowance = { limitId: "claude", scope: "all", durationMinutes: WEEK_MINUTES };
const reading = {
  observedAt: at,
  receivedAt: at,
  subject,
  expiresAt,
  usedPercent: 0,
  resetAt: at + 100 * HOUR_MS,
};
const check: PaceCheck = { ...observed, allowance, reading, holds: [], expectedBy: expiresAt };
const host = {
  now: () => at,
  currentIssuer: () => null,
  requestId: (): never => {
    throw new Error("unexpected request");
  },
};
const input: PaceInput = {
  now: at,
  checks: [
    check,
    { ...check, subject: "other", reading: { ...reading, subject: "other", usedPercent: 60 } },
  ],
  directions: [
    {
      ...observed,
      allowance,
      revision: 5,
      recordedAt: at,
      validUntil: at + HOUR_MS,
      mode: "pace",
      priority: ["private-priority"],
      guideMs: 4 * HOUR_MS,
      tolerancePoints: 2,
      reservePoints: 0,
      stopLinePercent: 100,
      estimate: null,
    },
  ],
  notice: null,
  duties: [],
};

test("the private advice reads the same pace passively and never reports a comparison as an instruction", () => {
  using db = new Database(":memory:");
  const owner = () => observed;
  expect(readServicePace(db, owner, host.now)).toBeNull();
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(0);
  const journal = paceJournal(db, host);
  const outcome = journal.record(input, { revision: 0 });
  if (outcome.state !== "recorded") throw new Error("missing comparison");
  db.run("PRAGMA query_only=ON");
  const writes = db.query("SELECT total_changes() AS n").get();
  const result = readServicePace(db, owner, host.now);
  expect(result?.windows).toHaveLength(1);
  expect(result?.windows[0]).toMatchObject({
    scope: "all",
    durationMinutes: WEEK_MINUTES,
    mode: "paced",
    observedAt: at,
    ordinaryPerHour: 1,
    pointsPerHour: outcome.view.guides[0]?.pointsPerHour,
    expiresAt,
  });
  expect(result?.state).toBe("comparison");
  expect(JSON.stringify(result)).not.toContain(subject);
  expect(JSON.stringify(result)).not.toContain("private-priority");
  expect(db.query("SELECT total_changes() AS n").get()).toEqual(writes);
  expect(journal.notices()).toEqual([]);
});

test("do not serve an obsolete pace on account change, a late read or an unknown binding", () => {
  using db = new Database(":memory:");
  const journal = paceJournal(db, host);
  journal.record(input, { revision: 0 });
  expect(readServicePace(db, () => null, host.now)).toBeNull();
  expect(readServicePace(db, () => ({ ...observed, subject: "missing" }), host.now)).toBeNull();
  expect(
    readServicePace(
      db,
      () => observed,
      () => at - 1
    )
  ).toBeNull();
  let reads = 0;
  expect(
    readServicePace(db, () => (reads++ ? { ...observed, subject: "other" } : observed), host.now)
  ).toBeNull();
  const aged = readServicePace(
    db,
    () => observed,
    () => expiresAt
  );
  expect(aged?.windows[0]?.pointsPerHour).toBeNull();
  expect(aged?.windows[0]?.coverage).not.toBe("current");
  expect(aged?.windows[0]?.mode).not.toBe("paced");
});

test("an unpaced week exposes measured and usable points without a grant after restart", () => {
  using db = new Database(":memory:");
  const plan = {
    revision: 1,
    recordedAt: at,
    validUntil: reading.resetAt,
    priority: [],
    limitPercent: 95,
  };
  const once = paceJournal(db, host).record(
    {
      ...input,
      checks: [{ ...check, plan }],
      directions: [],
    },
    { revision: 0 }
  );
  expect(once.state).toBe("recorded");
  const owner = () => observed;
  const view = readServicePace(db, owner, host.now);
  expect(view?.windows[0]).toMatchObject({
    mode: "available",
    balancePoints: 100,
    remaining: 95,
    band: null,
  });
  expect(view).toEqual(readServicePace(db, owner, host.now));
  expect(paceJournal(db, host).notices()).toEqual([]);
  expect(readServicePace(db, owner, () => expiresAt)?.windows[0]).toMatchObject({
    mode: "unverified",
    balancePoints: null,
    remaining: null,
  });
});
