import { describe, expect, test } from "bun:test";
import type { ProcessRow, StartedCommand } from "@minsky/shared/process-tree";
import { claimPush, readPushStatus } from "./push-claims";

const OWN_PID = 10;
const OWNER_PID = 500;
const STARTED_AT = "2026-12-22T12:00:00.000Z";
const STARTED_AT_MS = Date.parse(STARTED_AT);
const COMMAND: StartedCommand = { pid: 600, startedAtMs: STARTED_AT_MS + 100, ownGroup: true };
const MINUTE = 60_000;

const row = (pid: number, startedAtMs: number, pgid = pid): ProcessRow => ({
  pid,
  ppid: 1,
  pgid,
  startedAtMs,
});
const OWNER = row(OWNER_PID, STARTED_AT_MS - 60 * MINUTE);
const PUSH = row(COMMAND.pid, COMMAND.startedAtMs);

const marker = (overrides: Record<string, unknown> = {}) => ({
  branch: "task/x",
  remote: "origin",
  commit: "abc",
  startedAt: STARTED_AT,
  limitAt: STARTED_AT,
  ownerPid: OWNER_PID,
  command: COMMAND,
  token: "t",
  ...overrides,
});

/** What the marker stands for while exactly `rows` are running. */
function statusWith(
  rows: ProcessRow[],
  overrides: Record<string, unknown> = {},
  { held = false, listable = true } = {}
): string {
  const deps = {
    pid: OWN_PID,
    readProcesses: () => (listable ? rows : null),
    exists: (id: number) => rows.some((entry) => (id < 0 ? entry.pgid === -id : entry.pid === id)),
  };
  return readPushStatus(marker(overrides), deps, () => held);
}

describe("what a marker stands for", () => {
  test("an owned push while its owner runs, also before the push has a process", () => {
    expect(statusWith([OWNER, PUSH])).toBe("owned");
    expect(statusWith([OWNER], { command: undefined })).toBe("owned");
  });

  test("a push on its own while only that runs", () => {
    expect(statusWith([PUSH])).toBe("alone");
    // Its first process has ended, one that it started has not.
    expect(statusWith([row(601, COMMAND.startedAtMs + 5_000, COMMAND.pid)])).toBe("alone");
    expect(statusWith([PUSH], { ownerPid: null })).toBe("alone");
    expect(statusWith([row(OWNER_PID, STARTED_AT_MS + 10 * MINUTE), PUSH])).toBe("alone");
  });

  test("nothing when both are gone", () => {
    expect(statusWith([])).toBe("ended");
    expect(statusWith([], { ownerPid: null, command: undefined })).toBe("ended");
  });

  test("nothing when their ids belong to later programs", () => {
    const later = STARTED_AT_MS + 10 * MINUTE;
    expect(statusWith([row(OWNER_PID, later), row(COMMAND.pid, later)])).toBe("ended");
  });

  test("for this process, an owned push only while it holds the claim", () => {
    const own = [row(OWN_PID, STARTED_AT_MS - MINUTE)];
    const overrides = { ownerPid: OWN_PID, command: undefined };
    expect(statusWith(own, overrides, { held: true })).toBe("owned");
    expect(statusWith(own, overrides, { held: false })).toBe("ended");
  });

  test("an owned push when the ids are in use but processes cannot be listed", () => {
    expect(statusWith([OWNER], {}, { listable: false })).toBe("owned");
    expect(statusWith([], {}, { listable: false })).toBe("ended");
  });
});

describe("a clone that names no git directory", () => {
  test.each(["", ".git\n", new Error("not a git repository")])(
    "is pushed without a claim (%p)",
    async (answer) => {
      const request = {
        workdir: "/nowhere",
        remote: "origin",
        branch: "task/x",
        commit: "abc",
        limitMs: MINUTE,
      };
      const result = await claimPush(request, {
        execAsync: async () => {
          if (answer instanceof Error) throw answer;
          return { stdout: answer };
        },
        readProcesses: () => [],
        exists: () => false,
        stopCommand: async () => [],
        pid: OWN_PID,
        now: () => STARTED_AT_MS,
      });
      expect(result.claimed).toBe(true);
    }
  );
});
