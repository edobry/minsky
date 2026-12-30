import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { paceJournal, type PaceIssuer } from "./service-pace-journal";
import type { PaceInput } from "./service-pace-cycle";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";

const unreadableCheckpoint = "Unreadable private pace checkpoint";
const independentHold = "private-operation";
const start = Date.UTC(2026, 11, 29, 7);
const target = start + 20 * HOUR_MS;
const expiresAt = start + 120_000;
const binding = {
  program: "codex" as const,
  subject: "owner-binding",
  allowance: {
    scope: "none",
    limitId: "codex",
    durationMinutes: WEEK_MINUTES,
  },
};
const revision = 5;
const issuer: PaceIssuer = {
  ...binding,
  serviceId: "pace-service",
  tenure: "term-1",
  generation: 2,
  policyRevision: revision,
  since: start - 1,
  expiresAt,
};
const input: PaceInput = {
  now: start,
  checks: [
    {
      ...binding,
      expectedBy: start + 60_000,
      holds: [],
      reading: {
        subject: binding.subject,
        observedAt: start,
        receivedAt: start,
        expiresAt,
        usedPercent: 25,
        resetAt: target,
      },
    },
  ],
  directions: [
    {
      ...binding,
      revision,
      mode: "pace",
      priority: ["service"],
      recordedAt: start - 1,
      validUntil: target,
      guideMs: 4 * HOUR_MS,
      reservePoints: 0,
      tolerancePoints: 2,
      stopLinePercent: 100,
      estimate: null,
    },
  ],
  duties: [],
  notice: { kind: "none", observedAt: start, expiresAt },
};
const reference = "d055ff81-3f98-4bfd-b1dc-f2c1d09668ce";
const deps = { now: () => start, requestId: () => reference, currentIssuer: () => issuer };
function total(db: Database) {
  const row = db.query<{ n: number }, []>("SELECT total_changes() AS n").get();
  if (!row) throw new Error("Expected SQLite write count");
  return row.n;
}

test("the installed comparison path never issues an instruction and does not rewrite identical evidence", () => {
  const db = new Database(":memory:");
  try {
    const store = paceJournal(db, { ...deps, currentIssuer: () => null });
    const first = store.record(input, { revision: 0 });
    expect(first.state).toBe("recorded");
    expect(store.read()?.effective).toEqual([]);
    expect(store.notices()).toEqual([]);
    const writes = total(db);
    expect(store.record(input, { revision: 1 }).state).toBe("unchanged");
    expect(store.record({ ...input, now: start + 1 }, { revision: 1 }).state).toBe("unchanged");
    expect(total(db)).toBe(writes);
    expect(store.read()?.revision).toBe(1);
  } finally {
    db.close(false);
  }
});

test("the effective instruction and its private notice survive restart and replay together", () => {
  const db = new Database(":memory:");
  try {
    const store = paceJournal(db, deps);
    expect(store.record(input, { revision: 0, issuer }).state).toBe("recorded");
    const writes = total(db);
    const again = paceJournal(db, deps);
    expect(again.read()?.effective).toHaveLength(1);
    expect(again.read()?.effective[0]).toMatchObject({
      issuer,
      reference,
      revision: 1,
      at: start,
      priorRevision: 0,
      guide: { mode: "paced", pointsPerHour: 3.75, policy: { revision: 5 } },
    });
    expect(again.notices()).toEqual([{ sourceRef: `conductor:${reference}`, reason: "direction" }]);
    expect(again.record(input, { revision: 0, issuer }).state).toBe("conflict");
    expect(again.record(input, { revision: 1, issuer }).state).toBe("unchanged");
    expect(total(db)).toBe(writes);
    expect(again.notices()).toHaveLength(1);
  } finally {
    db.close(false);
  }
});

test("stale holders, lapsed grants, foreign evidence and incomplete transfers cannot promote an advisory view", () => {
  const db = new Database(":memory:");
  try {
    expect(paceJournal(db, deps).record(input, { revision: 0 }).state).toBe("recorded");
    const writes = total(db);
    for (const current of [
      null,
      { ...issuer, tenure: "term-2" },
      { ...issuer, generation: 3 },
      { ...issuer, subject: "other" },
      { ...issuer, policyRevision: 4 },
      { ...issuer, expiresAt: start },
      { ...issuer, since: start + 1 },
    ]) {
      const store = paceJournal(db, { ...deps, currentIssuer: () => current });
      expect(store.record(input, { revision: 1, issuer }).state).toBe("unavailable");
      expect(store.read()?.effective).toEqual([]);
      expect(store.notices()).toEqual([]);
    }
    expect(total(db)).toBe(writes);
    const live = paceJournal(db, deps);
    expect(live.record(input, { revision: 1, issuer }).state).toBe("recorded");
    expect(live.notices()).toHaveLength(1);
    const returned = paceJournal(db, { ...deps, currentIssuer: () => null });
    expect(returned.current()).toBeNull();
    expect(returned.notices()).toHaveLength(1);
    expect(returned.read()?.effective).toHaveLength(1);
  } finally {
    db.close(false);
  }
});

test("one failed obligation rolls back the changed instruction and its prior revision", () => {
  const db = new Database(":memory:");
  try {
    const store = paceJournal(db, deps);
    const original = store.record(input, { revision: 0, issuer });
    expect(original.state).toBe("recorded");
    const prior = store.read();
    const restricted = {
      ...input,
      checks: input.checks.map((c) => ({ ...c, holds: ["reserved"] })),
    };
    // A duplicate id forces a real database constraint failure after the update.
    expect(() => store.record(restricted, { revision: 1, issuer })).toThrow();
    expect(store.read()).toEqual(prior);
    expect(store.notices()).toEqual([{ sourceRef: `conductor:${reference}`, reason: "direction" }]);
    const id = "8ad9e6d5-0d86-46fd-91a8-f3522cb15fe9";
    const resumed = paceJournal(db, { ...deps, requestId: () => id });
    expect(resumed.record(restricted, { revision: 1, issuer }).state).toBe("recorded");
    expect(resumed.read()?.effective[0]).toMatchObject({
      reference: id,
      revision: 2,
      priorRevision: 1,
      guide: { mode: "held" },
    });
    expect(resumed.notices()).toHaveLength(2);
  } finally {
    db.close(false);
  }
});

test("recheck current appointment and deadlines inside the commit even after preparing an id", () => {
  for (const change of ["term", "clock"]) {
    const db = new Database(":memory:");
    try {
      let moved = false;
      const store = paceJournal(db, {
        ...deps,
        requestId: () => {
          moved = true;
          return reference;
        },
        now: () => (moved && change === "clock" ? expiresAt : start),
        currentIssuer: () =>
          moved && change === "term" ? { ...issuer, tenure: "returned" } : issuer,
      });
      expect(store.record(input, { revision: 0, issuer }).state).toBe("unavailable");
      expect(store.read()).toBeNull();
      expect(store.notices()).toEqual([]);
    } finally {
      db.close(false);
    }
  }
});

test("comparison cannot mask a new hold from the authorized writer", () => {
  const db = new Database(":memory:");
  try {
    const store = paceJournal(db, deps);
    expect(store.record(input, { revision: 0, issuer }).state).toBe("recorded");
    expect(store.current()?.guide.mode).toBe("paced");
    const paused = { ...input, checks: input.checks.map((c) => ({ ...c, holds: ["reserved"] })) };
    expect(store.record(paused, { revision: 1 }).state).toBe("recorded");
    expect(store.current()).toBeNull();
    const live = paceJournal(db, {
      ...deps,
      requestId: () => "cf4e22bf-cb0f-43e9-8b85-f601b50560b6",
    });
    expect(live.record(paused, { revision: 2, issuer }).state).toBe("recorded");
    expect(live.current()?.guide.mode).toBe("held");
    expect(live.notices()).toHaveLength(2);
  } finally {
    db.close(false);
  }
});

test("cold recovery keeps the original id and refuses a stale authorization after a transfer", () => {
  const db = new Database(":memory:");
  let copy: Uint8Array;
  try {
    const store = paceJournal(db, deps);
    expect(store.record(input, { revision: 0, issuer }).state).toBe("recorded");
    copy = db.serialize();
  } finally {
    db.close(false);
  }
  using reopened = Database.deserialize(copy);
  let allocations = 0;
  const cold = paceJournal(reopened, {
    ...deps,
    requestId() {
      allocations++;
      return reference;
    },
  });
  expect(cold.record(input, { revision: 1, issuer }).state).toBe("unchanged");
  expect(cold.current()?.reference).toBe(reference);
  expect(cold.notices()).toHaveLength(1);
  expect(allocations).toBe(0);
  const expired = paceJournal(reopened, { ...deps, now: () => expiresAt });
  expect(expired.current()).toBeNull();
  expect(expired.record(input, { revision: 1, issuer }).state).toBe("unavailable");
});

test("a quiet fresh sample sustains the same valid instruction, never its stale evidence", () => {
  using db = new Database(":memory:");
  let at = start;
  const store = paceJournal(db, { ...deps, now: () => at });
  expect(store.record(input, { revision: 0, issuer }).state).toBe("recorded");
  at += 45_000;
  const updated = {
    ...input,
    now: at,
    checks: input.checks.map((check) => {
      if (!check.reading) throw new Error("missing test reading");
      return {
        ...check,
        expectedBy: at + 60_000,
        reading: {
          ...check.reading,
          observedAt: at,
          receivedAt: at,
          expiresAt: at + 120_000,
          usedPercent: 26,
        },
      };
    }),
  };
  expect(store.record(updated, { revision: 1, issuer }).state).toBe("recorded");
  at = start + 65_000;
  expect(store.current()?.reference).toBe(reference);
  expect(store.notices()).toHaveLength(1);
  at = start + 105_000;
  expect(store.current()).toBeNull();
});

test("a malformed stored reason cannot be copied into an outbound reference", () => {
  using db = new Database(":memory:");
  const store = paceJournal(db, deps);
  store.record(input, { revision: 0, issuer });
  db.query("UPDATE kept SET value=json_set(value,'$.reason','private content') WHERE name=?").run(
    `service-pace:change:${reference}`
  );
  expect(() => store.notices()).toThrow("Unreadable pace obligation");
  expect(() => store.current()).toThrow("Unreadable pace obligation");
});

test("an incomplete restart cannot lose the accepted policy revision and expose an older pace", () => {
  using db = new Database(":memory:");
  const store = paceJournal(db, deps);
  expect(store.record(input, { revision: 0, issuer }).state).toBe("recorded");
  const original = store.read();
  if (!original) throw new Error("Missing private state");
  for (const directions of [
    undefined,
    [],
    [null],
    [{ ...input.directions[0], revision: revision - 1 }],
  ]) {
    const changed = {
      ...original,
      comparison: { ...original.comparison, lastDirections: directions },
    };
    db.query("UPDATE kept SET value=? WHERE name='service-pace'").run(JSON.stringify(changed));
    expect(() => store.read()).toThrow(unreadableCheckpoint);
    expect(() => store.current()).toThrow(unreadableCheckpoint);
    expect(() => store.record(input, { revision: 1, issuer })).toThrow(unreadableCheckpoint);
    expect(store.notices()).toHaveLength(1);
  }
});

test("a remaining hold stays effective after another is released and produces only a reason code", () => {
  using db = new Database(":memory:");
  const first = paceJournal(db, deps);
  const held = (holds: string[]) => ({
    ...input,
    checks: input.checks.map((c) => ({ ...c, holds })),
  });
  expect(first.record(held(["owner", independentHold]), { revision: 0, issuer }).state).toBe(
    "recorded"
  );
  const next = paceJournal(db, {
    ...deps,
    requestId: () => "6938e864-1ca3-4e73-9dee-a9a3aa1a6684",
  });
  expect(next.record(held([independentHold]), { revision: 1, issuer }).state).toBe("recorded");
  expect(next.current()?.guide.mode).toBe("held");
  expect(next.notices().map((n) => n.reason)).toEqual(["direction", "restriction"]);
  expect(JSON.stringify(next.notices())).not.toContain(independentHold);
  expect(next.record(held([independentHold]), { revision: 2, issuer }).state).toBe("unchanged");
});
