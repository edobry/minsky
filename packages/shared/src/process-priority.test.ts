import { describe, expect, test } from "bun:test";
import {
  assessPriority,
  describeLowPriority,
  parsePriorities,
  readProcessPriority,
  readProcessPrioritySync,
  reportPriority,
  type PriorityReading,
} from "./process-priority";

const CHECKED_AT = "2026-12-22T19:20:39.000Z";
const SERVICE_PID = 28651;
const COMMAND_PID = 34463;

/** What `ps -o pid=,pri=` prints for the service and for a command it just started. */
function listing(service: number, command: number): string {
  return `${SERVICE_PID}  ${service}\n${COMMAND_PID}  ${command}\n`;
}

function assess(service: number, command: number): PriorityReading | undefined {
  return assessPriority(parsePriorities(listing(service, command), SERVICE_PID), CHECKED_AT);
}

describe("assessPriority", () => {
  test("reports the state of 2026-12-22 14:20 as low: the server and its commands at 20", () => {
    expect(assess(20, 20)).toEqual({
      state: "low",
      ownPriority: 20,
      commandPriority: 20,
      normalPriority: 31,
      checkedAt: CHECKED_AT,
    });
  });

  test("reports background jobs (priority 4) as low", () => {
    expect(assess(4, 4)?.state).toBe("low");
  });

  test("reports the state after the correction as normal", () => {
    expect(assess(31, 31)?.state).toBe("normal");
    expect(assess(37, 31)?.state).toBe("normal");
  });

  test("a busy service at normal priority is not low, although macOS lowers its own value", () => {
    expect(assess(27, 31)?.state).toBe("normal");
  });
});

describe("parsePriorities", () => {
  test("gives nothing when either process is missing, so half an answer is no verdict", () => {
    expect(parsePriorities(`${SERVICE_PID}  20\n`, SERVICE_PID)).toBeUndefined();
    expect(parsePriorities(`${COMMAND_PID}  20\n`, SERVICE_PID)).toBeUndefined();
    expect(parsePriorities("", SERVICE_PID)).toBeUndefined();
    expect(assessPriority(undefined, CHECKED_AT)).toBeUndefined();
  });
});

describe("reading the priority", () => {
  test("asks for the service's own process and gives the assessed reading", async () => {
    const asked: number[] = [];
    const reading = await readProcessPriority({
      platform: "darwin",
      pid: SERVICE_PID,
      list: async (pid) => {
        asked.push(pid);
        return listing(20, 20);
      },
      nowIso: CHECKED_AT,
    });
    expect(asked).toEqual([SERVICE_PID]);
    expect(reading?.state).toBe("low");
  });

  test("gives nothing, and asks nothing, on systems other than macOS", async () => {
    const list = () => {
      throw new Error("must not run");
    };
    expect(await readProcessPriority({ platform: "linux", list })).toBeUndefined();
    expect(readProcessPrioritySync({ platform: "linux", list })).toBeUndefined();
  });

  test("a failed listing is an unknown priority, not an error and not normal", async () => {
    const fail = () => {
      throw new Error("ps timed out");
    };
    expect(await readProcessPriority({ platform: "darwin", list: fail })).toBeUndefined();
    expect(readProcessPrioritySync({ platform: "darwin", list: fail })).toBeUndefined();
  });
});

describe("describeLowPriority", () => {
  test("names both numbers, the effect and the usual cause", () => {
    const reading = assess(20, 20);
    if (!reading) throw new Error("expected a reading");
    const text = describeLowPriority(reading);
    expect(text).toContain("priority 20");
    expect(text).toContain("normal programs have 31");
    expect(text).toContain("ProcessType");
  });
});

describe("reportPriority", () => {
  test("adds the explanation only when there is something to explain", () => {
    const low = assess(20, 20);
    const normal = assess(31, 31);
    if (!low || !normal) throw new Error("expected readings");
    expect(reportPriority(low).hint).toBe(describeLowPriority(low));
    expect(reportPriority(normal)).toEqual(normal);
  });
});
