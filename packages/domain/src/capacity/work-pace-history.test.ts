import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { workPaceHistory } from "./work-pace-history";
import type { WorkEvidence } from "./work-pace-instruction";

const at = Date.UTC(2026, 11, 28, 8);
const owner = "a".repeat(64);
const resetAt = at + 3600000 * 160;
const until = at + 3600000 * 40;
function fixture(db: Database) {
  let now = at;
  const proof: WorkEvidence = {
    instruction: {
      owner,
      resetAt,
      confirmedBy: "operator",
      effectiveAt: at - 10,
      sourceRef: "one",
      validUntil: until,
      target: { kind: "pause" },
      guideMs: 3600000,
      tolerancePoints: 2,
      priority: [],
      reservePoints: 0,
      stopLinePercent: 100,
    },
    issuer: {
      serviceId: "trusted",
      tenure: "first",
      generation: 1,
      since: at - 50,
      expiresAt: at + 50000,
    },
    reading: {
      shortWindows: [],
      owner,
      resetAt,
      usedPercent: 20,
      observedAt: at - 400,
      receivedAt: at,
      expiresAt: at + 60000,
    },
    announcement: null,
    holds: ["maintenance"],
  };
  const host = { now: () => now, current: () => proof };
  return {
    proof,
    read: () => workPaceHistory(db, host),
    move: (by: number) => {
      now += by;
    },
  };
}
test("the private preview is inert and replay across a restart never issues twice", () => {
  using db = new Database(":memory:");
  const { proof, read, move } = fixture(db);
  const preview = read().preview();
  if (!preview) throw new Error("preview");
  expect(read().current()).toBeNull();
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
  expect(JSON.stringify(preview)).not.toContain(owner);
  expect(read().confirm(preview.confirmation)).toEqual({ state: "recorded", revision: 1 });
  expect(read().confirm(preview.confirmation)).toEqual({ state: "already-recorded", revision: 1 });
  expect(read().current()?.direction.mode).toBe("pause");
  move(10);
  const paused = proof.instruction;
  proof.instruction = {
    ...paused,
    sourceRef: "two",
    effectiveAt: at + 5,
    target: { kind: "work-deadline", at: until },
  };
  expect(read().current()).toBeNull();
  const next = read().preview();
  if (!next) throw new Error("second preview");
  expect(read().confirm(next.confirmation)).toEqual({ state: "recorded", revision: 2 });
  expect(read().current()).toMatchObject({
    direction: { mode: "pace", revision: 2 },
    holds: ["maintenance"],
  });
  expect(read().confirm(preview.confirmation)).toEqual({ state: "already-recorded", revision: 1 });
  expect(read().current()?.direction.revision).toBe(2);
  proof.instruction = paused;
  expect(read().preview()).toBeNull();
  expect(read().current()).toBeNull();
  expect(db.query("SELECT name FROM kept").all()).toHaveLength(2);
});

test("a change to the sender, prior choice, balance, limits, time or period invalidates the preview", () => {
  const changes: Array<(value: WorkEvidence) => void> = [
    (p) => {
      p.issuer.tenure = "transfer";
    },
    (p) => {
      p.issuer.generation++;
    },
    (p) => {
      p.reading.observedAt++;
    },
    (p) => {
      p.reading.usedPercent++;
    },
    (p) => {
      p.instruction.sourceRef = "two";
    },
    (p) => {
      p.holds = [];
    },
    (p) => {
      p.instruction.stopLinePercent = 90;
    },
    (p) => {
      p.reading.resetAt++;
    },
    (p) => {
      p.instruction.owner = "b".repeat(64);
    },
  ];
  for (const change of changes) {
    using db = new Database(":memory:");
    const { proof, read } = fixture(db);
    const receipt = read().preview()?.confirmation;
    if (!receipt) throw new Error("missing proof");
    change(proof);
    expect(read().confirm(receipt).state).toBe("unavailable");
    expect(read().current()).toBeNull();
  }
  using db = new Database(":memory:");
  const { read, move } = fixture(db);
  const receipt = read().preview()?.confirmation;
  if (!receipt) throw new Error("missing preview");
  move(50000);
  expect(read().confirm(receipt).state).toBe("unavailable");
});

test("a transaction reads the live decision and cannot step over a newer write", () => {
  using db = new Database(":memory:");
  const first = fixture(db);
  const second = fixture(db);
  second.proof.instruction.sourceRef = "two";
  second.proof.instruction.effectiveAt = at;
  const old = first.read().preview();
  const fresh = second.read().preview();
  if (!old || !fresh) throw new Error("no preview");
  expect(second.read().confirm(fresh.confirmation).state).toBe("recorded");
  expect(first.read().confirm(old.confirmation).state).toBe("unavailable");
  expect(second.read().current()?.direction.revision).toBe(1);
  second.proof.reading.observedAt = at - 10;
  second.proof.reading.usedPercent = 30;
  db.run("PRAGMA query_only=ON");
  expect(second.read().current()?.reading.usedPercent).toBe(30);
  second.proof.reading.observedAt = at - 500;
  expect(second.read().current()).toBeNull();
});

test("one original decision cannot become new again by arriving with a later effective time", () => {
  using db = new Database(":memory:");
  const { proof, read, move } = fixture(db);
  for (const [index, sourceRef] of ["first", "second"].entries()) {
    proof.instruction = { ...proof.instruction, sourceRef, effectiveAt: at + index };
    const preview = read().preview();
    if (!preview) throw new Error("missing preview");
    expect(read().confirm(preview.confirmation)).toEqual({
      state: "recorded",
      revision: index + 1,
    });
    move(1);
  }
  proof.instruction = {
    ...proof.instruction,
    sourceRef: "first",
    effectiveAt: at + 2,
    target: { kind: "work-deadline", at: until },
  };
  expect(read().preview()).toBeNull();
  expect(read().current()).toBeNull();
});

test("an observation cannot roll back or contradict its signed predecessor when the direction changes", () => {
  for (const change of [{ observedAt: at - 500 }, { usedPercent: 24 }, { receivedAt: at - 1 }]) {
    using db = new Database(":memory:");
    const { proof, read, move } = fixture(db);
    const first = read().preview();
    if (!first) throw new Error("first preview");
    expect(read().confirm(first.confirmation).state).toBe("recorded");
    move(1);
    proof.instruction = { ...proof.instruction, sourceRef: "next", effectiveAt: at + 1 };
    proof.reading = { ...proof.reading, ...change };
    expect(read().preview()).toBeNull();
    expect(db.query("SELECT name FROM kept").all()).toHaveLength(1);
  }
});

test("a concurrent change at the last authority read leaves no instruction", () => {
  using db = new Database(":memory:");
  const { proof, read } = fixture(db);
  const preview = read().preview();
  if (!preview) throw new Error("missing preview");
  let reads = 0;
  const changed = workPaceHistory(db, {
    now: () => at,
    current() {
      reads++;
      return reads === 1 ? proof : { ...proof, holds: ["new pause"] };
    },
  });
  expect(changed.confirm(preview.confirmation).state).toBe("unavailable");
  expect(read().current()).toBeNull();
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
});

test("confirmation rechecks even nonbinding changes to the limits of the preview", () => {
  const short = { durationMinutes: 300, resetAt: at + 40_000, usedPercent: 5 };
  for (const changed of [
    [],
    [{ ...short, usedPercent: 6 }],
    [{ ...short, usedPercent: 100 }],
    [{ ...short, resetAt: short.resetAt + 1 }],
    [short, { ...short, durationMinutes: 60 }],
  ]) {
    using db = new Database(":memory:");
    const { proof, read } = fixture(db);
    proof.reading.shortWindows = [short];
    const preview = read().preview();
    if (!preview) throw new Error("missing short-window preview");
    expect(preview).toMatchObject({ shortWindows: [short], expiresAt: short.resetAt });
    proof.reading.shortWindows = changed;
    expect(read().confirm(preview.confirmation).state).toBe("unavailable");
    expect(read().current()).toBeNull();
  }
});

test("a changed short limit inside the writer transaction cannot issue a direction", () => {
  using db = new Database(":memory:");
  const { proof, read } = fixture(db);
  const preview = read().preview();
  if (!preview) throw new Error("missing preview");
  let count = 0;
  const concurrent = workPaceHistory(db, {
    now: () => at,
    current: () =>
      ++count === 1
        ? proof
        : {
            ...proof,
            reading: {
              ...proof.reading,
              shortWindows: [{ durationMinutes: 300, resetAt: at + 10_000, usedPercent: 9 }],
            },
          },
  });
  expect(concurrent.confirm(preview.confirmation).state).toBe("unavailable");
  expect(read().current()).toBeNull();
});

test("superseding a recorded pause does not erase independent weekly restrictions", () => {
  for (const restriction of [
    { priority: ["eligible"] },
    { reservePoints: 5 },
    { stopLinePercent: 95 },
  ]) {
    using db = new Database(":memory:");
    const { proof, read, move } = fixture(db);
    const previous = proof.instruction;
    proof.instruction = { ...previous, ...restriction };
    const pause = read().preview();
    if (!pause) throw new Error("missing pause");
    expect(read().confirm(pause.confirmation).state).toBe("recorded");
    move(1);
    proof.instruction = {
      ...previous,
      effectiveAt: at + 1,
      sourceRef: "next",
      target: { kind: "work-deadline", at: until },
    };
    expect(read().preview()).toBeNull();
    proof.instruction = { ...proof.instruction, ...restriction };
    expect(read().preview()?.priorRevision).toBe(1);
  }
});
