/**
 * GuardHealthTracker unit tests (mt#2812)
 *
 * Verifies:
 * - computeGuardHealthSummary's pure aggregation (streak/escalation math),
 *   mirroring the parallel implementation in
 *   .minsky/hooks/guard-health.ts (kept in sync manually, per that module's
 *   header comment on the cross-boundary duplication rationale).
 * - getSummary() reads a REAL on-disk JSONL log and aggregates correctly
 *   (round-trip against a temp fixture file).
 * - Fail-safe: a missing/unreadable log degrades to the zero-filled summary,
 *   never throws (mt#2812 acceptance test: "Tracker DB/log unavailable ->
 *   guards still run normally").
 *
 * Uses real filesystem operations against a temp directory — this tests the
 * tracker's actual on-disk read behavior, the same rationale
 * disconnect-tracker.test.ts documents for its own real-fs suites.
 */
/* eslint-disable custom/no-real-fs-in-tests */

import { describe, test, expect, afterEach } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  GuardHealthTracker,
  computeGuardHealthSummary,
  readFireLog,
  ATTENTION_STREAK_THRESHOLD,
  CRITICAL_STREAK_THRESHOLD,
  STREAK_RESET_GAP_MS,
  type GuardHealthEvent,
} from "./guard-health-tracker";

function makeTempLogPath(name: string): string {
  return path.join(os.tmpdir(), `mt2812-guard-health-tracker-test-${name}-${Date.now()}.jsonl`);
}

function makeEvent(overrides: Partial<GuardHealthEvent> & { timestamp: string }): GuardHealthEvent {
  return {
    guardName: "test-guard",
    event: "PreToolUse",
    kind: "error",
    message: "boom",
    ...overrides,
  };
}

function appendLine(logPath: string, event: GuardHealthEvent): void {
  fs.appendFileSync(logPath, `${JSON.stringify(event)}\n`);
}

const cleanupPaths: string[] = [];
afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (p && fs.existsSync(p)) fs.rmSync(p, { force: true });
  }
  GuardHealthTracker.resetForTest();
});

// ---------------------------------------------------------------------------
// computeGuardHealthSummary — pure aggregation
// ---------------------------------------------------------------------------

describe("standalone duplicate skip diagnostics", () => {
  test("counts failures per guard independently of which call received a warning", () => {
    const skipped = {
      timestamp: "2026-07-14T00:00:00.000Z",
      toolName: "mcp__minsky__tasks_create",
      guardName: "standalone-duplicate-matcher",
      kind: "check-skip" as const,
      event: "PreToolUse",
      message: "probe unavailable",
    };
    const unrelated = [
      { ...skipped, guardName: "other" },
      { ...skipped, toolName: "mcp__minsky__tasks_dispatch" },
      { ...skipped, event: "PostToolUse" },
      { ...skipped, kind: "error" as const },
      { ...skipped, sessionId: "other" },
      { ...skipped, sessionId: "same" },
    ];
    const summary = computeGuardHealthSummary([skipped, ...unrelated], new Date(skipped.timestamp));
    expect(summary.byGuard[skipped.guardName]?.failureCount24h).toBe(6);
    expect(summary.byGuard.other?.failureCount24h).toBe(1);
  });
});

describe("computeGuardHealthSummary", () => {
  test("no events -> escalation none", () => {
    const summary = computeGuardHealthSummary([]);
    expect(summary.escalation).toBe("none");
    expect(Object.keys(summary.byGuard).length).toBe(0);
  });

  test(`streak > ATTENTION_STREAK_THRESHOLD (${ATTENTION_STREAK_THRESHOLD}) -> attention`, () => {
    const now = new Date("2026-07-14T12:00:00.000Z");
    const summary = computeGuardHealthSummary(
      [
        makeEvent({ timestamp: "2026-07-14T10:00:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" }),
      ],
      now
    );
    expect(summary.byGuard["test-guard"]?.escalation).toBe("attention");
    expect(summary.escalation).toBe("attention");
  });

  test(`streak > CRITICAL_STREAK_THRESHOLD (${CRITICAL_STREAK_THRESHOLD}) -> critical (mt#2812 spec calibration)`, () => {
    const now = new Date("2026-07-14T12:00:00.000Z");
    const summary = computeGuardHealthSummary(
      [
        makeEvent({ timestamp: "2026-07-14T09:00:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T10:00:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" }),
      ],
      now
    );
    expect(summary.byGuard["test-guard"]?.consecutiveStreak).toBe(3);
    expect(summary.byGuard["test-guard"]?.escalation).toBe("critical");
    expect(summary.criticalGuards).toEqual(["test-guard"]);
    expect(summary.escalation).toBe("critical");
  });

  // mt#2814: a test-fixture guard name (e.g. mt#2812's own acceptance-test
  // events, guardName "throws") whose log entries stop updating must not pin
  // CRITICAL forever — the streak ages out once its last event is stale.
  test("a streak whose last event is older than STREAK_RESET_GAP_MS ages out to 0 (mt#2814)", () => {
    const now = new Date("2026-07-16T12:00:00.000Z");
    const staleCluster = now.getTime() - STREAK_RESET_GAP_MS - 60 * 60 * 1000; // 25h ago
    const summary = computeGuardHealthSummary(
      [
        makeEvent({ guardName: "throws", timestamp: new Date(staleCluster).toISOString() }),
        makeEvent({
          guardName: "throws",
          timestamp: new Date(staleCluster + 60_000).toISOString(),
        }),
        makeEvent({
          guardName: "throws",
          timestamp: new Date(staleCluster + 120_000).toISOString(),
        }),
      ],
      now
    );
    expect(summary.byGuard["throws"]?.consecutiveStreak).toBe(0);
    expect(summary.byGuard["throws"]?.escalation).toBe("none");
    expect(summary.criticalGuards).toEqual([]);
  });

  // mt#2969: an escalation quiet past STALE_ESCALATION_WINDOW_MS (but not yet
  // aged out) is flagged stale; escalation + streak unchanged. Mirrors the
  // hooks-side test in .minsky/hooks/guard-health.test.ts (kept in sync).
  test("a critical streak quiet past the freshness window (but < 24h) is flagged stale (mt#2969)", () => {
    const now = new Date("2026-07-14T13:00:00.000Z");
    const summary = computeGuardHealthSummary(
      [
        makeEvent({ timestamp: "2026-07-14T09:00:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T09:01:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T09:02:00.000Z" }),
      ],
      now
    );
    const entry = summary.byGuard["test-guard"];
    // last failure 09:02, now 13:00 -> 3h58m ago: past the 1h window, before the 24h age-out.
    expect(entry?.escalation).toBe("critical");
    expect(entry?.stale).toBe(true);
    expect(entry?.consecutiveStreak).toBe(3);
    expect(entry?.lastFailureAgeMs).toBe((3 * 60 + 58) * 60 * 1000);
  });

  test("a critical streak with a recent failure is NOT stale (mt#2969)", () => {
    const now = new Date("2026-07-14T09:30:00.000Z");
    const summary = computeGuardHealthSummary(
      [
        makeEvent({ timestamp: "2026-07-14T09:00:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T09:01:00.000Z" }),
        makeEvent({ timestamp: "2026-07-14T09:02:00.000Z" }),
      ],
      now
    );
    const entry = summary.byGuard["test-guard"];
    expect(entry?.escalation).toBe("critical");
    expect(entry?.stale).toBe(false);
    expect(entry?.lastFailureAgeMs).toBe(28 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// GuardHealthTracker — real on-disk read+aggregate
// ---------------------------------------------------------------------------

describe("GuardHealthTracker.getSummary (real fs)", () => {
  test("reads guard decisions in bounded blocks and keeps the latest valid time", () => {
    const logPath = makeTempLogPath("bounded");
    cleanupPaths.push(logPath);
    const guardName = "guard-Δ";
    const recent = "2026-07-14T11:30:00.000Z";
    const failure = makeEvent({ guardName, timestamp: "2026-07-14T11:00:00.000Z" });
    appendLine(logPath, failure);
    const record = (timestamp: string, guardOutcome = "decided") =>
      JSON.stringify({ guardName, timestamp, guardOutcome });
    const rows = [
      record(recent),
      record("not a date"),
      "bad data",
      record("2026-07-14T11:59:00.000Z", "crashed"),
      record("2026-07-14T11:58:00.000Z", "deadline-skipped"),
      record("2026-07-14T09:00:00.000Z"),
      '{"timestamp":"unfinished',
    ];
    let size = 0;
    const read = (block: Buffer, visit: (used: number) => void) => {
      size = block.length;
      // Split across every possible boundary, including inside the guard name.
      for (const byte of Buffer.from(rows.join("\n"))) {
        block[0] = byte;
        visit(1);
      }
    };
    const now = new Date("2026-07-14T12:00:00.000Z");
    const tracker = new GuardHealthTracker(logPath, read);
    expect(tracker.getSummary(now)).toEqual(
      computeGuardHealthSummary([failure], now, [{ guardName, timestamp: recent }])
    );
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(64 * 1024);
  });

  test("a valid decision still pending its newline cannot clear a critical streak", () => {
    const logPath = makeTempLogPath("pending-decision");
    cleanupPaths.push(logPath);
    const event = makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" });
    for (let i = 0; i < 3; i++) appendLine(logPath, event);
    const record = { ...event, timestamp: "2026-07-14T11:30:00.000Z", guardOutcome: "decided" };
    const decision = JSON.stringify(record);
    const now = new Date("2026-07-14T12:00:00.000Z");
    const summary = (end: string) =>
      new GuardHealthTracker(logPath, (block, visit) => {
        visit(block.write(decision));
        if (end) visit(block.write(end));
      }).getSummary(now);
    const pending = summary("");
    expect(pending.criticalGuards).toEqual(["test-guard"]);
    expect(pending.byGuard["test-guard"]?.lastCleanRunAt).toBeNull();
    expect(summary("\n").byGuard["test-guard"]?.lastCleanRunAt).toBe(record.timestamp);
  });

  test("the file reader discards a valid decision when the file shrinks during a read", () => {
    const logPath = makeTempLogPath("truncated-summary");
    const firePath = makeTempLogPath("truncated-fire");
    cleanupPaths.push(logPath, firePath);
    const event = makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" });
    for (let i = 0; i < 3; i++) appendLine(logPath, event);
    const decision = { ...event, timestamp: "2026-07-14T11:30:00.000Z", guardOutcome: "decided" };
    const line = `${JSON.stringify(decision)}\n`;
    fs.writeFileSync(firePath, line.repeat(2), { flag: "wx" });
    const now = new Date("2026-07-14T12:00:00.000Z");
    let visits = 0;
    const tracker = new GuardHealthTracker(logPath, (block, visit) => {
      readFireLog(
        block.subarray(0, Buffer.byteLength(line)),
        (used) => {
          visits++;
          visit(used);
          // The open file originally held two decisions. Cut off the second one.
          fs.truncateSync(firePath, used);
        },
        firePath
      );
    });
    const summary = tracker.getSummary(now);
    expect(visits).toBe(1);
    expect(fs.statSync(firePath).size).toBe(Buffer.byteLength(line));
    expect(summary.criticalGuards).toEqual(["test-guard"]);
    expect(summary.byGuard["test-guard"]?.lastCleanRunAt).toBeNull();
  });

  test("a failed fire-log read discards even a complete early recovery", () => {
    const logPath = makeTempLogPath("short-read");
    cleanupPaths.push(logPath);
    const event = makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" });
    for (let i = 0; i < 3; i++) appendLine(logPath, event);
    let reached = false;
    const tracker = new GuardHealthTracker(logPath, (block, visit) => {
      const record = { ...event, timestamp: "2026-07-14T11:30:00.000Z", guardOutcome: "decided" };
      visit(block.write(`${JSON.stringify(record)}\n`));
      reached = true;
      throw new Error("short read");
    });
    const summary = tracker.getSummary(new Date("2026-07-14T12:00:00.000Z"));
    expect(reached).toBe(true);
    expect(summary.criticalGuards).toEqual(["test-guard"]);
    expect(summary.byGuard["test-guard"]?.lastCleanRunAt).toBeNull();
  });

  test("an unterminated fire record cannot grow with the log or clear a failure", () => {
    const logPath = makeTempLogPath("oversize");
    cleanupPaths.push(logPath);
    const event = makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" });
    for (let i = 0; i < 3; i++) appendLine(logPath, event);
    let bytes = 0;
    const tracker = new GuardHealthTracker(logPath, (block, visit) => {
      const decision = { ...event, timestamp: "2026-07-14T11:30:00.000Z", guardOutcome: "decided" };
      visit(block.write(`${JSON.stringify(decision)}\n`));
      block.fill(0x78);
      while (bytes < 2 * 1024 * 1024) {
        bytes += block.length;
        visit(block.length);
      }
    });
    const summary = tracker.getSummary(new Date("2026-07-14T12:00:00.000Z"));
    expect(bytes).toBeGreaterThan(1024 * 1024);
    expect(bytes).toBeLessThanOrEqual(1024 * 1024 + 64 * 1024);
    expect(summary.criticalGuards).toEqual(["test-guard"]);
    expect(summary.byGuard["test-guard"]?.lastCleanRunAt).toBeNull();
  });

  test("reads a real JSONL fixture file and aggregates to critical after 3 consecutive errors", () => {
    const logPath = makeTempLogPath("critical");
    cleanupPaths.push(logPath);
    appendLine(logPath, makeEvent({ timestamp: "2026-07-14T09:00:00.000Z" }));
    appendLine(logPath, makeEvent({ timestamp: "2026-07-14T10:00:00.000Z" }));
    appendLine(logPath, makeEvent({ timestamp: "2026-07-14T11:00:00.000Z" }));

    const tracker = GuardHealthTracker.resetForTest(logPath);
    const summary = tracker.getSummary(new Date("2026-07-14T12:00:00.000Z"));
    expect(summary.escalation).toBe("critical");
    expect(summary.criticalGuards).toEqual(["test-guard"]);
  });

  test("skips malformed lines in the real file without throwing", () => {
    const logPath = makeTempLogPath("malformed");
    cleanupPaths.push(logPath);
    fs.appendFileSync(
      logPath,
      `${JSON.stringify(makeEvent({ timestamp: "2026-07-14T10:00:00.000Z" }))}\nnot json\n`
    );
    const tracker = GuardHealthTracker.resetForTest(logPath);
    const summary = tracker.getSummary(new Date("2026-07-14T12:00:00.000Z"));
    expect(summary.byGuard["test-guard"]?.consecutiveStreak).toBe(1);
  });

  test("rejects an event with an unrecognized causeClass value (mt#3072 reviewer finding)", () => {
    const logPath = makeTempLogPath("bad-cause-class");
    cleanupPaths.push(logPath);
    appendLine(
      logPath,
      makeEvent({
        timestamp: "2026-07-14T10:00:00.000Z",
        kind: "check-skip",
        causeClass: "not-a-real-value" as unknown as "infra",
      })
    );
    appendLine(
      logPath,
      makeEvent({ timestamp: "2026-07-14T11:00:00.000Z", kind: "check-skip", causeClass: "infra" })
    );
    const tracker = GuardHealthTracker.resetForTest(logPath);
    const summary = tracker.getSummary(new Date("2026-07-14T12:00:00.000Z"));
    // Only the second (valid) event counted -- streak of 1, not 2.
    expect(summary.byGuard["test-guard"]?.consecutiveStreak).toBe(1);
    expect(summary.byGuard["test-guard"]?.lastEvent?.causeClass).toBe("infra");
  });

  test("missing log file -> zero-filled summary (tracker/log unavailable, mt#2812 acceptance test)", () => {
    const logPath = makeTempLogPath("missing");
    // Deliberately never created — exercise the missing-file path.
    const tracker = GuardHealthTracker.resetForTest(logPath);
    expect(() => tracker.getSummary()).not.toThrow();
    const summary = tracker.getSummary();
    expect(summary).toEqual({
      byGuard: {},
      criticalGuards: [],
      attentionGuards: [],
      escalation: "none",
    });
  });

  test("getInstance() returns a stable singleton", () => {
    const a = GuardHealthTracker.getInstance();
    const b = GuardHealthTracker.getInstance();
    expect(a).toBe(b);
  });
});
