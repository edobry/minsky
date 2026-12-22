import { describe, expect, test } from "bun:test";
import type { ProcessRow, StartedCommand } from "@minsky/shared/process-tree";
import { claimPush, isPushRunning } from "./push-claims";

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
  ownerPid: OWNER_PID,
  command: COMMAND,
  token: "t",
  ...overrides,
});

/** Whether the marker counts while exactly `rows` are running. */
function isRunning(
  rows: ProcessRow[],
  overrides: Record<string, unknown> = {},
  { held = false, listable = true } = {}
): boolean {
  const deps = {
    pid: OWN_PID,
    readProcesses: () => (listable ? rows : null),
    exists: (id: number) => rows.some((entry) => (id < 0 ? entry.pgid === -id : entry.pid === id)),
  };
  return isPushRunning(marker(overrides), deps, () => held);
}

describe("whether a marker stands for a running push", () => {
  test("while its owner runs, also before the push has a process", () => {
    expect(isRunning([OWNER, PUSH])).toBe(true);
    expect(isRunning([OWNER], { command: undefined })).toBe(true);
  });

  test("while its push runs, after the owner was killed", () => {
    expect(isRunning([PUSH])).toBe(true);
    // Its first process has ended, one that it started has not.
    expect(isRunning([row(601, COMMAND.startedAtMs + 5_000, COMMAND.pid)])).toBe(true);
    expect(isRunning([PUSH], { ownerPid: null })).toBe(true);
  });

  test("not when both are gone", () => {
    expect(isRunning([])).toBe(false);
    expect(isRunning([], { ownerPid: null, command: undefined })).toBe(false);
  });

  test("not when their ids belong to later programs", () => {
    const later = STARTED_AT_MS + 10 * MINUTE;
    expect(isRunning([row(OWNER_PID, later), row(COMMAND.pid, later)])).toBe(false);
  });

  test("for this process, only while it holds the claim", () => {
    const own = [row(OWN_PID, STARTED_AT_MS - MINUTE)];
    const overrides = { ownerPid: OWN_PID, command: undefined };
    expect(isRunning(own, overrides, { held: true })).toBe(true);
    expect(isRunning(own, overrides, { held: false })).toBe(false);
  });

  test("when processes cannot be listed but the ids are in use", () => {
    expect(isRunning([OWNER], {}, { listable: false })).toBe(true);
    expect(isRunning([], {}, { listable: false })).toBe(false);
  });
});

describe("a clone that names no git directory", () => {
  test.each(["", ".git\n", new Error("not a git repository")])(
    "is pushed without a claim (%p)",
    async (answer) => {
      const request = { workdir: "/nowhere", remote: "origin", branch: "task/x", commit: "abc" };
      const result = await claimPush(request, {
        execAsync: async () => {
          if (answer instanceof Error) throw answer;
          return { stdout: answer };
        },
        readProcesses: () => [],
        exists: () => false,
        pid: OWN_PID,
        now: () => STARTED_AT_MS,
      });
      expect(result.claimed).toBe(true);
    }
  );
});
