import { describe, expect, test } from "bun:test";
import {
  assess,
  backupFor,
  follow,
  leftovers,
  openTries,
  recoveryTarget,
  healthy,
  nextStep,
  ownCluster,
  reportOf,
  backupsOf,
  settle,
  type Backup,
  type Report,
  type Sample,
  type Slot,
  type Status,
  type View,
} from "./backup";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;
const SEGMENT = 16 * 1024 ** 2;
const SYSTEM = "7000000000000000001";

const backup = (name: string, hoursAgo: number): Backup => ({
  name,
  timeline: 1,
  start: NOW - hoursAgo * HOUR,
  finish: NOW - hoursAgo * HOUR + 5 * MINUTE,
  end: 10 * SEGMENT,
  stored: 5 * GIB,
  restored: 16 * GIB,
});
const passed = (hoursAgo: number) => ({ at: NOW - hoursAgo * HOUR, ok: true });
const slot: Slot = { active: true, kept: 20 * SEGMENT };
const view: View = {
  slot,
  backups: [backup("one", 26), backup("two", 2)],
  tests: { one: passed(25), two: passed(1) },
  used: 20 * GIB,
  free: 200 * GIB,
};
const step = (change: Partial<View>) => nextStep({ ...view, ...change }, NOW);

describe("what the backup does next", () => {
  test("rests while the newest backup is recent and tested", () => {
    expect(step({})).toEqual({ kind: "wait" });
  });

  test("replaces a slot that lost its changes before anything else", () => {
    expect(step({ slot: { active: false, kept: null }, backups: [] })).toEqual({ kind: "slot" });
  });

  test("takes a backup when there is none, daily, and after a gap in the changes", () => {
    const due = { kind: "backup" as const };

    expect(step({ backups: [], tests: {} })).toEqual(due);
    expect(step({ backups: [backup("one", 25)], tests: { one: passed(24) } })).toEqual(due);
    expect(step({ bad: "two" })).toEqual(due);
  });

  test("waits for the change stream first, so a backup never starts with a gap", () => {
    expect(step({ backups: [], slot: null })).toEqual({ kind: "wait" });
    expect(step({ backups: [], slot: { ...slot, active: false } })).toEqual({ kind: "wait" });
  });

  test("does not repeat a backup while its last changes are on their way", () => {
    // Each repetition would write another whole copy.
    const tries = { at: NOW - MINUTE, times: 1 };

    expect(step({ bad: "one" })).toEqual({ kind: "wait" });
    expect(step({ bad: "two", tries })).toEqual({ kind: "wait" });
    expect(step({ bad: "one", tries, tests: {}, slot: { active: true, kept: 0 } })).toEqual({
      kind: "wait",
    });
  });

  test("tries again after ten minutes, then waits twice as long each time", () => {
    const failed = (minutes: number, times: number) => ({
      bad: "two",
      tries: { at: NOW - minutes * MINUTE, times },
    });

    expect(step(failed(9, 1))).toEqual({ kind: "wait" });
    expect(step(failed(10, 1))).toEqual({ kind: "backup" });
    expect(step(failed(39, 3))).toEqual({ kind: "wait" });
    expect(step(failed(40, 3))).toEqual({ kind: "backup" });
    // Never longer than eight hours.
    expect(step(failed(8 * 60, 40))).toEqual({ kind: "backup" });
  });

  test("does not start a backup that would pass the disk limit or the free-space floor", () => {
    expect(step({ bad: "two", used: 96 * GIB })).toEqual({ kind: "wait" });
    expect(step({ bad: "two", free: 45 * GIB })).toEqual({ kind: "wait" });
  });

  test("tests a new backup once the changes it needs are archived", () => {
    const fresh = { tests: { one: passed(25) } };

    expect(step(fresh)).toEqual({ kind: "test", name: "two" });
    expect(step({ ...fresh, slot: { active: true, kept: 10 * SEGMENT - 1 } })).toEqual({
      kind: "wait",
    });
  });

  test("repeats a failed restore test after six hours", () => {
    const backups = [backup("one", 26), backup("two", 10)];
    const failed = (hoursAgo: number) => ({
      backups,
      tests: { one: passed(25), two: { at: NOW - hoursAgo * HOUR, ok: false } },
    });

    expect(step(failed(5.9))).toEqual({ kind: "wait" });
    expect(step(failed(6))).toEqual({ kind: "test", name: "two" });
  });

  test("removes only what is older than the two newest backups that passed their test", () => {
    const backups = [backup("zero", 50), ...view.backups];

    expect(step({ backups, tests: { zero: passed(49), ...view.tests } })).toEqual({
      kind: "remove",
      before: "one",
    });
  });

  test("keeps every old backup while the newest one has not passed its test", () => {
    const backups = [backup("zero", 50), ...view.backups];
    const tests = { zero: passed(49), one: passed(25), two: { at: NOW - MINUTE, ok: false } };

    expect(step({ backups, tests })).toEqual({ kind: "wait" });
  });

  test("removes what has expired although the change stream is stopped at the disk limit", () => {
    // At the limit nothing receives any more, so the slot is unused. Removal makes room.
    const full = {
      slot: { active: false, kept: 20 * SEGMENT },
      backups: [backup("zero", 50), backup("one", 26), backup("two", 2)],
      tests: { zero: passed(49), one: passed(25), two: passed(1) },
      used: 100 * GIB,
    };

    expect(step(full)).toEqual({ kind: "remove", before: "one" });
  });

  test("removes what has expired when there is no room for the backup that is due", () => {
    const due = {
      backups: [backup("zero", 74), backup("one", 50), backup("two", 25)],
      tests: { zero: passed(73), one: passed(49), two: passed(24) },
      used: 96 * GIB,
    };

    expect(step(due)).toEqual({ kind: "remove", before: "one" });
  });

  test("removes nothing while only one backup has passed its test", () => {
    const backups = [backup("zero", 50), ...view.backups];

    expect(step({ backups, tests: { two: passed(1) } })).toEqual({ kind: "wait" });
  });

  test("skips an untested backup when it chooses the two to keep", () => {
    const backups = [backup("a", 74), backup("b", 50), backup("c", 26), backup("d", 2)];
    const tests = { a: passed(73), b: passed(49), d: passed(1) };

    expect(step({ backups, tests })).toEqual({ kind: "remove", before: "b" });
  });
});

test("only the remains of interrupted uploads are cleared away", () => {
  const file = (name: string, minutesAgo = 600) => ({ name, changed: NOW - minutesAgo * MINUTE });
  const cut = "wal_005/00000001000000000000001A.zst.tmp.20260110T115000Z-07e657d32d962df1";
  const kept = [
    "wal_005/000000010000000000000019.zst",
    "wal_005/00000002.history.zst",
    "basebackups_005/base_000000010000000000000012",
    "basebackups_005/base_000000010000000000000012/tar_partitions/part_001.tar.zst",
    "basebackups_005/base_000000010000000000000012_backup_stop_sentinel.json",
    "backup_reservations/basebackups_005/base_000000010000000000000012.json",
  ].map((name) => file(name));
  const unfinished = "basebackups_005/base_000000010000000000000017";
  const part = file(`${unfinished}/tar_partitions/part_001.tar.zst`, 1);

  expect(leftovers(kept, NOW)).toEqual([]);
  expect(leftovers([...kept, file(unfinished, 1), part], NOW)).toEqual([unfinished]);
  expect(leftovers([...kept, file(cut, 61)], NOW)).toEqual([cut]);
  // This one may still be on its way.
  expect(leftovers([...kept, file(cut, 59)], NOW)).toEqual([]);
});

describe("whether the newest backup can be followed by everything since", () => {
  const newest = backup("two", 2);
  const now = { system: "1", timeline: 1, end: 20 * SEGMENT + 5, slot };
  const good = { broken: false };
  const bad = { broken: true, bad: "two" };
  const early = { ...now, slot: { active: true, kept: newest.end - 1 } };

  test("yes while the archive has no gap", () => {
    expect(follow(good, newest, now, false)).toEqual({ broken: false, whole: true });
  });

  test("no once PostgreSQL gave up on the slot or the archive has a gap", () => {
    expect(follow(good, newest, { ...now, slot: { active: false, kept: null } })).toMatchObject(
      bad
    );
    expect(follow(good, newest, now, true)).toMatchObject(bad);
  });

  test("no after a restore, even if the archive looks complete", () => {
    // The restored database starts its new history in the middle of a change file.
    expect(follow(good, newest, { ...now, timeline: 2 }, false)).toMatchObject(bad);
    // An older copy of the disk was put back.
    expect(follow(good, newest, { ...now, end: newest.end - 1 }, false)).toMatchObject(bad);
  });

  test("a backup with a gap stays bad, whatever the archive looks like later", () => {
    // WAL-G cannot see the gap until the first file after it has arrived.
    expect(follow(bad, newest, now, false)).toEqual({ ...bad, whole: false });
    expect(follow(bad, newest, now)).toEqual({ ...bad, whole: false });
  });

  test("a new backup ends the gap once its own last changes are archived", () => {
    const before = { broken: true, bad: "one" };

    expect(follow(before, newest, early)).toEqual({ broken: true, whole: false });
    expect(follow(before, newest, now, false)).toEqual({ broken: false, whole: true });
    // Nothing was wrong before a daily backup, so nothing is reported meanwhile.
    expect(follow(good, newest, early, false)).toEqual({ broken: false, whole: false });
  });
});

test("only a complete backup from after the last attempt ends the waiting between attempts", () => {
  const tries = { at: NOW - 3 * HOUR, times: 2 };

  expect(openTries(tries, backup("two", 2), true)).toBeUndefined();
  expect(openTries(tries, backup("two", 2), false)).toEqual(tries);
  // The attempt failed. Yesterday's backup is still fine, and that says nothing about it.
  expect(openTries(tries, backup("one", 26), true)).toEqual(tries);
});

const TICK = 30_000;
const report: Report = {
  system: SYSTEM,
  at: NOW,
  backups: view.backups,
  tests: view.tests,
  broken: false,
};
const sample = (at: number, change: Partial<Sample> = {}): Sample => ({
  at,
  database: { system: SYSTEM, timeline: 1, end: 20 * SEGMENT + 1000, slot },
  disk: { used: 20 * GIB, free: 200 * GIB },
  report,
  ...change,
});
/** Feeds samples taken one tick apart, starting at NOW. */
const observe = (samples: Partial<Sample>[], from?: Status) =>
  samples.reduce<Status | undefined>(
    (status, change, i) => assess(status, sample((status?.at ?? NOW - TICK) + TICK, change)),
    from
  ) as Status;
const times = (count: number, change: Partial<Sample> = {}) => Array(count).fill(change);
const database = (end: number, kept: number | null, active = true) => ({
  database: { system: SYSTEM, timeline: 1, end, slot: { active, kept } },
});
const stopped = database(23 * SEGMENT, 20 * SEGMENT, false);

describe("when Eugene is warned", () => {
  test("a caught-up backup is quiet", () => {
    expect(observe(times(10)).warnings).toEqual([]);
  });

  test("a stopped backup warns on the fourth look and clears on the next good one", () => {
    const before = observe(times(2));

    expect(observe(times(3, stopped), before).warnings).toEqual([]);
    const during = observe(times(4, stopped), before);
    expect(during.warnings).toHaveLength(1);
    expect(during.warnings[0]).toContain("stopped");
    expect(observe([{}], during).warnings).toEqual([]);
  });

  test("the warning says how much is unprotected and since when", () => {
    // Everything seen on the first look is archived by the second one.
    const covered = observe([database(19 * SEGMENT + 5, 19 * SEGMENT), {}]);
    const during = observe(times(4, stopped), covered);

    expect(during.unprotected).toEqual({ bytes: 3 * SEGMENT, since: NOW });
    expect(during.warnings[0]).toContain("48.0 MiB");
    expect(during.warnings[0]).toContain("2026-01-10 12:00:00 UTC");
  });

  test("the start stays unknown while no look has been fully archived yet", () => {
    expect(observe(times(4, stopped)).unprotected).toEqual({ bytes: 3 * SEGMENT, since: null });
  });

  test("sleep alone raises nothing, however long it lasted", () => {
    const asleep = observe(times(3, stopped), observe(times(2)));
    const woke = assess(asleep, sample(asleep.at + 9 * HOUR, stopped));

    expect(woke.warnings).toEqual([]);
    expect(observe(times(2, stopped), woke).warnings).toEqual([]);
    expect(observe([{}], woke).warnings).toEqual([]);
  });

  test("a warning raised before sleep is still there after it", () => {
    const warned = observe(times(4, stopped));

    expect(assess(warned, sample(warned.at + 9 * HOUR, stopped)).warnings).toHaveLength(1);
  });

  test("a finished change file that does not move warns", () => {
    const stuck = database(21 * SEGMENT + 5, 20 * SEGMENT);

    expect(observe(times(4, stuck)).warnings).toEqual([]);
    expect(observe(times(5, stuck)).warnings[0]).toContain("behind");
  });

  test("a busy database with a backup that keeps up stays quiet", () => {
    const busy = Array.from({ length: 20 }, (_, i) =>
      database((21 + i) * SEGMENT + 5, (20 + i) * SEGMENT)
    );

    expect(observe(busy).warnings).toEqual([]);
  });

  test("a backup that moves but stays far behind warns", () => {
    const slow = Array.from({ length: 5 }, (_, i) =>
      database((40 + 2 * i) * SEGMENT, (20 + i) * SEGMENT)
    );

    expect(observe(slow).warnings[0]).toContain("behind");
  });

  test("a gap warns at once and does not count new changes as covered until a new backup", () => {
    const covered = observe([database(19 * SEGMENT + 5, 19 * SEGMENT), {}]);
    const lost = observe([database(90 * SEGMENT, null, false)], covered);

    expect(lost.warnings[0]).toContain("gap");
    expect(lost.unprotected).toEqual({ bytes: 70 * SEGMENT, since: NOW });
    const streaming = {
      ...database(91 * SEGMENT, 91 * SEGMENT),
      report: { ...report, broken: true },
    };
    const renewed = observe([streaming], lost);
    expect(renewed.warnings[0]).toContain("gap");
    expect(renewed.unprotected?.bytes).toBe(71 * SEGMENT);
    expect(observe([database(91 * SEGMENT, 91 * SEGMENT)], renewed).warnings).toEqual([]);
  });

  test("a failed restore test warns at once and a passed one clears it", () => {
    const tests = { ...view.tests, two: { at: NOW, ok: false, reason: "no room" } };
    const failed = observe([{ report: { ...report, tests } }]);

    expect(failed.warnings[0]).toContain("restore test failed: no room");
    expect(observe([{}], failed).warnings).toEqual([]);
  });

  test("too little disk warns on the second look", () => {
    const full = { disk: { used: 91 * GIB, free: 200 * GIB } };
    const low = { disk: { used: 20 * GIB, free: 41 * GIB } };

    expect(observe([full]).warnings).toEqual([]);
    expect(observe([full, full]).warnings[0]).toContain("91.0 of 100 GiB");
    expect(observe([full, full]).warnings[0]).toContain("Not in the backup: up to 0.0 MiB");
    expect(observe([low, low]).warnings[0]).toContain("41.0 GiB");
  });

  test("an overdue backup warns only after half an hour awake", () => {
    const old = { report: { ...report, backups: [backup("one", 40)], tests: { one: passed(39) } } };

    expect(observe(times(59, old)).warnings).toEqual([]);
    expect(observe(times(60, old)).warnings[0]).toContain("last full backup");
  });

  test("one problem that replaces another is news, a growing amount is not", () => {
    const first = observe(times(4, stopped));
    const second = observe([database(90 * SEGMENT, null, false)], first);
    const more = observe([database(30 * SEGMENT, 20 * SEGMENT, false)], first);

    expect(first.problems).toEqual(["stopped"]);
    expect(second.problems).toEqual(["gap"]);
    expect(more.problems).toEqual(first.problems);
    expect(more.warnings).not.toEqual(first.warnings);
  });

  test("several problems name the unprotected amount once", () => {
    const both = { ...stopped, disk: { used: 91 * GIB, free: 200 * GIB } };
    const { warnings } = observe(times(4, both));

    expect(warnings).toHaveLength(2);
    expect(warnings.join(" ").match(/Not in the backup/g)).toHaveLength(1);
  });

  test("no backup at all and an unreachable database both warn", () => {
    const none = { report: { ...report, backups: [], tests: {} } };

    expect(observe(times(4, none)).warnings[0]).toContain("no full backup");
    // Archived changes alone restore nothing, so no amount may look safe.
    expect(observe(times(4, none)).unprotected).toBeNull();
    expect(observe(times(4, { database: null })).warnings[0]).toContain("cannot reach");
  });

  test("a report about another database counts as no report", () => {
    // A new cluster answers at the old address: the old cluster's backups cannot restore it.
    const other = {
      database: { system: "8", timeline: 1, end: 5, slot: { active: true, kept: 0 } },
    };

    expect(observe(times(4, other)).warnings[0]).toContain("no full backup");
    expect(observe(times(4, other)).unprotected).toBeNull();
  });

  test("a new database that does not answer for a moment keeps its warning", () => {
    const other = {
      database: { system: "8", timeline: 1, end: 5, slot: { active: true, kept: 0 } },
    };
    let status = observe(times(4, other));
    // The old cluster's report is still there. It must not speak for the new one now.
    for (let look = 0; look < 3; look++) {
      status = observe([{ database: null }], status);
      expect(status.warnings[0]).toContain("no full backup");
    }
    expect(observe([other], status).warnings[0]).toContain("no full backup");
  });

  test("a backup that never passed a restore test warns after six hours of backups", () => {
    const never = (hours: number) => ({
      report: { ...report, backups: [backup("one", hours)], tests: {} },
    });

    expect(observe(times(70, never(5))).warnings).toEqual([]);
    expect(observe(times(59, never(7))).warnings).toEqual([]);
    expect(observe(times(60, never(7))).warnings[0]).toContain("passed a restore test yet");
  });

  test("a different database starts from nothing", () => {
    const covered = observe([database(19 * SEGMENT + 5, 19 * SEGMENT), {}]);
    const other = {
      database: { system: "8", timeline: 1, end: 5, slot: { active: true, kept: 0 } },
      report: { ...report, system: "8" },
    };

    expect(observe([other], covered).unprotected).toEqual({ bytes: 5, since: null });
  });
});

test("going back to a moment starts from the newest backup finished before it", () => {
  const backups = [backup("one", 26), backup("two", 2)];
  const during = NOW - 2 * HOUR + MINUTE;

  expect(backupFor(backups)?.name).toBe("two");
  expect(backupFor(backups, during)?.name).toBe("one");
  expect(backupFor(backups, NOW - 30 * HOUR)).toBeUndefined();
});

test("a moment reaches PostgreSQL with a numeric offset, and a malformed one is refused", () => {
  expect(recoveryTarget(new Date(NOW))).toContain("'2026-01-10T12:00:00.000+00'");
  expect(() => recoveryTarget(new Date("yesterday"))).toThrow();
});

test("the status counts as healthy only while it is fresh and has no warning", () => {
  const good = observe(times(2));

  expect(healthy(good, good.at + 60_000)).toBe(true);
  expect(healthy(good, good.at + 120_000)).toBe(false);
  expect(healthy(observe(times(4, stopped)), NOW + 4 * TICK)).toBe(false);
  expect(healthy(undefined, NOW)).toBe(false);
});

describe("another cluster at the same address", () => {
  const ended = new Error("ended");
  const end = (): never => {
    throw ended;
  };

  test("ends the process, so that the container starts again in the right folder", async () => {
    let system = SYSTEM;
    const look = ownCluster(SYSTEM, async () => ({ system }), end);

    expect(await look()).toEqual({ system: SYSTEM });
    system = "8";
    await expect(look()).rejects.toBe(ended);
  });

  test("an unreachable database is not another one", async () => {
    const unreachable = new Error("unreachable");
    const look = ownCluster(SYSTEM, () => Promise.reject(unreachable), end);

    await expect(look()).rejects.toBe(unreachable);
  });

  test("a backup made of the other cluster does not count, whenever it was made", () => {
    // Identifiers are too long for a number: 7722243212422299663 would be read as ...300000.
    const row = (name: string, system: string) =>
      `{"backup_name":"${name}","system_identifier":${system},"start_time":"2026-01-10T11:00:00Z",` +
      `"finish_time":"2026-01-10T11:01:00Z","finish_lsn":1,"compressed_size":2,"uncompressed_size":3}`;
    const listed = `[${row("base_000000010000000000000002", "7722243212422299663")},
      ${row("base_000000010000000000000004", "7722243212422299664")}]`;

    expect(backupsOf(listed, "7722243212422299663").map((b) => b.name)).toEqual([
      "base_000000010000000000000002",
    ]);
  });

  test("takes over no tests or attempts of the one before", () => {
    expect(reportOf(report, SYSTEM)).toBe(report);
    expect(reportOf(report, "8")).toBeNull();
    expect(reportOf(null, "8")).toBeNull();
  });
});

describe("a restore test that never finished", () => {
  const cut: Report = { ...report, tests: {}, trying: { name: "two", at: NOW - MINUTE } };

  test("counts as failed, so it is not started again at once", () => {
    const settled = settle(cut);

    expect(settled.trying).toBeUndefined();
    expect(settled.tests.two).toMatchObject({ ok: false, at: NOW - MINUTE });
    expect(step({ tests: settled.tests })).toEqual({ kind: "wait" });
  });

  test("changes nothing where every test finished", () => {
    expect(settle(report)).toEqual(report);
  });
});
