import { describe, expect, test } from "bun:test";
import {
  createLaunchJobWatch,
  minskyJobLabels,
  parseSpawnType,
  readLaunchJobs,
  type LaunchJobReading,
} from "./launch-job-priority";

const NOW = "2026-12-22T19:20:39.000Z";

/** `launchctl list` on 2026-12-22 at 14:20, with two rows that are not Minsky's own jobs. */
const LISTING = [
  "PID\tStatus\tLabel",
  "24299\t0\tlocal.minsky.preview.tr1K9e.reading",
  "11377\t0\tMinsky Cockpit",
  "18707\t-15\tcom.minsky.android-install-page",
  "789\t-15\tcom.minsky.claude-bridge",
  "-\t0\tcom.minsky.codex-approval-watch",
  "39477\t0\tapplication.com.raycast.macos.603438473.603438481",
  "63959\t0\tapplication.com.minsky.cockpit-tray.409864450.409864453",
].join("\n");

const COCKPIT = "Minsky Cockpit";
const HELPERS = ["com.minsky.android-install-page", "com.minsky.claude-bridge"];

const DAEMON = "\tspawn type = daemon (3)\n";
const INTERACTIVE = "\tspawn type = interactive (4)\n";

function read(types: Record<string, string>, listing = LISTING): Promise<LaunchJobReading> {
  return readLaunchJobs({
    platform: "darwin",
    listJobs: async () => listing,
    spawnTypeLine: async (label) => types[label] ?? "",
    nowIso: () => NOW,
  });
}

describe("minskyJobLabels", () => {
  test("takes the running jobs that name Minsky, and not an app that was opened normally", () => {
    expect(minskyJobLabels(LISTING)).toEqual([COCKPIT, ...HELPERS]);
  });
});

describe("parseSpawnType", () => {
  test("reads the type and nothing else", () => {
    expect(parseSpawnType(DAEMON)).toBe("daemon");
    expect(parseSpawnType(INTERACTIVE)).toBe("interactive");
    expect(parseSpawnType("")).toBeNull();
  });
});

describe("readLaunchJobs", () => {
  test("reports the state of 2026-12-22 14:20: the app and both helpers slowed down", async () => {
    const all = Object.fromEntries([COCKPIT, ...HELPERS].map((label) => [label, DAEMON]));
    expect(await read(all)).toEqual({
      state: "slowed",
      slowed: [COCKPIT, ...HELPERS],
      checkedAt: NOW,
    });
  });

  test("no longer names the app after the correction of 14:27", async () => {
    const { slowed } = await read({
      [COCKPIT]: INTERACTIVE,
      [HELPERS[0] as string]: DAEMON,
      [HELPERS[1] as string]: DAEMON,
    });
    expect(slowed).toEqual(HELPERS);
  });

  test("a job that is slow on purpose is not reported", async () => {
    const reading = await read(
      { "local.minsky.capacity": "\tspawn type = background (5)\n" },
      "1\t0\tlocal.minsky.capacity"
    );
    expect(reading).toEqual({ state: "ok", slowed: [], checkedAt: NOW });
  });

  test("adaptive is reported: it runs as slowly as background, and nobody chooses that", async () => {
    const { slowed } = await read(
      { "com.minsky.x": "\tspawn type = adaptive (6)\n" },
      "1\t0\tcom.minsky.x"
    );
    expect(slowed).toEqual(["com.minsky.x"]);
  });

  test("jobs whose type cannot be read are not called fine", async () => {
    expect(await read({ [COCKPIT]: INTERACTIVE })).toMatchObject({ state: "not-checked" });
  });

  test("a slowed job is reported even when another one cannot be read", async () => {
    expect(await read({ [COCKPIT]: DAEMON })).toMatchObject({ state: "slowed", slowed: [COCKPIT] });
  });

  test("a listing that fails is not checked, and says nothing about the jobs", async () => {
    const reading = await readLaunchJobs({
      platform: "darwin",
      listJobs: async () => {
        throw new Error("launchctl timed out");
      },
      nowIso: () => NOW,
    });
    expect(reading).toEqual({ state: "not-checked", slowed: [], checkedAt: NOW });
  });

  test("asks nothing on other systems", async () => {
    const reading = await readLaunchJobs({
      platform: "linux",
      listJobs: async () => {
        throw new Error("must not run");
      },
      nowIso: () => NOW,
    });
    expect(reading.state).toBe("not-applicable");
  });
});

describe("createLaunchJobWatch", () => {
  const slowed: LaunchJobReading = { state: "slowed", slowed: [COCKPIT], checkedAt: NOW };

  function watchAt() {
    const clock = { ms: 1_000_000 };
    const reads: number[] = [];
    let finish: Array<(reading: LaunchJobReading) => void> = [];
    const watch = createLaunchJobWatch({
      nowMs: () => clock.ms,
      read: () => {
        reads.push(clock.ms);
        return new Promise((resolve) => finish.push(resolve));
      },
    });
    const answer = async () => {
      for (const resolve of finish) resolve(slowed);
      finish = [];
      await Promise.resolve();
      await Promise.resolve();
    };
    return { clock, reads, watch, answer };
  }

  test("answers at once with what it knows, and starts a check", async () => {
    const { reads, watch, answer } = watchAt();
    expect(watch.current().state).toBe("not-checked");
    expect(reads).toHaveLength(1);
    await answer();
    expect(watch.current()).toEqual(slowed);
  });

  test("checks at most once a minute, however often it is asked", async () => {
    const { clock, reads, watch, answer } = watchAt();
    watch.current();
    watch.current();
    await answer();
    clock.ms += 59_000;
    watch.current();
    expect(reads).toHaveLength(1);
    clock.ms += 1_000;
    watch.current();
    expect(reads).toHaveLength(2);
  });
});
