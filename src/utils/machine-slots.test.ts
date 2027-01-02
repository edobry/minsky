/**
 * The places that all processes of this machine share.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is a lock of the operating system on real files, between real processes. Each test has its own mkdtemp folder, so no fixed path is shared. */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir, userInfo } from "os";
import { join } from "path";
import {
  describeSlotWait,
  machineTypecheckPlaces,
  machineLintPlaces,
  runInLintPlace,
  POLL_MS,
  takeMachineSlot,
  takeMachineSlotSync,
  type SlotClock,
  type SlotHold,
} from "./machine-slots";

const HOLDER = join(import.meta.dir, "machine-slots-holder.fixture.ts");

const folders: string[] = [];
const holds: SlotHold[] = [];
const started: Holder[] = [];

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "machine-slots-"));
  folders.push(dir);
  return dir;
}

afterEach(async () => {
  for (const hold of holds.splice(0)) hold.release();
  for (const holder of started.splice(0)) {
    holder.process.kill("SIGKILL");
    await holder.process.exited;
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface HolderEvent {
  event: "waiting" | "start" | "end";
  held?: boolean;
  waitedMs?: number;
}

/** A real process that wants a place, and its events as they come. */
class Holder {
  readonly process: Bun.Subprocess<"pipe", "pipe", "inherit">;
  private readonly lines: ReadableStreamDefaultReader<Uint8Array>;
  private text = "";

  constructor(dir: string, limit: number, mode = "async") {
    this.process = Bun.spawn(["bun", HOLDER, dir, String(limit), mode], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    this.lines = this.process.stdout.getReader();
    started.push(this);
  }

  /** The next event. Waits for the event itself, however long the process takes. */
  async next(): Promise<HolderEvent> {
    while (!this.text.includes("\n")) {
      const { done, value } = await this.lines.read();
      if (done) throw new Error(`the holder ended without another event: ${this.text}`);
      this.text += new TextDecoder().decode(value);
    }
    const end = this.text.indexOf("\n");
    const line = this.text.slice(0, end);
    this.text = this.text.slice(end + 1);
    return JSON.parse(line) as HolderEvent;
  }

  async end(): Promise<void> {
    this.process.stdin.write("end\n");
    await this.process.stdin.end();
    expect(await this.next()).toEqual({ event: "end" });
    await this.process.exited;
  }
}

/** A clock that only sleeping moves. */
function fakeClock(onSleep?: (now: number) => void): SlotClock & { at: number } {
  const clock = {
    at: 0,
    now: () => clock.at,
    sleep: async (ms: number) => {
      clock.at += ms;
      onSleep?.(clock.at);
    },
  };
  return clock;
}

async function take(dir: string, defaultLimit: number, clock?: SlotClock): Promise<SlotHold> {
  const hold = await takeMachineSlot({ dir, defaultLimit, waitUntil: 5000, clock });
  holds.push(hold);
  return hold;
}

describe("between real processes", () => {
  test("three want a place of two: two run, the third starts when one ends", async () => {
    const dir = folder();
    const all = [new Holder(dir, 2), new Holder(dir, 2), new Holder(dir, 2)];

    const first = await Promise.all(all.map((holder) => holder.next()));
    const running = all.filter((_, i) => first[i]?.event === "start");
    const [waiting] = all.filter((_, i) => first[i]?.event === "waiting");
    expect(first.map(({ event }) => event).sort()).toEqual(["start", "start", "waiting"]);
    expect(first.filter(({ event }) => event === "start").every(({ held }) => held)).toBe(true);

    await running[0]?.end();

    const then = await waiting?.next();
    expect(then).toMatchObject({ event: "start", held: true });
    expect(then?.waitedMs).toBeGreaterThan(0);
  });

  test.each([false, true])(
    "a waiting merge keeps priority until it exits (ordinary probe in progress: %s)",
    async (collide) => {
      const dir = folder();
      const first = await take(dir, 1);
      // Pause the ordinary probe while the separate merge enters its first sleep.
      const probeDb = new Database(join(dir, "merge-priority.db"), { create: true });
      let merge: Holder;
      try {
        if (collide) probeDb.run("BEGIN EXCLUSIVE");
        merge = new Holder(dir, 1, "waiting-merge");
        expect(await merge.next()).toEqual({ event: "waiting" });
      } finally {
        probeDb.close();
      }
      first.release();

      const probe = () =>
        takeMachineSlotSync({ dir, defaultLimit: 1, lint: "ordinary", waitUntil: 0 });
      const before = probe();
      before.release();
      expect(before.without).toBe("wait-limit");
      merge.process.kill("SIGKILL");
      await merge.process.exited;
      const after = probe();
      after.release();
      expect(after.held).toBe(true);
    }
  );

  test.each(["sync", "async"])("a killed %s holder leaves its place free", async (mode) => {
    const dir = folder();
    const holder = new Holder(dir, 1, mode);
    expect(await holder.next()).toMatchObject({ event: "start", held: true });
    const next = new Holder(dir, 1);
    expect(await next.next()).toEqual({ event: "waiting" });

    holder.process.kill("SIGKILL");

    expect(await next.next()).toMatchObject({ event: "start", held: true });
  });
});

describe("takeMachineSlot", () => {
  test("hook and asynchronous callers compete for the same places and honor short deadlines", async () => {
    const dir = folder();
    const other = await take(dir, 1);
    let at = 0;
    const clock = {
      now: () => at,
      sleep: (ms: number) => {
        at += ms;
      },
    };
    const places = { dir, defaultLimit: 1 };
    const late = takeMachineSlotSync({ ...places, clock, waitUntil: 13 });
    holds.push(late);
    expect(late).toMatchObject({ held: false, without: "wait-limit", waitedMs: 13 });
    other.release();

    const hook = takeMachineSlotSync({ ...places, clock, waitUntil: 0 });
    holds.push(hook);
    expect(hook.held).toBe(true);
    expect((await take(dir, 1, fakeClock())).without).toBe("wait-limit");
    hook.release();
    expect((await take(dir, 1)).held).toBe(true);
  });

  test.each([0, 7])("a release %dms past the deadline cannot satisfy a retry", async (extra) => {
    const dir = folder();
    const other = await take(dir, 1);
    let at = 0;
    const waitUntil = 13;
    const clock = {
      now: () => at,
      sleep(ms: number) {
        at += ms + extra;
        other.release();
      },
    };

    const late = takeMachineSlotSync({ dir, defaultLimit: 1, waitUntil, clock });
    holds.push(late);
    expect(late).toMatchObject({
      held: false,
      without: "wait-limit",
      waitedMs: waitUntil + extra,
    });

    // A new caller, even with an expired deadline, always gets the initial attempt.
    const next = await takeMachineSlot({ dir, defaultLimit: 1, waitUntil: 0 });
    holds.push(next);
    expect(next.held).toBe(true);
  });

  test("an asynchronous oversleep also reports the deadline fallback", async () => {
    const dir = folder();
    const other = await take(dir, 1);
    const clock = fakeClock(() => {
      clock.at++;
      other.release();
    });
    const late = await takeMachineSlot({ dir, defaultLimit: 1, waitUntil: POLL_MS, clock });
    holds.push(late);

    expect(late).toMatchObject({ held: false, without: "wait-limit", waitedMs: POLL_MS + 1 });
  });

  test("one process takes a place for each of its checks", async () => {
    const dir = folder();
    const clock = fakeClock();

    expect((await take(dir, 2, clock)).held).toBe(true);
    expect((await take(dir, 2, clock)).held).toBe(true);
    expect(await take(dir, 2, clock)).toMatchObject({ held: false, without: "wait-limit" });
  });

  test("after the time limit for waiting the work runs without a place, and says so", async () => {
    const dir = folder();
    await take(dir, 1);
    const clock = fakeClock();

    const late = await take(dir, 1, clock);

    expect(late).toMatchObject({ held: false, without: "wait-limit", waitedMs: 5000, limit: 1 });
    expect(describeSlotWait(late)).toBe(
      "no place after waiting 5.0s (at most 1 type checks run at once on this machine), checking anyway"
    );
  });

  test("a place that is given back goes to the one that waits, with the time it waited", async () => {
    const dir = folder();
    const holder = await take(dir, 1);
    const clock = fakeClock((now) => {
      if (now === 8 * POLL_MS) holder.release();
    });

    const next = await take(dir, 1, clock);

    expect(next).toMatchObject({ held: true, waitedMs: 8 * POLL_MS });
    expect(describeSlotWait(next)).toStartWith("waited 2.0s for a place");
  });

  test("a place that was free at once is not worth a line", async () => {
    expect(describeSlotWait(await take(folder(), 2, fakeClock()))).toBeUndefined();
  });

  test("the limit file of the machine wins over the default, and 0 means no limit", async () => {
    const one = folder();
    writeFileSync(join(one, "limit"), "1\n");
    const clock = fakeClock();
    expect((await take(one, 2, clock)).held).toBe(true);
    expect((await take(one, 2, clock)).without).toBe("wait-limit");

    const none = folder();
    writeFileSync(join(none, "limit"), "0");
    expect(await take(none, 2, clock)).toMatchObject({ held: false, without: "not-limited" });
  });

  test("without a folder for the places nobody waits", async () => {
    const file = join(folder(), "a-file");
    writeFileSync(file, "");
    const clock = fakeClock();

    const hold = await take(join(file, "places"), 2, clock);

    expect(hold).toMatchObject({ held: false, without: "no-folder", waitedMs: 0 });
    expect(describeSlotWait(hold)).toBe(
      "the folder of this machine's places for type checks cannot be used, checking without a limit"
    );
  });

  test("a place file that cannot be locked is one place less, not the end of the limit", async () => {
    const dir = folder();
    mkdirSync(join(dir, "place-0.db"));
    const clock = fakeClock();

    expect((await take(dir, 2, clock)).held).toBe(true);
    expect((await take(dir, 2, clock)).without).toBe("wait-limit");
  });
});

describe("machineTypecheckPlaces", () => {
  test("is under the home folder of the user database, whatever HOME says", () => {
    const home = userInfo().homedir;
    const places = machineTypecheckPlaces({ HOME: "/an/isolated/home", TMPDIR: "/its/own/tmp" });

    expect(places?.dir).toBe(join(home, ".local/state/minsky/machine-slots/typecheck"));
    expect(places?.defaultLimit).toBe(2);
  });

  test("reports a missing account home separately from CI", async () => {
    const places = machineTypecheckPlaces({}, () => "");
    if (!places) throw new Error("Local checks must report unavailable places");
    expect(await takeMachineSlot({ ...places, waitUntil: 0 })).toMatchObject({
      held: false,
      without: "no-folder",
    });
  });

  test("limits nothing on CI", () => {
    expect(machineTypecheckPlaces({ CI: "true" })).toBeUndefined();
    expect(machineTypecheckPlaces({ CI: "1" })).toBeUndefined();
  });
});

describe("full-workspace lint", () => {
  test("uses a separate single place locally and bypasses it on CI", async () => {
    expect(machineLintPlaces({})).toEqual({
      dir: join(userInfo().homedir, ".local/state/minsky/machine-slots/lint"),
      defaultLimit: 1,
    });
    expect(machineLintPlaces({ CI: "true" })).toBeUndefined();
    expect(machineLintPlaces({ CI: "1" })).toBeUndefined();
    expect(await runInLintPlace(undefined, async () => 7)).toEqual({
      result: 7,
      waitedForPlaceMs: 0,
    });
  });

  test("reports an unavailable home even when the lookup throws", async () => {
    for (const home of [
      () => "",
      () => {
        throw new Error("no such user");
      },
    ]) {
      const places = machineLintPlaces({}, home);
      expect(await runInLintPlace(places, async () => 1)).toEqual({
        result: 1,
        waitedForPlaceMs: 0,
        ranWithoutPlace: "no-folder",
      });
    }
  });

  test("waits for the holder, excludes a third job, and releases on return", async () => {
    const places = { dir: folder(), defaultLimit: 1 };
    const first = await take(places.dir, 1);
    const clock = fakeClock(() => first.release());
    const run = await runInLintPlace(
      places,
      async () => {
        const other = await takeMachineSlot({ ...places, waitUntil: 0, clock });
        expect(other.without).toBe("wait-limit");
        return 1;
      },
      clock
    );
    expect(run).toEqual({ result: 1, waitedForPlaceMs: POLL_MS });
    expect((await take(places.dir, 1)).held).toBe(true);
  });

  test("releases a place on runner failure", async () => {
    const places = { dir: folder(), defaultLimit: 1 };
    await expect(
      runInLintPlace(places, async () => {
        throw new Error("spawn failed");
      })
    ).rejects.toThrow("spawn failed");
    expect((await take(places.dir, 1)).held).toBe(true);
  });

  test("reports exhaustion and preserves the lint verdict", async () => {
    const dir = folder();
    await take(dir, 1);
    const run = await runInLintPlace({ dir, defaultLimit: 1 }, async () => 2, fakeClock());
    expect(run).toMatchObject({
      result: 2,
      waitedForPlaceMs: 300_000,
      ranWithoutPlace: "wait-limit",
    });
  });
});
