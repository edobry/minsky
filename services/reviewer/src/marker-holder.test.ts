import { describe, expect, test } from "bun:test";
import {
  currentHolder,
  holderState,
  holderStates,
  type HolderProbe,
  type MarkerHolder,
} from "./marker-holder";

const ME: MarkerHolder = { place: "here", pid: 100, startedAt: 1_000_000 };
const OTHER: MarkerHolder = { place: "here", pid: 200, startedAt: 500_000 };

/** A system on which only `running` exists, started at `startedAt`. */
function systemWith(running: number, startedAt: number | null): HolderProbe {
  return {
    liveness: (pid) => (pid === running ? "alive" : "dead"),
    startedAt: (pid) => (pid === running ? startedAt : null),
  };
}

const NOTHING_RUNS = systemWith(-1, null);

describe("holderState", () => {
  test("a process that no longer exists has ended", () => {
    expect(holderState(OTHER, ME, NOTHING_RUNS)).toBe("ended");
  });

  test("a running process with the recorded start time is the holder", () => {
    expect(holderState(OTHER, ME, systemWith(200, 501_000))).toBe("other_process");
  });

  test("a running process that started at another time reuses the id of an ended one", () => {
    expect(holderState(OTHER, ME, systemWith(200, 900_000))).toBe("ended");
  });

  test("a running process whose start time is not known counts as the holder", () => {
    expect(holderState(OTHER, ME, systemWith(200, null))).toBe("other_process");
    const undated = { ...OTHER, startedAt: null };
    expect(holderState(undated, ME, systemWith(200, 900_000))).toBe("other_process");
  });

  test("this process is recognized without asking the system", () => {
    expect(holderState(ME, ME, NOTHING_RUNS)).toBe("this_process");
  });

  test("this process's id with another start time was an earlier process", () => {
    expect(holderState({ ...ME, startedAt: 10 }, ME, NOTHING_RUNS)).toBe("ended");
  });

  test("a process elsewhere is unknown, also when its id is free or taken here", () => {
    const elsewhere = { ...OTHER, place: "another container" };
    expect(holderState(elsewhere, ME, NOTHING_RUNS)).toBe("unknown");
    expect(holderState({ ...ME, place: "another container" }, ME, NOTHING_RUNS)).toBe("unknown");
  });

  test("a check that the system does not answer is unknown", () => {
    const silent: HolderProbe = { liveness: () => "unknown", startedAt: () => null };
    expect(holderState(OTHER, ME, silent)).toBe("unknown");
  });

  test("a row without a usable holder is unknown", () => {
    for (const recorded of [null, undefined, "200", {}, { place: "here" }, { pid: 200 }]) {
      expect(holderState(recorded, ME, NOTHING_RUNS)).toBe("unknown");
    }
  });
});

describe("the real system", () => {
  test("follows a child process from running to ended", async () => {
    const child = Bun.spawn(["sleep", "30"]);
    const started = { ...currentHolder(), pid: child.pid, startedAt: null };
    expect(holderState(started)).toBe("other_process");

    // Dated an hour back, the same running id belongs to someone else.
    expect(holderState({ ...started, startedAt: 3_600_000 })).toBe("ended");

    child.kill("SIGKILL");
    await child.exited;
    expect(holderState(started)).toBe("ended");
  });

  test("recognizes this process from what it writes into a marker", () => {
    const written = JSON.parse(JSON.stringify(currentHolder()));
    expect(written.startedAt).toBeNumber();
    expect(holderStates()(written)).toBe("this_process");
  });
});
