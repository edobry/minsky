/* eslint-disable custom/no-real-fs-in-tests -- File-scoped: the last two groups read a real folder
   with `du` and write a real log, which is what the job does. They only touch a folder they made. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diskAlarmJob,
  FRESH,
  GIB,
  judge,
  LIMITS,
  log,
  look,
  note,
  readTemp,
  stem,
  type DiskState,
  type Limits,
  type Reading,
  type Temp,
} from "./disk-alarm";
import { JOBS } from "./jobs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MIB = 2 ** 20;
const START = Date.UTC(2026, 11, 22, 20, 0, 0);
const at = (minute: number) => START + minute * MINUTE;
/** What one leaked folder of the night of 2026-12-22 held. */
const FOLDER = 10.5e6;
const LEAK = "minsky-test-state";

const LOW = "Minsky: less than 100 GiB are free on this Mac's disk";
const FALLING = "Minsky: this Mac's disk is filling fast";
const TEMP = "Minsky: this Mac's temp folder is growing fast";
const UNREAD = "Minsky: this Mac's disk cannot be read";
const AGAIN = "Minsky: this Mac's disk is fine again";

const temp = (bytes: number): Temp => ({
  entries: 40_000,
  born: Math.round(bytes / FOLDER),
  bytes,
  stems: [
    [LEAK, bytes * 0.9],
    ["tmp", bytes * 0.1],
  ],
});
/** One reading a minute. `free` is in GiB, and the temp folder is read every five minutes. */
const minutes = (
  from: number,
  count: number,
  free: (minute: number) => number,
  grown: (minute: number) => number = () => 0
): Reading[] =>
  Array.from({ length: count }, (_, index) => {
    const minute = from + index;
    return {
      at: at(minute),
      free: free(minute) * GIB,
      ...(minute % 5 === 0 ? { temp: temp(grown(minute)) } : {}),
    };
  });

/** Take the readings in, and send each message as soon as it is due. */
function run(readings: Reading[], state: DiskState = FRESH, limits?: Limits) {
  const sent: { at: number; title: string; message: string }[] = [];
  for (const reading of readings) {
    state = note(state, reading, limits);
    sent.push(...state.outbox.map((message) => ({ at: reading.at, ...message })));
    state = { ...state, outbox: [] };
  }
  return { state, sent, titles: sent.map((message) => message.title) };
}

describe("the night of 2026-12-22", () => {
  // Folders made per hour, from the task. As sizes: each folder held about 10.5 MB.
  const made = [99, 879, 48, 87, 791, 1867, 3393, 1218, 174, 2088, 2784, 40];
  const grown = (minute: number) => {
    const hour = Math.floor(minute / 60);
    const part = ((minute % 60) + 5) / 60;
    return FOLDER * ((made[hour] ?? 0) * part + (made[hour - 1] ?? 0) * (1 - part));
  };
  const night = run(minutes(0, made.length * 60, () => 300, grown));

  test("the first message comes in the hour of 879 folders and names the cause", () => {
    const [first] = night.sent;
    expect(first?.title).toBe(TEMP);
    expect(Math.floor(((first?.at ?? 0) - START) / HOUR)).toBe(1);
    expect(first?.message).toContain("300 GiB are free");
    expect(first?.message).toMatch(
      /holds 5\.\d GiB in \d+ entries, most of it in minsky-test-state/
    );
  });

  test("each burst is reported once and ended once", () => {
    const bursts = night.titles.filter((title) => title === TEMP).length;
    expect(bursts).toBeGreaterThanOrEqual(2);
    expect(bursts).toBeLessThanOrEqual(4);
    night.titles.forEach((title, index) => expect(title).toBe(index % 2 ? AGAIN : TEMP));
  });
});

describe("free space", () => {
  test("a fast fall is reported once, with the space, the rate and the largest stems", () => {
    // 36 GiB an hour for three hours, as in the worst hour, then nothing more.
    const falling = minutes(0, 180, (minute) => 400 - minute * 0.6);
    const { sent, titles, state } = run([...falling, ...minutes(180, 70, () => 292)]);
    expect(titles).toEqual([FALLING, AGAIN]);
    expect(sent[0]?.at).toBe(at(42));
    expect(sent[0]?.message).toContain("375 GiB are free on this Mac's disk, 25 GiB less than 42");
    expect(sent[0]?.message).toContain("most of it in minsky-test-state (0 MiB), tmp (0 MiB)");
    expect(sent[1]?.message).toContain("292 GiB are free");
    expect(state.told).toEqual({});
  });

  test("a slow fall and a slowly growing temp folder are not reported", () => {
    const slow = minutes(
      0,
      300,
      (minute) => 400 - minute / 3,
      () => 3 * GIB
    );
    expect(run(slow).titles).toEqual([]);
  });

  test("space around the floor is reported once, however often it crosses", () => {
    const around = minutes(0, 120, (minute) => (minute % 2 ? 99 : 101));
    const freed = minutes(120, 10, () => 125);
    expect(run(around).titles).toEqual([LOW]);
    expect(run([...around, ...minutes(120, 10, () => 115)]).titles).toEqual([LOW]);
    expect(run([...around, ...freed]).titles).toEqual([LOW, AGAIN]);
  });

  test("growth around its limit is reported once too", () => {
    const around = minutes(
      0,
      120,
      () => 300,
      (minute) => (minute % 10 ? 5.1 : 4.9) * GIB
    );
    expect(run(around).titles).toEqual([TEMP]);
  });

  test("a sleep is not taken for an hour", () => {
    const before = minutes(0, 10, () => 300);
    // Nine hours later 60 GiB are gone: that is under 7 GiB an hour.
    expect(run([...before, ...minutes(550, 10, () => 240)]).titles).toEqual([]);
    // Half an hour later 30 GiB are gone: that is fast, and it is said as half an hour.
    const short = run([...before, ...minutes(39, 3, () => 270)]);
    expect(short.titles).toEqual([FALLING]);
    expect(short.sent[0]?.message).toContain("30 GiB less than 30 minutes ago");
  });

  test("the limits can be set from outside", () => {
    const small: Limits = { floor: 0, fall: Infinity, tempGrowth: 2 * MIB };
    const reading = { at: START, free: 1 * GIB, temp: temp(3 * MIB) };
    expect(judge([reading], [], small).findings.map((one) => one.key)).toEqual(["temp"]);
    expect(judge([reading]).findings.map((one) => one.key)).toEqual(["low"]);
    expect(LIMITS).toEqual({ floor: 100 * GIB, fall: 25 * GIB, tempGrowth: 5 * GIB });
  });
});

describe("each problem has its own end", () => {
  test("a second leak is reported while little space stays free", () => {
    // 95 GiB stay free, so that problem lasts. The temp folder grows, stops and grows again.
    const burst = (minute: number) => (minute < 10 || minute >= 40 ? 9 * GIB : 0);
    const { titles } = run(minutes(0, 60, () => 95, burst));
    expect(titles).toEqual([LOW, TEMP, TEMP]);
  });

  test("good looks from before a sleep do not count after it", () => {
    const told = run(minutes(0, 2, (minute) => 300 - minute * 30));
    const quiet = (from: number, count: number) => minutes(from, count, () => 270);
    const woken = run([...quiet(70, 4), ...quiet(610, 4)], told.state);
    expect(woken.titles).toEqual([]);
    expect(run(quiet(614, 1), woken.state).titles).toEqual([AGAIN]);
  });

  test("a rise of free space sends nothing", () => {
    // As on 2026-12-23, when the temp folder was cleaned up on purpose.
    const rise = [...minutes(0, 10, () => 183), ...minutes(10, 70, () => 274)];
    expect(run(rise).titles).toEqual([]);
  });
});

describe("a reading that failed", () => {
  const failedFree = (minute: number): Reading => ({ at: at(minute), failed: { free: "EIO" } });
  const failedTemp = (minute: number): Reading => ({
    at: at(minute),
    free: 300 * GIB,
    failed: { temp: "Sizing 9000 new entries took longer than 30 s" },
  });

  test("is neither growth nor fine", () => {
    // The temp folder was growing fast. Then it cannot be read: that ends nothing.
    const growing = minutes(
      0,
      10,
      () => 300,
      () => 9 * GIB
    );
    const told = run(growing);
    expect(told.titles).toEqual([TEMP]);
    const unread = run([failedTemp(10), ...minutes(11, 4, () => 300)], told.state);
    expect(unread.titles).toEqual([]);
    expect(unread.state.told).toEqual({ temp: 0 });
    // And a free space that cannot be read is not a fall to nothing.
    expect(run([...minutes(0, 5, () => 300), failedFree(5)]).titles).toEqual([]);
  });

  test("starts the count of good looks again", () => {
    const told = run(minutes(0, 2, (minute) => 300 - minute * 30));
    expect(told.titles).toEqual([FALLING]);
    const quiet = (from: number, count: number) => minutes(from, count, () => 270);
    const broken = run([...quiet(70, 4), failedFree(74), ...quiet(75, 4)], told.state);
    expect(broken.titles).toEqual([]);
    expect(run(quiet(79, 1), broken.state).titles).toEqual([AGAIN]);
  });

  test("that lasts is a problem of its own, reported once", () => {
    const failing = Array.from({ length: 30 }, (_, index) => failedFree(index));
    expect(run(failing.slice(0, 4)).titles).toEqual([]);
    const { sent, titles, state } = run(failing);
    expect(titles).toEqual([UNREAD]);
    expect(sent[0]?.message).toContain("Nobody can tell whether it fills: EIO.");
    expect(
      run(
        minutes(30, 5, () => 300),
        state
      ).titles
    ).toEqual([AGAIN]);

    const temps = [0, 5, 10].flatMap((minute) => [
      failedTemp(minute),
      ...minutes(minute + 1, 4, () => 300),
    ]);
    expect(run(temps.slice(0, 10)).titles).toEqual([]);
    expect(run(temps).titles).toEqual([UNREAD]);
  });
});

describe("name stems", () => {
  test("lose the random parts at the end of a name", () => {
    expect(stem("minsky-test-state-Ab3dEf")).toBe(LEAK);
    expect(stem("mt3355-state-1766452987123-88213")).toBe("mt3355-state");
    expect(stem("cdk8s.outdir.Xy12zz")).toBe("cdk8s.outdir");
    expect(stem(".tmpAbCdEf")).toBe(".tmpAbCdEf");
    expect(stem("com.apple.launchd")).toBe("com.apple.launchd");
    expect(stem(`a\nb ${"x".repeat(80)}`)).toHaveLength(40);
    expect(stem("a\nb c")).toBe("a?b?c");
  });
});

describe("the Mac job", () => {
  const CLUSTER = "/private/cluster";
  test("looks every minute and is installed with the others", () => {
    const { everySeconds, program, label } = diskAlarmJob({
      home: CLUSTER,
      profile: "local-minsky",
    });
    expect(label).toBe("dev.minsky.disk-alarm");
    expect(everySeconds).toBe(60);
    expect(program.slice(-2)).toEqual(["look", CLUSTER]);
    expect(program.at(-3)).toEndWith("/disk-alarm.ts");
    expect(JOBS).toContain(diskAlarmJob);
  });

  test("a rehearsal never reaches the phone", () => {
    const job = diskAlarmJob({ home: CLUSTER, profile: "minsky-rehearsal" });
    expect(job.program.slice(-2)).toEqual(["--stand-in", `${CLUSTER}/logs/phone-stand-in.jsonl`]);
  });
});

const home = mkdtempSync(join(tmpdir(), "disk-alarm-test-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const lines = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("a real folder that fills", () => {
  const folder = join(home, "temp");
  const fill = (name: string, bytes: number) => {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, "data"), Buffer.alloc(bytes, 1));
  };
  fill("leak-fixture-Ab3dEf", 2 * MIB);
  fill("leak-fixture-Zx9qRt", 1 * MIB);
  fill("other-7", 64 * 1024);
  const limits: Limits = { floor: 0, fall: Infinity, tempGrowth: 2 * MIB };
  const standIn = join(home, "phone.jsonl");
  const options = { standIn, temp: folder, volume: home, limits };

  test("one message arrives in the stand-in file, with the folder's name stem", async () => {
    for (let looks = 0; looks < 3; looks++) await look(home, options);
    const messages = lines(standIn);
    expect(messages).toHaveLength(1);
    expect(messages[0].title).toBe(TEMP);
    expect(messages[0].message).toContain(
      "in 3 entries, most of it in leak-fixture (3 MiB), other"
    );
    const [reading] = lines(join(home, "alarm", "disk-readings.jsonl"));
    expect(reading.temp).toMatchObject({ entries: 3, born: 3 });
    expect(reading.free).toBeGreaterThan(0);
  });

  test("only entries of the last hour count, and the reading has a time limit", async () => {
    expect(await readTemp(folder, Date.now() + 2 * HOUR)).toMatchObject({ born: 0, bytes: 0 });
    await expect(readTemp(folder, Date.now(), 0)).rejects.toThrow("took longer than 0 s");
  });

  test("an entry that is gone is left out, and any other error fails the reading", async () => {
    const failing = (code: string) => () => {
      throw Object.assign(Error(`${code}: lstat`), { code });
    };
    const now = Date.now();
    expect(await readTemp(folder, now, 30_000, failing("ENOENT"))).toMatchObject({ born: 0 });
    await expect(readTemp(folder, now, 30_000, failing("EIO"))).rejects.toThrow(
      /^The entry (leak-fixture|other) could not be dated: EIO/
    );
  });

  test("a folder that cannot be read is logged as failed and sends nothing", async () => {
    const other = join(home, "second");
    const silent = join(home, "silent.jsonl");
    await look(other, { ...options, standIn: silent, temp: join(home, "missing") });
    const [reading] = lines(join(other, "alarm", "disk-readings.jsonl"));
    expect(reading.failed.temp).toContain("ENOENT");
    expect(reading.temp).toBeUndefined();
    expect(() => statSync(silent)).toThrow();
    expect(lines(join(other, "alarm", "disk.json"))[0]).toMatchObject({ told: {} });
  });
});

describe("the log of readings", () => {
  test("never grows beyond its limit", async () => {
    const file = join(home, "readings.jsonl");
    const sizes: number[] = [];
    for (let minute = 0; minute < 200; minute++) {
      await log(file, { at: at(minute), free: 300 * GIB }, 2000);
      sizes.push(statSync(file).size);
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2000);
    const kept = lines(file);
    expect(kept.at(-1).at).toBe(at(199));
    expect(kept.length).toBeGreaterThan(10);
  });
});
