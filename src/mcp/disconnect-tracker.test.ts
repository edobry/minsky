/**
 * DisconnectTracker unit tests (mt#1645 + mt#1682 + mt#1705)
 *
 * Verifies:
 * - record* methods emit correctly shaped events (including uptimeMs)
 * - getSummary() computes count24h, byServer, byKind, byCause, byRole, escalation correctly
 * - Escalation filter excludes server-initiated causes, short-lived probes, and helper sessions
 * - Process-role classification: 0 tool calls → "helper", 1+ calls → "main_session"
 * - Helper sessions are excluded from escalation regardless of uptime (mt#1705)
 * - Legacy events without processRole are counted in the explicit "legacy"
 *   bucket of byRole; the escalation predicate still treats them as eligible
 *   (conservative). mt#1705 R1: this surfaces migration progress to operators.
 * - Append-only JSONL persistence — events durably hit disk before return
 * - Format migration — legacy single-array JSON is loadable
 * - Process-lifecycle markers (process_start) are recorded with PID
 *
 * The persistence-roundtrip and persist-race suites intentionally use real
 * filesystem operations because they test the persistence layer's actual
 * on-disk behavior. An in-memory mock of `fs` would not catch the persist-
 * race-with-process-death bug that motivated the append-only switch
 * (mt#1682). The custom/no-real-fs-in-tests rule is disabled file-wide for
 * this reason.
 */
/* eslint-disable custom/no-real-fs-in-tests */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DisconnectTracker,
  STDIO_SESSION_KEY,
  type McpDisconnectEvent,
} from "./disconnect-tracker";
// mt#4499: the set and predicate moved out of the tracker into this
// dependency-free module so the cockpit widget could import them too.
import {
  SERVER_INITIATED_CAUSES,
  isEscalationEligible,
  SHORT_LIVED_THRESHOLD_MS,
} from "./disconnect-escalation";
import { isEscalationEligible as widgetIsEscalationEligible } from "../cockpit/widgets/s3-gauges";
import { listSegmentPaths, segmentPathFor } from "./disconnect-log-segments";

const SHAPE_TEST_LABEL = "emits event with correct shape";

function shiftEventTimestamp(event: McpDisconnectEvent, msAgo: number): McpDisconnectEvent {
  const pastMs = new Date(event.timestamp).getTime() - msAgo;
  return {
    ...event,
    timestamp: new Date(pastMs).toISOString(),
  };
}

function setTrackerEvents(tracker: DisconnectTracker, events: McpDisconnectEvent[]): void {
  (tracker as unknown as { events: McpDisconnectEvent[] }).events = [...events];
}

/**
 * A fixture path inside its OWN temp directory (mt#4631).
 *
 * The previous form keyed uniqueness on `Date.now()` — MILLISECOND resolution,
 * against tests that finish in well under a millisecond — so two `beforeEach`
 * calls in one process could hand out the same path. That was harmless while a
 * tracker owned exactly one file, and stopped being harmless when mt#4495
 * taught the loader to discover a segment CORPUS by `readdirSync`ing the active
 * file's directory: from then on a neighbour's leftover `<base>-YYYY-MM`
 * sibling was in the next tracker's corpus, and the `afterEach` unlink — which
 * removes the active file only — never touched it. Measured before this fix:
 * 116 such siblings accumulated in `os.tmpdir()`.
 *
 * `mkdtempSync` is unique BY CONSTRUCTION — the OS guarantees it, not the clock
 * — and a directory per test makes `readdirSync`-based discovery isolated
 * structurally rather than by naming. Callers remove the whole directory (see
 * `removeTempDirOf`), so a segment cannot outlive the test that created it.
 */
/** Shared by the minting site and the teardown guard, so the two cannot drift. */
const TEMP_DIR_PREFIX = "disconnect-tracker-test-";

function makeTempPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_DIR_PREFIX}${name}-`));
  return path.join(dir, `${name}.json`);
}

/**
 * Tear down the whole directory `makeTempPath` created, not just the active
 * file. Unlinking the active path alone is what leaked the segment siblings.
 *
 * The prefix check guards the RECURSIVE delete (PR #3386 R1): this only ever
 * removes a directory `makeTempPath` minted. A `tmpPath` arriving from anywhere
 * else would otherwise take its whole parent directory with it, and `force:
 * true` would not even report the mistake.
 */
function removeTempDirOf(tmpPath: string): void {
  const dir = path.dirname(tmpPath);
  if (!path.basename(dir).startsWith(TEMP_DIR_PREFIX)) {
    throw new Error(`refusing to recursively remove an unexpected directory: ${dir}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

describe("DisconnectTracker", () => {
  let tracker: DisconnectTracker;

  beforeEach(() => {
    tracker = DisconnectTracker.resetForTest("test-server", "");
  });

  // -------------------------------------------------------------------------
  // Event shape
  // -------------------------------------------------------------------------

  describe("recordDisconnect", () => {
    test(SHAPE_TEST_LABEL, () => {
      const before = new Date();
      const event = tracker.recordDisconnect("stdin_close");
      const after = new Date();

      expect(event.serverName).toBe("test-server");
      expect(event.kind).toBe("disconnect");
      expect(event.cause).toBe("stdin_close");
      expect(event.error).toBeUndefined();
      expect(typeof event.uptimeMs).toBe("number");

      const ts = new Date(event.timestamp);
      expect(ts >= before).toBe(true);
      expect(ts <= after).toBe(true);
    });

    test("includes error message when provided", () => {
      const event = tracker.recordDisconnect("transport_error", "EPIPE broken pipe");
      expect(event.error).toBe("EPIPE broken pipe");
    });

    test("uptimeMs reflects time since process start", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 10_000);
      const event = tracker.recordDisconnect("stdin_close");
      expect(event.uptimeMs).toBeGreaterThanOrEqual(10_000);
      expect(event.uptimeMs).toBeLessThan(11_000);
    });

    test("increments total session disconnect count", () => {
      expect(tracker.getSessionDisconnectCount()).toBe(0);
      tracker.recordDisconnect("stdin_close");
      expect(tracker.getSessionDisconnectCount()).toBe(1);
      tracker.recordDisconnect("unknown");
      expect(tracker.getSessionDisconnectCount()).toBe(2);
    });

    test("only escalation-eligible disconnects increment the eligible counter", () => {
      // Backdate start so any disconnect we record has uptimeMs > threshold.
      tracker.setProcessStartTimeForTest(Date.now() - 60_000);

      // server-initiated causes — never eligible
      tracker.recordDisconnect("staleness_exit");
      tracker.recordDisconnect("signal_sigterm");
      tracker.recordDisconnect("server_close");
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);

      // Harness-side cause with adequate uptime AND at least one tool call
      // (so processRole becomes "main_session") — eligible
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("stdin_close");
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(1);
    });

    test("short-lived disconnects are not eligible even for harness causes", () => {
      // Don't backdate — uptime will be ~0ms, well below threshold.
      tracker.recordDisconnect("stdin_close");
      tracker.recordDisconnect("unknown");
      expect(tracker.getSessionDisconnectCount()).toBe(2);
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);
    });
  });

  describe("recordDisconnect diagnostic-field sanitization (mt#2830 R1)", () => {
    const CRASH_CAUSE = "proxy_observed_crash" as const;

    test("stderrTail is hard-truncated to the max even when the caller passes a huge string", () => {
      const huge = "x".repeat(50_000);
      const event = tracker.recordDisconnect(CRASH_CAUSE, { stderrTail: huge });
      if (!event.stderrTail) throw new Error("Expected event.stderrTail to be defined");
      expect(event.stderrTail.length).toBeLessThanOrEqual(4000);
    });

    test("lastTransportEvent is hard-truncated to the max even when the caller passes a huge string", () => {
      const huge = "y".repeat(50_000);
      const event = tracker.recordDisconnect(CRASH_CAUSE, { lastTransportEvent: huge });
      if (!event.lastTransportEvent) {
        throw new Error("Expected event.lastTransportEvent to be defined");
      }
      expect(event.lastTransportEvent.length).toBeLessThanOrEqual(500);
    });

    test("errorMessage (pre-existing field, same risk class) is also hard-truncated", () => {
      const huge = "z".repeat(50_000);
      const event = tracker.recordDisconnect("transport_error", huge);
      if (!event.error) throw new Error("Expected event.error to be defined");
      expect(event.error.length).toBeLessThanOrEqual(2000);
    });

    test("credential-shaped content in stderrTail is redacted before persistence", () => {
      // A GitHub personal-access-token shape (ghp_ + 36 alphanumeric chars) —
      // one of the shapes credential-scrubber.ts matches.
      const fakeToken = `ghp_${"a".repeat(36)}`;
      const event = tracker.recordDisconnect(CRASH_CAUSE, {
        stderrTail: `FATAL: auth failed with token ${fakeToken}\n`,
      });
      if (!event.stderrTail) throw new Error("Expected event.stderrTail to be defined");
      expect(event.stderrTail).not.toContain(fakeToken);
      expect(event.stderrTail).toContain("[REDACTED:github-token:");
    });

    test("credential-shaped content in lastTransportEvent is redacted before persistence", () => {
      const fakeToken = `ghp_${"b".repeat(36)}`;
      const event = tracker.recordDisconnect(CRASH_CAUSE, {
        lastTransportEvent: `{"error":"token ${fakeToken} rejected"}`,
      });
      if (!event.lastTransportEvent) {
        throw new Error("Expected event.lastTransportEvent to be defined");
      }
      expect(event.lastTransportEvent).not.toContain(fakeToken);
    });

    test("a malformed exitCode (wrong type / non-finite) is dropped rather than persisted", () => {
      const event = tracker.recordDisconnect(CRASH_CAUSE, {
        // @ts-expect-error — deliberately passing a malformed shape to verify runtime validation
        exitCode: "not-a-number",
      });
      expect(event.exitCode).toBeUndefined();

      const eventNaN = tracker.recordDisconnect(CRASH_CAUSE, { exitCode: Number.NaN });
      expect(eventNaN.exitCode).toBeUndefined();
    });

    test("a valid exitCode (including 0 and null) is preserved", () => {
      const eventZero = tracker.recordDisconnect(CRASH_CAUSE, { exitCode: 0 });
      expect(eventZero.exitCode).toBe(0);

      const eventNull = tracker.recordDisconnect("signal_sigkill", { exitCode: null });
      expect(eventNull.exitCode).toBe(null);
    });

    test("a malformed signal (wrong type) is dropped; an overlong one is truncated", () => {
      const event = tracker.recordDisconnect(CRASH_CAUSE, {
        // @ts-expect-error — deliberately passing a malformed shape to verify runtime validation
        signal: 12345,
      });
      expect(event.signal).toBeUndefined();

      const overlong = "S".repeat(1000);
      const eventLong = tracker.recordDisconnect("signal_sigkill", { signal: overlong });
      if (!eventLong.signal) throw new Error("Expected eventLong.signal to be defined");
      expect(eventLong.signal.length).toBeLessThanOrEqual(32);
    });

    test("a valid signal (e.g. SIGKILL) is preserved verbatim", () => {
      const event = tracker.recordDisconnect("signal_sigkill", { signal: "SIGKILL" });
      expect(event.signal).toBe("SIGKILL");
    });
  });

  describe("recordReconnect", () => {
    test(SHAPE_TEST_LABEL, () => {
      const event = tracker.recordReconnect();
      expect(event.serverName).toBe("test-server");
      expect(event.kind).toBe("reconnect");
      // mt#4511: was "unknown", which put every reconnect in the same bucket as a
      // genuinely unclassified disconnect. Now the tautological kind-as-cause.
      expect(event.cause).toBe("reconnect");
      expect(event.error).toBeUndefined();
    });

    test("does not increment session disconnect counts", () => {
      tracker.recordReconnect();
      expect(tracker.getSessionDisconnectCount()).toBe(0);
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);
    });
  });

  describe("recordTransportError", () => {
    test(SHAPE_TEST_LABEL, () => {
      const event = tracker.recordTransportError("ECONNRESET");
      expect(event.serverName).toBe("test-server");
      expect(event.kind).toBe("transport_error");
      expect(event.cause).toBe("transport_error");
      expect(event.error).toBe("ECONNRESET");
      expect(typeof event.uptimeMs).toBe("number");
    });
  });

  describe("recordProcessStart", () => {
    test("records a process_start event with pid", () => {
      const event = tracker.recordProcessStart();
      expect(event.kind).toBe("process_start");
      expect(event.cause).toBe("process_start");
      expect(event.serverName).toBe("test-server");
      expect(event.pid).toBe(process.pid);
    });

    test("does not increment any disconnect counter", () => {
      tracker.recordProcessStart();
      expect(tracker.getSessionDisconnectCount()).toBe(0);
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // getSummary — cadence computation
  // -------------------------------------------------------------------------

  describe("getSummary", () => {
    test("returns zero counts when no events recorded", () => {
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(0);
      expect(summary.reconnects24h).toBe(0);
      expect(summary.byServer).toEqual({});
      expect(summary.byKind).toEqual({
        process_start: 0,
        disconnect: 0,
        reconnect: 0,
        transport_error: 0,
      });
      expect(summary.byCause).toEqual({});
      expect(summary.last).toBeNull();
      expect(summary.escalation).toBe("none");
    });

    test("counts disconnect and reconnect events in last 24h", () => {
      tracker.recordDisconnect("stdin_close");
      tracker.recordReconnect();
      tracker.recordDisconnect("unknown");

      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(2);
      expect(summary.reconnects24h).toBe(1);
    });

    test("excludes events older than 24h from count24h", () => {
      tracker.recordDisconnect("stdin_close");
      const events = [...tracker.getEvents()];
      const firstEvent = events[0];
      if (!firstEvent) throw new Error("Expected at least one event in tracker");
      const oldEvent = shiftEventTimestamp(firstEvent, 25 * 60 * 60 * 1000);
      setTrackerEvents(tracker, [oldEvent]);

      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(0);
    });

    test("byServer groups all event kinds", () => {
      tracker.recordDisconnect("stdin_close");
      tracker.recordReconnect();
      tracker.recordProcessStart();

      const summary = tracker.getSummary();
      expect(summary.byServer["test-server"]).toBe(3);
    });

    test("byKind counts each kind separately, including process_start", () => {
      tracker.recordProcessStart();
      tracker.recordDisconnect("stdin_close");
      tracker.recordDisconnect("unknown");
      tracker.recordReconnect();
      tracker.recordTransportError("err");

      const summary = tracker.getSummary();
      expect(summary.byKind.process_start).toBe(1);
      expect(summary.byKind.disconnect).toBe(2);
      expect(summary.byKind.reconnect).toBe(1);
      expect(summary.byKind.transport_error).toBe(1);
    });

    test("byCause distribution surfaces the cause mix", () => {
      tracker.recordDisconnect("stdin_close");
      tracker.recordDisconnect("staleness_exit");
      tracker.recordDisconnect("signal_sigterm");
      tracker.recordDisconnect("stdin_close");

      const summary = tracker.getSummary();
      expect(summary.byCause.stdin_close).toBe(2);
      expect(summary.byCause.staleness_exit).toBe(1);
      expect(summary.byCause.signal_sigterm).toBe(1);
    });

    // mt#4511: `byCause` used to accumulate over EVERY event kind, so reconnects —
    // whose cause defaulted to `unknown` — landed in the same bucket as genuinely
    // unclassified disconnects. On the live log that made 183 reconnects read as
    // unclassified disconnects, and the headline "two thirds of events are cause
    // unknown" was an artifact of the pooling rather than a fact about disconnects.
    test("byCause counts disconnect events only — reconnect volume cannot inflate it (mt#4511)", () => {
      tracker.recordDisconnect("unknown");
      tracker.recordProcessStart();
      for (let i = 0; i < 5; i++) {
        tracker.recordReconnect();
      }

      const summary = tracker.getSummary();
      // Exactly one disconnect was recorded, so the cause distribution has exactly
      // one entry — the 5 reconnects and the process_start are different populations.
      expect(summary.byCause).toEqual({ unknown: 1 });
      // The narrowing loses no information: byKind still carries the kind totals.
      expect(summary.byKind.reconnect).toBe(5);
      expect(summary.byKind.process_start).toBe(1);
    });

    test("a reconnect records the tautological `reconnect` cause, not `unknown` (mt#4511)", () => {
      const event = tracker.recordReconnect();
      expect(event.cause).toBe("reconnect");
    });

    test("last reflects the most recently recorded event", () => {
      tracker.recordDisconnect("stdin_close");
      const reconnect = tracker.recordReconnect();

      const summary = tracker.getSummary();
      expect(summary.last).not.toBeNull();
      const lastEvent = summary.last;
      if (!lastEvent) throw new Error("Expected summary.last to be defined");
      expect(lastEvent.kind).toBe("reconnect");
      expect(lastEvent.timestamp).toBe(reconnect.timestamp);
    });

    // -----------------------------------------------------------------------
    // Escalation thresholds — new semantics (mt#1682)
    // -----------------------------------------------------------------------

    test("escalation is 'none' when only short-lived disconnects accumulate", () => {
      // Five short-lived (uptime ~0) stdin_close — none eligible — no escalation
      for (let i = 0; i < 5; i++) tracker.recordDisconnect("stdin_close");
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(5);
      expect(summary.escalation).toBe("none");
    });

    test("escalation is 'none' when only server-initiated disconnects accumulate", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 60_000); // long-lived process
      tracker.recordDisconnect("staleness_exit");
      tracker.recordDisconnect("signal_sigterm");
      tracker.recordDisconnect("server_close");
      tracker.recordDisconnect("idle_timeout");
      tracker.recordDisconnect("staleness_exit");
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(5);
      expect(summary.escalation).toBe("none");
    });

    test("escalation is 'session' at 2 eligible session disconnects", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 60_000);
      // Simulate a main session (1+ tool calls) so both disconnects are eligible
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("stdin_close");
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("unknown");
      const summary = tracker.getSummary();
      expect(summary.escalation).toBe("session");
    });

    test("escalation is 'daily' at 4 eligible disconnects in 24h", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 60_000);
      // Simulate four main sessions (each with 1+ tool calls). Per the per-
      // session counter introduced in mt#1705 R1, the counter is evicted after
      // each recordDisconnect — so each "session" needs its own increment.
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("stdin_close");
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("unknown");
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("stdin_close");
      tracker.incrementToolCallCount();
      tracker.recordDisconnect("unknown");
      // Reset session count so we isolate the daily branch
      tracker.setSessionDisconnectCountForTest(1, 1);
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(4);
      expect(summary.escalation).toBe("daily");
    });

    test("uptime filtering: only disconnects with uptime >= 5s count toward escalation", () => {
      // Record 5 disconnects at increasing uptimes by manipulating processStartTime.
      // Per the per-session counter (mt#1705 R1), each disconnect evicts its
      // sessionKey entry — so increment before EACH recordDisconnect to make
      // all five disconnects classify as "main_session". Only the uptime filter
      // then discriminates.
      const now = Date.now();
      const uptimes = [100, 200, 300, 6_000, 7_000];
      for (const u of uptimes) {
        tracker.setProcessStartTimeForTest(now - u);
        tracker.incrementToolCallCount();
        tracker.recordDisconnect("stdin_close");
      }
      // count24h is total — all 5
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(5);
      // eligible — only the 6000ms and 7000ms ones
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(2);
      // 2 eligible > session-threshold (1), so escalation fires "session"
      expect(summary.escalation).toBe("session");
    });

    test("'daily' takes precedence over 'session' when both thresholds exceeded", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 60_000);
      // Simulate four main sessions (per-session counter evicted on each disconnect)
      for (let i = 0; i < 4; i++) {
        tracker.incrementToolCallCount();
        tracker.recordDisconnect("stdin_close");
      }
      const summary = tracker.getSummary();
      expect(summary.escalation).toBe("daily");
    });
  });

  // -------------------------------------------------------------------------
  // Process-role classification (mt#1705)
  // -------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Per-session uptime (mt#4511)
  //
  // `uptimeMs` was `now - processStartTime` for every disconnect. For stdio that is
  // right (one process == one session). For HTTP it is not: many short sessions live
  // inside one long-running daemon, so each one reported the DAEMON's age. Because
  // `isEscalationEligible` excludes short-lived harness probes via
  // `uptimeMs < SHORT_LIVED_THRESHOLD_MS`, that exclusion could never fire for an HTTP
  // session, and routine poll churn counted toward escalation. Measured on the live log
  // at 2026-08-25T00:58Z: zero of 56 unclassified disconnects had an uptime under 10
  // minutes — they were all reporting process age.
  // ---------------------------------------------------------------------------

  describe("per-session uptime (mt#4511)", () => {
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

    test("a short HTTP session in a long-lived process reports the SESSION's lifetime", () => {
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);
      tracker.noteSessionStart("http-session-1");

      const event = tracker.recordDisconnect("unknown", { sessionKey: "http-session-1" });

      // The daemon is 6h old; this session just opened. Pre-fix this read ~6h.
      expect(event.uptimeMs).toBeLessThan(SHORT_LIVED_THRESHOLD_MS);
    });

    test("that short HTTP session is NOT escalation-eligible", () => {
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);
      tracker.noteSessionStart("http-session-1");
      // Give it a tool call so processRole is "main_session" — this pins the test on
      // the UPTIME filter specifically. Without it, the helper-role exclusion would
      // make the assertion pass for an unrelated reason and the test would not
      // discriminate (mem#704).
      tracker.incrementToolCallCount("http-session-1");

      const event = tracker.recordDisconnect("unknown", { sessionKey: "http-session-1" });

      expect(event.processRole).toBe("main_session");
      expect(isEscalationEligible(event)).toBe(false);
      // Also assert through the tracker's own accounting — the production path.
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);
    });

    test("a genuinely long-lived HTTP session IS still escalation-eligible", () => {
      // Positive control: the fix must not simply exclude every HTTP session.
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);
      tracker.noteSessionStart("http-session-2");
      tracker.incrementToolCallCount("http-session-2");
      // Rewind this session's start well past the threshold.
      tracker.noteSessionStartForTest("http-session-2", Date.now() - 10 * 60 * 1000);

      const event = tracker.recordDisconnect("unknown", { sessionKey: "http-session-2" });

      expect(event.uptimeMs).toBeGreaterThan(SHORT_LIVED_THRESHOLD_MS);
      expect(isEscalationEligible(event)).toBe(true);
    });

    test("stdio is unaffected: with no session start recorded, uptime is process uptime", () => {
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);
      // No noteSessionStart — the stdio path never calls it.
      const event = tracker.recordDisconnect("stdin_close");

      expect(event.uptimeMs).toBeGreaterThanOrEqual(SIX_HOURS_MS);
    });

    // PR #3304 R1: the HTTP wiring stamps the session start BEFORE installing the
    // onclose hook, so even a session that closes at the first opportunity has a start
    // on file. Were the order reversed, this disconnect would find no entry and fall
    // back to process uptime — the defect this change removes, in the case hardest to
    // notice, since an immediately-closing session is the most likely to be a probe.
    test("a session that closes immediately still reports its own lifetime, not the process's", () => {
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);

      // Exactly the production order in server.ts: stamp, then wire, then the close
      // arrives with no work in between.
      tracker.noteSessionStart("http-immediate");
      const event = tracker.recordDisconnect("unknown", { sessionKey: "http-immediate" });

      expect(event.uptimeMs).toBeLessThan(SHORT_LIVED_THRESHOLD_MS);
      expect(isEscalationEligible(event)).toBe(false);
    });

    test("the session's start time is evicted at disconnect, like its tool-call count", () => {
      tracker.setProcessStartTimeForTest(Date.now() - SIX_HOURS_MS);
      tracker.noteSessionStart("http-session-3");
      tracker.recordDisconnect("unknown", { sessionKey: "http-session-3" });

      // A second disconnect on the same key finds no entry and falls back to process
      // uptime — proving the first one evicted it rather than leaking the map.
      const second = tracker.recordDisconnect("unknown", { sessionKey: "http-session-3" });
      expect(second.uptimeMs).toBeGreaterThanOrEqual(SIX_HOURS_MS);
    });
  });

  describe("processRole classification", () => {
    test("disconnect event has processRole 'helper' when no tool calls recorded", () => {
      // No incrementToolCallCount() — toolCallCount stays 0
      const event = tracker.recordDisconnect("stdin_close");
      expect(event.processRole).toBe("helper");
    });

    test("disconnect event has processRole 'main_session' after one or more tool calls", () => {
      tracker.incrementToolCallCount();
      const event = tracker.recordDisconnect("stdin_close");
      expect(event.processRole).toBe("main_session");
    });

    test("processRole is 'main_session' even after many tool calls", () => {
      for (let i = 0; i < 20; i++) tracker.incrementToolCallCount();
      const event = tracker.recordDisconnect("stdin_close");
      expect(event.processRole).toBe("main_session");
    });

    test("getToolCallCount returns current count", () => {
      expect(tracker.getToolCallCount()).toBe(0);
      tracker.incrementToolCallCount();
      expect(tracker.getToolCallCount()).toBe(1);
      tracker.incrementToolCallCount();
      expect(tracker.getToolCallCount()).toBe(2);
    });

    test("helper session is not escalation-eligible even with long uptime", () => {
      // Long uptime but no tool calls → helper → not eligible
      tracker.setProcessStartTimeForTest(Date.now() - 300_000); // 5 min
      const event = tracker.recordDisconnect("stdin_close");
      expect(event.processRole).toBe("helper");
      expect(tracker.getEligibleSessionDisconnectCount()).toBe(0);
    });

    test("helper session does not escalate even at 4+ disconnects in 24h", () => {
      tracker.setProcessStartTimeForTest(Date.now() - 300_000);
      // 4 disconnects, none with tool calls → all "helper" → no escalation
      for (let i = 0; i < 4; i++) tracker.recordDisconnect("stdin_close");
      const summary = tracker.getSummary();
      expect(summary.count24h).toBe(4);
      expect(summary.escalation).toBe("none");
    });

    test("legacy events without processRole are counted in byRole.legacy bucket", () => {
      // Inject a legacy event (no processRole) with long uptime and eligible cause.
      // mt#1705 R1: legacy events get an explicit `legacy` bucket in byRole (not
      // folded into main_session) so operators can see migration progress —
      // the legacy count should shrink toward 0 as new-format events saturate.
      // The escalation predicate still treats legacy events as eligible
      // (conservative); only the aggregate breakdown changes.
      const legacyEvent: McpDisconnectEvent = {
        timestamp: new Date().toISOString(),
        serverName: "test-server",
        kind: "disconnect",
        cause: "stdin_close",
        uptimeMs: 60_000,
        // No processRole field — simulates a pre-mt#1705 log entry
      };
      (tracker as unknown as { events: McpDisconnectEvent[] }).events.push(legacyEvent);

      const summary = tracker.getSummary();
      expect(summary.byRole["legacy"]).toBeGreaterThanOrEqual(1);
      expect(summary.byRole["main_session"]).toBe(0);
      expect(summary.byRole["helper"]).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // byRole aggregate (mt#1705)
  // -------------------------------------------------------------------------

  describe("getSummary byRole", () => {
    test("byRole starts at zero for all roles", () => {
      const summary = tracker.getSummary();
      expect(summary.byRole).toEqual({ helper: 0, main_session: 0, legacy: 0 });
    });

    test("byRole counts helpers and main_sessions separately", () => {
      // Two helper disconnects (no tool calls before each reset is not possible,
      // but processRole is locked once per tracker. Use setTrackerEvents instead.)
      const helperEvent: McpDisconnectEvent = {
        timestamp: new Date().toISOString(),
        serverName: "test-server",
        kind: "disconnect",
        cause: "stdin_close",
        uptimeMs: 60_000,
        processRole: "helper",
      };
      const mainEvent: McpDisconnectEvent = {
        timestamp: new Date().toISOString(),
        serverName: "test-server",
        kind: "disconnect",
        cause: "stdin_close",
        uptimeMs: 60_000,
        processRole: "main_session",
      };
      const roleTestTracker = tracker as unknown as { events: McpDisconnectEvent[] };
      roleTestTracker.events.push(helperEvent, helperEvent, mainEvent);

      const summary = tracker.getSummary();
      expect(summary.byRole["helper"]).toBe(2);
      expect(summary.byRole["main_session"]).toBe(1);
    });

    test("byRole only counts disconnect events, not reconnects or process_start", () => {
      tracker.recordReconnect();
      tracker.recordProcessStart();
      // One helper disconnect
      tracker.recordDisconnect("stdin_close");

      const summary = tracker.getSummary();
      // byRole should only reflect the disconnect event
      expect(summary.byRole["helper"]).toBe(1);
      expect(summary.byRole["main_session"]).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // Ring buffer cap
  // -------------------------------------------------------------------------

  test("caps stored events at MAX_EVENTS (500)", () => {
    for (let i = 0; i < 510; i++) tracker.recordDisconnect("unknown");
    expect(tracker.getEvents().length).toBeLessThanOrEqual(500);
  });

  // -------------------------------------------------------------------------
  // Singleton behaviour
  // -------------------------------------------------------------------------

  test("resetForTest returns a fresh instance", () => {
    tracker.recordDisconnect("stdin_close");
    const fresh = DisconnectTracker.resetForTest("other-server", "");
    expect(fresh.getSessionDisconnectCount()).toBe(0);
    expect(fresh.getEvents().length).toBe(0);
  });

  test("getInstance returns the same instance on repeated calls", () => {
    const a = DisconnectTracker.getInstance("test-server");
    const b = DisconnectTracker.getInstance("test-server");
    expect(a).toBe(b);
  });
});

// ===========================================================================
// Persistence — append-only JSONL
// ===========================================================================

describe("DisconnectTracker persistence", () => {
  let tmpPath: string;

  beforeEach(() => {
    tmpPath = makeTempPath("persist");
  });

  afterEach(() => {
    removeTempDirOf(tmpPath);
  });

  test("appends one JSON line per event", () => {
    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    t.recordProcessStart();
    t.recordDisconnect("stdin_close");
    t.recordReconnect();

    const raw = fs.readFileSync(tmpPath, "utf-8") as string;
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    expect(lines.length).toBe(3);

    for (const line of lines) {
      // Each line must parse on its own — proves JSONL semantics, not a single array.
      const obj = JSON.parse(line);
      expect(typeof obj.kind).toBe("string");
      expect(typeof obj.serverName).toBe("string");
    }
  });

  test("loads JSONL events from disk on tracker construction", () => {
    // Write a JSONL file directly, then load via tracker.
    const events = [
      {
        timestamp: "2026-05-08T10:00:00.000Z",
        serverName: "srv",
        kind: "process_start",
        cause: "process_start",
        pid: 1234,
      },
      {
        timestamp: "2026-05-08T10:00:01.000Z",
        serverName: "srv",
        kind: "disconnect",
        cause: "stdin_close",
        uptimeMs: 1000,
      },
      {
        timestamp: "2026-05-08T10:00:02.000Z",
        serverName: "srv",
        kind: "reconnect",
        cause: "unknown",
      },
    ];
    fs.writeFileSync(tmpPath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    const loaded = t.getEvents();
    expect(loaded.length).toBe(3);
    expect(loaded[0]?.kind).toBe("process_start");
    expect(loaded[1]?.cause).toBe("stdin_close");
    expect(loaded[2]?.kind).toBe("reconnect");
  });

  test("loads legacy single-array JSON format (mt#1645 backward compat)", () => {
    // Write a legacy log file as `JSON.stringify(events, null, 2)` — the format
    // mt#1645 produced.
    const events = [
      {
        timestamp: "2026-05-07T10:00:00.000Z",
        serverName: "srv",
        kind: "reconnect",
        cause: "unknown",
      },
      {
        timestamp: "2026-05-07T10:00:01.000Z",
        serverName: "srv",
        kind: "disconnect",
        cause: "stdin_close",
      },
    ];
    fs.writeFileSync(tmpPath, JSON.stringify(events, null, 2), "utf-8");

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    const loaded = t.getEvents();
    expect(loaded.length).toBe(2);
    expect(loaded[0]?.kind).toBe("reconnect");
    expect(loaded[1]?.cause).toBe("stdin_close");
  });

  test("loads hybrid file: legacy array followed by appended JSONL lines", () => {
    // After upgrading from mt#1645 to mt#1682, the next process append-writes
    // JSONL after the legacy array. The loader must handle both halves.
    const legacyEvents = [
      {
        timestamp: "2026-05-07T10:00:00.000Z",
        serverName: "srv",
        kind: "reconnect",
        cause: "unknown",
      },
    ];
    const newEvents = [
      {
        timestamp: "2026-05-08T10:00:00.000Z",
        serverName: "srv",
        kind: "process_start",
        cause: "process_start",
        pid: 5678,
      },
      {
        timestamp: "2026-05-08T10:00:01.000Z",
        serverName: "srv",
        kind: "disconnect",
        cause: "stdin_close",
        uptimeMs: 1000,
      },
    ];
    const content = `${JSON.stringify(legacyEvents, null, 2)}\n${newEvents.map((e) => JSON.stringify(e)).join("\n")}\n`;
    fs.writeFileSync(tmpPath, content, "utf-8");

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    const loaded = t.getEvents();
    expect(loaded.length).toBe(3);
    expect(loaded[0]?.cause).toBe("unknown"); // from legacy
    expect(loaded[1]?.kind).toBe("process_start"); // first JSONL line
    expect(loaded[2]?.cause).toBe("stdin_close"); // second JSONL line
  });

  test("malformed JSONL lines are skipped without aborting the load", () => {
    const goodLine = JSON.stringify({
      timestamp: "2026-05-08T10:00:00.000Z",
      serverName: "srv",
      kind: "disconnect",
      cause: "stdin_close",
    });
    const badLine = "{ not json";
    fs.writeFileSync(tmpPath, `${goodLine}\n${badLine}\n${goodLine}\n`, "utf-8");

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    expect(t.getEvents().length).toBe(2);
  });

  test("a segment left beside one fixture is invisible to the next (mt#4631)", () => {
    // The property under test is NOT "segments are ignored" — reading the
    // segment corpus is mt#4495's intended design. It is that ONE TEST'S
    // leftovers cannot reach the NEXT test, which is what `makeTempPath`
    // returning a path inside its own fresh directory buys. Before mt#4631 the
    // two fixtures could share a directory (`Date.now()` at millisecond
    // resolution, tests finishing in ~0.7ms), and teardown removed only the
    // active file.
    const first = makeTempPath("persist");
    const second = makeTempPath("persist");
    expect(path.dirname(first)).not.toBe(path.dirname(second));

    try {
      const stray = {
        timestamp: "2026-05-08T10:00:00.000Z",
        serverName: "srv",
        kind: "disconnect",
        cause: "stdin_close",
      };
      // Built with the module's OWN naming, so this cannot pass by mis-naming
      // the file into something the loader would never look for.
      fs.writeFileSync(segmentPathFor(first, "2026-05"), `${JSON.stringify(stray)}\n`, "utf-8");

      // Denominator (mem#1079): assert the stray IS discoverable from the first
      // fixture's directory. Without this, "the second saw one event" is equally
      // consistent with a segment the loader never had any way to find, and the
      // test would pass whether or not the isolation holds.
      expect(listSegmentPaths(first)).toHaveLength(1);
      expect(listSegmentPaths(second)).toHaveLength(0);

      const own = { ...stray, timestamp: "2026-05-09T10:00:00.000Z" };
      fs.writeFileSync(first, `${JSON.stringify(own)}\n`, "utf-8");
      fs.writeFileSync(second, `${JSON.stringify(own)}\n`, "utf-8");

      // The COLLISION side, exercised rather than assumed (PR #3386 R1). A
      // tracker sharing the stray's directory loads it — 2 events, not 1. This
      // is the pre-fix behaviour reproduced on purpose: it proves the hazard is
      // real, so the assertion below is a genuine contrast rather than a
      // property that would hold for any two paths.
      expect(DisconnectTracker.resetForTest("srv", first).getEvents()).toHaveLength(2);

      // The ISOLATION side: a fixture in its own directory sees only its own.
      expect(DisconnectTracker.resetForTest("srv", second).getEvents()).toHaveLength(1);
    } finally {
      removeTempDirOf(first);
      removeTempDirOf(second);
    }
  });

  // -------------------------------------------------------------------------
  // mt#4481 — the legacy→JSONL seam
  //
  // The hybrid test above builds its fixture as
  //   `${JSON.stringify(legacy, null, 2)}\n${jsonl}`
  // — with a newline between the two halves. That shape cannot occur in
  // production: the mt#1645 writer emitted `JSON.stringify(events, null, 2)`,
  // which ends in `]` with NO trailing newline, and `appendEvent` writes a
  // trailing newline only. So the real file's first append is GLUED to the
  // closing bracket, and the one shape that actually shipped was the one the
  // fixture did not build.
  //
  // Consequence on the operator read path: `jq` aborts a stream at its first
  // parse error, and `]{...}` is the first line a `"kind":"process_start"`
  // grep matches — so the restart query dies at exit 5 with zero rows while
  // the `disconnect` recipes, which never match that line, run clean.
  // -------------------------------------------------------------------------

  test("appending after a legacy array does not glue the first JSONL line to its closing bracket", () => {
    const legacyEvents = [
      {
        timestamp: "2026-05-07T10:00:00.000Z",
        serverName: "srv",
        kind: "reconnect",
        cause: "unknown",
      },
    ];
    // Byte-for-byte what the mt#1645 writer left behind.
    fs.writeFileSync(tmpPath, JSON.stringify(legacyEvents, null, 2), "utf-8");
    // Precondition — if this ever ends in a newline the test proves nothing.
    expect((fs.readFileSync(tmpPath, "utf-8") as string).endsWith("\n")).toBe(false);

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    t.recordProcessStart();
    t.recordDisconnect("stdin_close");

    const raw = fs.readFileSync(tmpPath, "utf-8") as string;
    expect(raw).not.toContain("]{");

    // Every line from the closing bracket onward must stand alone as JSON —
    // that is exactly what a line-oriented `grep | jq` read requires.
    const lines = raw.split("\n");
    const bracketIndex = lines.findIndex((l) => l.trim() === "]");
    expect(bracketIndex).toBeGreaterThanOrEqual(0);
    const jsonlLines = lines.slice(bracketIndex + 1).filter((l) => l.trim() !== "");
    expect(jsonlLines.length).toBe(2);
    for (const line of jsonlLines) {
      const obj = JSON.parse(line);
      expect(typeof obj.kind).toBe("string");
    }
  });

  test("loads a hybrid file whose first JSONL line is glued to the legacy closing bracket", () => {
    // The shape that actually exists on disk today, reproduced exactly: no
    // separator between `]` and the first appended record. The loader already
    // handles this (its cursor advances past the matched bracket before it
    // line-splits) — this pins that behavior so the append fix above cannot
    // regress the read side for files already carrying a seam.
    const legacyEvents = [
      {
        timestamp: "2026-05-07T10:00:00.000Z",
        serverName: "srv",
        kind: "reconnect",
        cause: "unknown",
      },
    ];
    const newEvents = [
      {
        timestamp: "2026-05-08T10:00:00.000Z",
        serverName: "srv",
        kind: "process_start",
        cause: "process_start",
        pid: 91211,
      },
      {
        timestamp: "2026-05-08T10:00:01.000Z",
        serverName: "srv",
        kind: "disconnect",
        cause: "staleness_exit",
        uptimeMs: 1000,
      },
    ];
    const glued = `${JSON.stringify(legacyEvents, null, 2)}${newEvents
      .map((e) => JSON.stringify(e))
      .join("\n")}\n`;
    expect(glued).toContain("]{");
    fs.writeFileSync(tmpPath, glued, "utf-8");

    const t = DisconnectTracker.resetForTest("srv", tmpPath);
    const loaded = t.getEvents();
    expect(loaded.length).toBe(3);
    expect(loaded[0]?.cause).toBe("unknown"); // from the legacy array
    // The glued record is the one at risk: it must survive, not be swallowed
    // by the loader's `startsWith("]")` bracket-residue skip.
    expect(loaded[1]?.kind).toBe("process_start");
    expect(loaded[1]?.pid).toBe(91211);
    expect(loaded[2]?.cause).toBe("staleness_exit");
  });
});

// ===========================================================================
// mt#4481 — the cadence rule's escalation-eligibility list must match the code
//
// `SERVER_INITIATED_CAUSES` is the code's exclusion set;
// `.minsky/rules/mcp-disconnect-cadence.mdc` §Recurrence-threshold escalation
// restates it in prose for operators. mt#2830 added `"signal"` to the set and
// to neither the rule's list nor its cause-class entries, so the rule read
// "counts toward escalation" for a cause the code silently excluded — for
// months, until a reviewer caught it on PR #3280.
//
// A restatement that nothing checks is a restatement that drifts. This asserts
// the two are the same set, so the next person to change one is told to change
// the other.
// ===========================================================================

describe("cadence rule escalation list matches SERVER_INITIATED_CAUSES (mt#4481)", () => {
  const RULE_PATH = path.resolve(__dirname, "../../.minsky/rules/mcp-disconnect-cadence.mdc");

  test("the rule documents exactly the causes the code excludes", () => {
    const rule = fs.readFileSync(RULE_PATH, "utf-8") as string;

    // The rule states it as: `cause ∉ {a, b, c}` inside a bullet.
    const match = rule.match(/`cause ∉ \{([^}]*)\}`/);
    expect(match).not.toBeNull();

    const documented = new Set(
      (match?.[1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
    );

    // Compare as sorted arrays so a mismatch prints both sides rather than
    // "expected Set to equal Set".
    expect([...documented].sort()).toEqual([...SERVER_INITIATED_CAUSES].sort());
  });

  test("the crash causes that DO escalate are absent from the set", () => {
    // Guards the other direction: an over-eager future edit that "tidies" all
    // the signal-shaped causes into one place would silence real crashes.
    // `signal` joined this list in mt#4499 — it is the proxy's catch-all for
    // SIGSEGV / SIGABRT / SIGBUS, which is a crash, not a clean shutdown.
    expect(SERVER_INITIATED_CAUSES.has("signal_sigkill")).toBe(false);
    expect(SERVER_INITIATED_CAUSES.has("proxy_observed_crash")).toBe(false);
    expect(SERVER_INITIATED_CAUSES.has("signal")).toBe(false);
  });

  test("a crash-signal disconnect is escalation-eligible end to end (mt#4499)", () => {
    // The membership assertions above are about a Set. This one goes through
    // the predicate, which is what actually decides escalation — and it is the
    // behaviour 156 recorded crashes did not get before mt#4499.
    const crash = {
      kind: "disconnect",
      cause: "signal",
      uptimeMs: 515_356,
      processRole: "main_session",
    };
    expect(isEscalationEligible(crash)).toBe(true);

    // The three clean-shutdown signals stay excluded — this change is scoped to
    // the catch-all, not to signals generally.
    for (const cause of ["signal_sigterm", "signal_sigint", "signal_sighup"]) {
      expect(isEscalationEligible({ ...crash, cause })).toBe(false);
    }

    // And the other filters still apply to a crash: a sub-5s helper probe that
    // happens to crash is still not a reliability signal.
    expect(isEscalationEligible({ ...crash, uptimeMs: 44 })).toBe(false);
    expect(isEscalationEligible({ ...crash, processRole: "helper" })).toBe(false);
  });

  test("the cockpit S3-gauge widget uses the same predicate, not a copy (mt#4499)", () => {
    // The widget re-implemented this and its copy drifted — it was missing
    // `signal`, so the gauge and debug_systemInfo disagreed about the same
    // events in the same file. Identity is a stronger guarantee than equal
    // behaviour on sampled inputs, and cheaper: there is nothing left to drift.
    expect(widgetIsEscalationEligible).toBe(isEscalationEligible);
  });
});

// ===========================================================================
// Persist-race: spawn child process, record event, exit immediately
// ===========================================================================

describe("DisconnectTracker persist-race", () => {
  let tmpPath: string;

  beforeEach(() => {
    tmpPath = makeTempPath("race");
  });

  afterEach(() => {
    removeTempDirOf(tmpPath);
  });

  test("event is durably on disk after immediate process.exit", async () => {
    // Spawn a child that records a disconnect event, then synchronously
    // calls process.exit(0). On the legacy `writeFileSync(JSON.stringify(events))`
    // path, the write could race with stdio teardown if the process were
    // actually killed during the call — for the append-only path the write
    // returns before process.exit runs, so the event is durable.
    const trackerPath = path.resolve(__dirname, "disconnect-tracker.ts");
    const childScript = `
      const { DisconnectTracker } = await import(${JSON.stringify(trackerPath)});
      const t = new DisconnectTracker("race-server", ${JSON.stringify(tmpPath)});
      t.recordDisconnect("stdin_close", "race test");
      process.exit(0);
    `;

    const proc = Bun.spawn(["bun", "-e", childScript], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);

    // Read the file — the child's recordDisconnect MUST have written before exit.
    expect(fs.existsSync(tmpPath)).toBe(true);
    const raw = fs.readFileSync(tmpPath, "utf-8") as string;
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    const events = lines.map((l) => JSON.parse(l));
    const disconnect = events.find((e) => e.kind === "disconnect");
    expect(disconnect).toBeDefined();
    expect(disconnect.cause).toBe("stdin_close");
    expect(disconnect.error).toBe("race test");
  });
});

// ===========================================================================
// Empirical log replay (mt#1705)
//
// Verifies that the fixture representing the observed helper-session burst
// pattern (5 stdin_close disconnects with uptimes 33s–300s, all with 0 tool
// calls) does NOT trigger escalation under the new processRole filter.
//
// Under the OLD filter (uptime < 5s exclusion only), all 5 of these would
// be escalation-eligible (uptimes all > 5s), triggering "daily" escalation
// at threshold > 3. Under the NEW filter (processRole === "helper" excluded),
// none are eligible — the fixture events lack processRole, so they are treated
// as legacy "main_session" per the conservative default — BUT the fixture is
// designed to be loaded by a fresh tracker that has no tool calls yet, so
// events recorded in-process are classified as "helper".
//
// The fixture test covers the INGEST path (loading legacy events without
// processRole); the in-process test covers the CLASSIFICATION path.
// ===========================================================================

describe("DisconnectTracker empirical replay (mt#1705)", () => {
  const fixturePath = path.resolve(
    __dirname,
    "../../tests/fixtures/mcp-disconnect-logs/helper-session-burst.jsonl"
  );
  const rebasedFiles: string[] = [];
  afterEach(() => {
    for (const file of rebasedFiles.splice(0)) fs.rmSync(file, { force: true });
  });

  /**
   * Rewrite the on-disk fixture's hardcoded calendar timestamps into ones
   * relative to `Date.now()` so the events fall inside the tracker's 24h
   * window regardless of when the test runs. mt#1705 R1 Finding 2.
   *
   * Strategy: preserve the fixture's internal RELATIVE timing (events span
   * ~13 minutes from earliest to latest) but anchor the latest event to
   * "1 minute ago." Writes to a temp file and returns its path. The original
   * fixture is left untouched so it remains a stable record of the empirical
   * observation.
   */
  function rebaseFixtureTimestamps(): string {
    const raw = fs.readFileSync(fixturePath, "utf-8") as string;
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    const events = lines.map((l) => JSON.parse(l) as { timestamp: string; [k: string]: unknown });
    // Find the latest timestamp in the fixture; anchor it to "1 minute ago".
    let latestMs = -Infinity;
    for (const e of events) {
      const t = new Date(e.timestamp).getTime();
      if (t > latestMs) latestMs = t;
    }
    const anchorTargetMs = Date.now() - 60_000;
    const shiftMs = anchorTargetMs - latestMs;
    const rebased = events.map((e) => ({
      ...e,
      timestamp: new Date(new Date(e.timestamp).getTime() + shiftMs).toISOString(),
    }));
    const tmpPath = path.join(
      os.tmpdir(),
      `mcp-disconnect-fixture-${process.pid}-${Date.now()}.jsonl`
    );
    rebasedFiles.push(tmpPath);
    fs.writeFileSync(tmpPath, `${rebased.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
    return tmpPath;
  }

  test("fixture file exists and is loadable", () => {
    expect(fs.existsSync(fixturePath)).toBe(true);
    const rebased = rebaseFixtureTimestamps();
    const t = DisconnectTracker.resetForTest("srv", rebased);
    const events = t.getEvents();
    // 10 lines: 5 process_start + 5 disconnect
    expect(events.length).toBe(10);
    const disconnects = events.filter((e) => e.kind === "disconnect");
    expect(disconnects.length).toBe(5);
    // All disconnects have uptimes in the 33s-300s range (empirical helper class)
    for (const e of disconnects) {
      expect(e.uptimeMs).toBeGreaterThan(5_000);
      expect(e.uptimeMs).toBeLessThan(300_001);
    }
  });

  test("legacy events from fixture are counted in the byRole.legacy bucket", () => {
    // Fixture events were written without processRole (pre-mt#1705 format).
    // mt#1705 R1 Finding 3: they go to an explicit `legacy` bucket so operators
    // can see the migration progress (legacy count shrinks as new-format
    // events saturate). isEscalationEligible still treats them conservatively
    // as eligible — only the aggregate breakdown changes.
    //
    // mt#1705 R1 Finding 2: rebase fixture timestamps into the 24h window so
    // the byRole aggregate (24h-windowed) sees the events deterministically
    // regardless of when the test runs.
    const rebased = rebaseFixtureTimestamps();
    const t = DisconnectTracker.resetForTest("srv", rebased);
    const summary = t.getSummary();
    // 5 disconnects in the fixture, all with no processRole → legacy bucket.
    expect(summary.byRole["legacy"]).toBe(5);
    expect(summary.byRole["main_session"]).toBe(0);
    expect(summary.byRole["helper"]).toBe(0);
  });

  test("in-process helper session burst does not trigger escalation", () => {
    // Simulate the observed pattern: a fresh tracker (no tool calls) records
    // 5 stdin_close disconnects with uptimes matching the fixture range.
    // None should be escalation-eligible because processRole will be "helper".
    const t = DisconnectTracker.resetForTest("srv", "");
    // Do NOT call incrementToolCallCount() — this is a helper process.
    const now = Date.now();
    const uptimes = [33_000, 114_000, 137_000, 201_000, 197_000];
    for (const u of uptimes) {
      t.setProcessStartTimeForTest(now - u);
      t.recordDisconnect("stdin_close");
    }

    expect(t.getEligibleSessionDisconnectCount()).toBe(0);
    const summary = t.getSummary();
    expect(summary.count24h).toBe(5);
    expect(summary.escalation).toBe("none");
    // All classified as "helper" in byRole
    expect(summary.byRole["helper"]).toBe(5);
    expect(summary.byRole["main_session"]).toBe(0);
  });

  test("processRole is correctly set on each disconnect event in-process", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    // 2 helper disconnects (no tool calls), then 2 main_session disconnects.
    // mt#1705 R1: with per-session counter + eviction-on-disconnect, simulating
    // a "main session" requires incrementing before each recordDisconnect — each
    // recordDisconnect models a distinct session that has finished its work.
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    const helper1 = t.recordDisconnect("stdin_close");
    const helper2 = t.recordDisconnect("stdin_close");

    t.incrementToolCallCount();
    const main1 = t.recordDisconnect("stdin_close");
    t.incrementToolCallCount();
    const main2 = t.recordDisconnect("stdin_close");

    expect(helper1.processRole).toBe("helper");
    expect(helper2.processRole).toBe("helper");
    expect(main1.processRole).toBe("main_session");
    expect(main2.processRole).toBe("main_session");
  });

  // -------------------------------------------------------------------------
  // HTTP per-session classification (mt#1705 R1 Finding 1)
  // -------------------------------------------------------------------------

  test("two concurrent HTTP sessions classify independently by sessionKey", () => {
    // Models HTTP mode where two per-session Servers coexist. Session A makes
    // tool calls; session B does not. Both disconnect. Per-session counters
    // mean A classifies as main_session and B classifies as helper — they do
    // NOT cross-contaminate. This is the bug the R1 review caught: with a
    // process-wide counter, A's tool calls would make B's disconnect classify
    // as main_session, inflating escalation eligibility via HTTP.
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);

    const sessionA = "http-session-aaaaaaaa";
    const sessionB = "http-session-bbbbbbbb";

    // Session A makes tool calls
    t.incrementToolCallCount(sessionA);
    t.incrementToolCallCount(sessionA);
    t.incrementToolCallCount(sessionA);
    expect(t.getToolCallCount(sessionA)).toBe(3);

    // Session B makes no tool calls — never increments
    expect(t.getToolCallCount(sessionB)).toBe(0);

    // Both disconnect, in opposite order to ensure ordering is not load-bearing
    const eventB = t.recordDisconnect("unknown", { sessionKey: sessionB });
    const eventA = t.recordDisconnect("unknown", { sessionKey: sessionA });

    expect(eventA.processRole).toBe("main_session");
    expect(eventB.processRole).toBe("helper");

    // Eviction: both sessionKeys removed from the map after recordDisconnect.
    expect(t.getToolCallCount(sessionA)).toBe(0);
    expect(t.getToolCallCount(sessionB)).toBe(0);
  });

  test("session disconnect does not affect another concurrent session's count", () => {
    // Reinforces the per-session-isolation property: disconnecting session A
    // (and thereby evicting A's counter) must not reset session B's counter.
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);

    const sessionA = "http-session-aaaaaaaa";
    const sessionB = "http-session-bbbbbbbb";

    t.incrementToolCallCount(sessionA);
    t.incrementToolCallCount(sessionB);
    t.incrementToolCallCount(sessionB);

    // A disconnects first — its entry is evicted, but B's count is preserved.
    t.recordDisconnect("unknown", { sessionKey: sessionA });
    expect(t.getToolCallCount(sessionA)).toBe(0);
    expect(t.getToolCallCount(sessionB)).toBe(2);

    // B disconnects later, still classified as main_session.
    const eventB = t.recordDisconnect("unknown", { sessionKey: sessionB });
    expect(eventB.processRole).toBe("main_session");
  });

  test("legacy two-arg recordDisconnect form (cause, errorMessage) still works", () => {
    // Back-compat: callers that pass errorMessage as the second positional
    // argument should still work. The legacy form maps to DEFAULT_SESSION_KEY.
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    t.incrementToolCallCount(); // defaults to DEFAULT_SESSION_KEY
    const event = t.recordDisconnect("transport_error", "EPIPE");
    expect(event.processRole).toBe("main_session");
    expect(event.error).toBe("EPIPE");
  });
});

// ---------------------------------------------------------------------------
// mt#1715: stdio counter eviction on clean-shutdown paths
// ---------------------------------------------------------------------------

describe("stdio counter eviction on clean-shutdown paths (mt#1715)", () => {
  test("staleness_exit with STDIO_SESSION_KEY evicts the counter", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(3);

    t.recordDisconnect("staleness_exit", {
      sessionKey: STDIO_SESSION_KEY,
      errorMessage: "stale: loaded from abc, now at def",
    });

    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
  });

  test("signal disconnect with STDIO_SESSION_KEY evicts the counter", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(2);

    t.recordDisconnect("signal_sigterm", { sessionKey: STDIO_SESSION_KEY });

    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
  });

  test("signal_sigint with STDIO_SESSION_KEY evicts the counter", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.incrementToolCallCount(STDIO_SESSION_KEY);

    t.recordDisconnect("signal_sigint", { sessionKey: STDIO_SESSION_KEY });

    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
  });

  test("signal_sighup with STDIO_SESSION_KEY evicts the counter", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.incrementToolCallCount(STDIO_SESSION_KEY);

    t.recordDisconnect("signal_sighup", { sessionKey: STDIO_SESSION_KEY });

    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
  });

  test("staleness_exit classifies as main_session when tool calls > 0", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    t.incrementToolCallCount(STDIO_SESSION_KEY);

    const event = t.recordDisconnect("staleness_exit", {
      sessionKey: STDIO_SESSION_KEY,
    });

    expect(event.processRole).toBe("main_session");
    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
  });

  test("HTTP per-session keys are unaffected by stdio clean-shutdown fix", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    const httpSessionA = "http-session-uuid-1";
    const httpSessionB = "http-session-uuid-2";
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    t.incrementToolCallCount(httpSessionA);
    t.incrementToolCallCount(httpSessionB);
    t.incrementToolCallCount(httpSessionB);

    t.recordDisconnect("staleness_exit", { sessionKey: STDIO_SESSION_KEY });

    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
    expect(t.getToolCallCount(httpSessionA)).toBe(1);
    expect(t.getToolCallCount(httpSessionB)).toBe(2);
  });

  test("isCleanShutdownInitiated prevents counter repopulation after eviction", () => {
    const t = DisconnectTracker.resetForTest("srv", "");
    t.setProcessStartTimeForTest(Date.now() - 60_000);
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(1);

    t.recordDisconnect("staleness_exit", { sessionKey: STDIO_SESSION_KEY });
    expect(t.getToolCallCount(STDIO_SESSION_KEY)).toBe(0);
    expect(t.isCleanShutdownInitiated()).toBe(true);

    // Post-eviction increment should be gated by the caller checking
    // isCleanShutdownInitiated() — the tracker itself doesn't block
    // increments (server.ts gates the call). Verify the flag is set
    // so the server-layer guard works.
    t.incrementToolCallCount(STDIO_SESSION_KEY);
    // Without the server-layer guard, this would be 1 again.
    // The tracker doesn't self-guard; the server does. But we verify
    // the flag is set so the guard condition is observable.
    expect(t.isCleanShutdownInitiated()).toBe(true);
  });
});
