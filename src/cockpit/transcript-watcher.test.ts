/* eslint-disable custom/no-real-fs-in-tests -- test infrastructure: temp transcript files exercise the real seed/tail/process path; fs.watch integration is covered by scripts/smoke-transcript-watcher.ts */
/**
 * Tests for the testable core of the cockpit transcript watcher (mt#2320):
 * `seedExisting` + `processFile` gating, registry updates, and the per-path
 * in-flight guard — with an injected ingest spy (no DB, no fs.watch).
 *
 * The fs.watch event wiring + real ingest are verified end-to-end by
 * `scripts/smoke-transcript-watcher.ts` (env-gated on DATABASE_URL).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { ChatTails } from "@minsky/domain/transcripts/chat-tails";
import { RecentTranscriptFiles } from "./recent-transcript-files";

import {
  NeedsWholeChatError,
  RetryIngestLaterError,
  TranscriptWatcher,
  checkStartupAppends,
  completeSeedOffset,
} from "./transcript-watcher";

test("the first append may straddle seeding even when its prefix spans several reads", async () => {
  const history = '{"previous":"é"}\n';
  const prefix = `{"text":"${"x".repeat(16_384)}`;
  const suffix = '"}\n';
  const encode = (text: string) => new TextEncoder().encode(text);
  const bytes = encode(history + prefix + suffix);
  const offset = await completeSeedOffset(encode(history + prefix).length, async (start, length) =>
    bytes.subarray(start, start + length)
  );
  expect(offset).toBe(encode(history).length);
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(offset)))).toEqual({
    text: "x".repeat(16_384),
  });
});

describe("first appends without a file notification", () => {
  test.each(["cancel", "expire", "consume"])(
    "stops after %s and ignores unchanged files",
    async (mode) => {
      const files = new Map([
        ["chat", 10],
        ["unchanged", 20],
      ]);
      const sizes = new Map(files);
      const offsets = new Map(files);
      const seen: string[] = [];
      let now = 0;
      const due = new Set<() => Promise<void>>();
      const tick = async () => {
        for (const run of [...due]) {
          due.delete(run);
          await run();
        }
      };
      const cancel = checkStartupAppends(files, {
        now: () => now,
        startTimer: (run) => {
          due.add(run);
          return () => due.delete(run);
        },
        size: async (path) => sizes.get(path),
        offset: (path) => offsets.get(path) ?? 0,
        process: async (path) => {
          seen.push(path);
          // The first growth was only part of a line.
          offsets.set(path, seen.length === 1 ? 8 : 12);
        },
      });
      await tick();
      expect(seen).toEqual([]);
      sizes.set("chat", 11);
      await tick();
      // An incomplete line left alone is not a fresh liveness event.
      await tick();
      expect(seen).toEqual(["chat"]);
      sizes.set("chat", 12);
      await tick();
      expect(seen).toEqual(["chat", "chat"]);
      sizes.set("chat", 13);
      if (mode === "cancel") cancel();
      if (mode === "expire") now = 61_000;
      await tick();
      expect(seen).toEqual(["chat", "chat"]);
      if (mode !== "consume") expect(due.size).toBe(0);
      cancel();
    }
  );
});
import { TranscriptWatcherTracker } from "./transcript-watcher-tracker";

describe("recent file observation", () => {
  test("keeps the newest seeded files and promotes activity without treating discovery as a write", () => {
    const listeners = new Map<string, (size: number | undefined, previous: number) => void>();
    const changes: string[] = [];
    const recent = new RecentTranscriptFiles(
      (path, listener) => {
        listeners.set(path, listener);
        return () => {
          listeners.delete(path);
        };
      },
      (path) => changes.push(path),
      2
    );
    recent.seed(
      new Map([
        ["new", 3],
        ["old", 1],
        ["middle", 2],
      ])
    );
    expect([...listeners.keys()].sort()).toEqual(["middle", "new"]);
    const evicted = listeners.get("new");
    if (!evicted) throw new Error("Expected the newest file");
    listeners.get("middle")?.(10, 10);
    expect(changes).toEqual([]);
    listeners.get("middle")?.(11, 10);
    recent.touch("active");
    evicted(2, 1);
    expect(changes).toEqual(["middle"]);
    expect([...listeners.keys()].sort()).toEqual(["active", "middle"]);
    const remaining = listeners.get("active");
    if (!remaining) throw new Error("Expected an active file");
    recent.stop();
    remaining(5, 4);
    recent.touch("late");
    expect(listeners.size).toBe(0);
    expect(changes).toEqual(["middle"]);
  });

  test("an unavailable stat observer does not prevent other files from being watched", () => {
    const listeners: string[] = [];
    const recent = new RecentTranscriptFiles(
      (path) => {
        if (path === "unavailable") return undefined;
        listeners.push(path);
        return () => {};
      },
      () => {},
      2
    );
    recent.touch("first");
    recent.touch("unavailable");
    recent.touch("second");
    recent.touch("unavailable");
    recent.touch("first");
    recent.stop();
    expect(listeners).toEqual(["first", "second"]);
  });

  test("fills seeding vacancies from the next most recent files after a registration failure", () => {
    const watched = new Set<string>();
    const recent = new RecentTranscriptFiles(
      (path) => {
        if (path === "broken") return undefined;
        watched.add(path);
        return () => {
          watched.delete(path);
        };
      },
      () => {},
      2
    );
    recent.seed(
      new Map([
        ["fallback", 1],
        ["broken", 3],
        ["second", 2],
        ["older", 0],
      ])
    );
    expect([...watched].sort()).toEqual(["fallback", "second"]);
    recent.touch("fresh");
    expect([...watched].sort()).toEqual(["fresh", "second"]);
    recent.stop();
  });

  test("an event during seeding stays ahead of old files and deletion frees its place", () => {
    const listeners = new Map<string, (size: number | undefined, previous: number) => void>();
    const recent = new RecentTranscriptFiles(
      (path, listener) => {
        listeners.set(path, listener);
        return () => {
          listeners.delete(path);
        };
      },
      () => {},
      2
    );
    recent.touch("live");
    recent.seed(
      new Map([
        ["older", 1],
        ["newer", 2],
      ])
    );
    expect([...listeners.keys()].sort()).toEqual(["live", "newer"]);
    listeners.get("live")?.(undefined, 2);
    expect([...listeners.keys()]).toEqual(["newer"]);
  });
});

const ONE_LINE = '{"type":"user"}\n';
/** The bound on one ingest. The one on the place of an ingest that was given up is longer. */
const INGEST_BOUND_MS = 300_000;

const userLine = (text: string, ts: string) =>
  JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    cwd: "/c",
    timestamp: ts,
  });

async function writeLines(path: string, lines: string[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.length ? `${lines.join("\n")}\n` : "");
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("TranscriptWatcher core (mt#2320)", () => {
  let root: string;
  let tracker: TranscriptWatcherTracker;
  let ingestCalls: string[];
  let ingestReturn: number;
  let gate: Deferred | null;

  const makeWatcher = () =>
    new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      ingestFile: async (path: string) => {
        ingestCalls.push(path);
        if (gate) await gate.promise;
        return ingestReturn;
      },
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "transcript-watcher-"));
    tracker = TranscriptWatcherTracker.resetForTest();
    ingestCalls = [];
    ingestReturn = 1;
    gate = null;
  });

  afterEach(async () => {
    TranscriptWatcherTracker.resetForTest();
    await rm(root, { recursive: true, force: true });
  });

  test("seedExisting registers existing transcripts (incl. subagents) and seeds offsets to EOF", async () => {
    const rootSession = join(root, "proj-a", "sess-1.jsonl");
    const subSession = join(root, "proj-a", "sess-1", "subagents", "agent-x.jsonl");
    await writeLines(rootSession, [userLine("hi", "2026-06-18T00:00:00.000Z")]);
    await writeLines(subSession, [userLine("sub", "2026-06-18T00:00:00.000Z")]);

    const watcher = makeWatcher();
    const count = await watcher.seedExisting();
    expect(count).toBe(2);

    const sessions = tracker.getActiveSessions();
    expect(sessions.map((s) => s.agentSessionId).sort()).toEqual(["agent-x", "sess-1"]);
    expect(sessions.find((s) => s.agentSessionId === "agent-x")?.isSubagent).toBe(true);
    expect(tracker.getSummary().filesWatched).toBe(2);

    // Offset seeded to EOF → an unchanged file does NOT trigger ingest.
    await watcher.processFile(rootSession);
    expect(ingestCalls).toEqual([]);
  });

  test("processFile ingests when new content is appended after seeding", async () => {
    const session = join(root, "proj-a", "sess-1.jsonl");
    await writeLines(session, [userLine("first", "2026-06-18T00:00:00.000Z")]);

    const watcher = makeWatcher();
    await watcher.seedExisting();

    await appendFile(session, `${userLine("second", "2026-06-18T00:00:01.000Z")}\n`);
    ingestReturn = 1;
    await watcher.processFile(session);

    expect(ingestCalls).toEqual([session]);
    const entry = tracker.getActiveSessions().find((s) => s.agentSessionId === "sess-1");
    expect(entry?.lastIngestAt).not.toBeNull();
    expect(entry?.lastTurnsIngested).toBe(1);
  });

  test("processFile ingests a brand-new (unseeded) file from the start and registers it", async () => {
    const session = join(root, "proj-a", "new-session.jsonl");
    await writeLines(session, [userLine("hello", "2026-06-18T00:00:00.000Z")]);

    const watcher = makeWatcher();
    await watcher.processFile(session);

    expect(ingestCalls).toEqual([session]);
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).toContain("new-session");
  });

  test("processFile skips ingest when only an incomplete (newline-less) line is present", async () => {
    const session = join(root, "proj-a", "partial.jsonl");
    await mkdir(dirname(session), { recursive: true });
    await writeFile(session, '{"type":"user","message":'); // no trailing newline

    const watcher = makeWatcher();
    await watcher.processFile(session);

    expect(ingestCalls).toEqual([]);
    // Still registered (we observed an event for it).
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).toContain("partial");
  });

  test("processFile on a vanished file removes it from the registry and does not ingest", async () => {
    const session = join(root, "proj-a", "ghost.jsonl");
    await writeLines(session, [userLine("x", "2026-06-18T00:00:00.000Z")]);
    const watcher = makeWatcher();
    await watcher.seedExisting();
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).toContain("ghost");

    await rm(session);
    await watcher.processFile(session);

    expect(ingestCalls).toEqual([]);
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).not.toContain("ghost");
  });

  test("per-path in-flight guard ingests once under concurrent processing", async () => {
    const session = join(root, "proj-a", "busy.jsonl");
    await writeLines(session, [userLine("a", "2026-06-18T00:00:00.000Z")]);
    const watcher = makeWatcher();

    gate = deferred();
    const p1 = watcher.processFile(session); // enters, adds in-flight, awaits ingest gate
    const p2 = watcher.processFile(session); // sees in-flight → no-op
    gate.resolve();
    await Promise.all([p1, p2]);

    expect(ingestCalls).toEqual([session]);
  });
});

describe("TranscriptWatcher DB handle across a pool recycle (mt#4480)", () => {
  afterEach(() => {
    TranscriptWatcherTracker.resetForTest();
  });

  /**
   * The watcher cached its DB handle for the life of the process. A pool
   * recycle (mt#3638) ENDS the old `Sql` instance and postgres-js then rejects
   * every query on a handle derived from it with `CONNECTION_ENDED` forever, so
   * one recycle silently killed the PRIMARY transcript-capture path and left
   * freshness to the 30-minute sweep backstop. Measured on a live daemon before
   * the fix: 47 ingests triggered, 16 succeeded, 31 errored, with `lastIngestAt`
   * 75 minutes stale while `lastErrorAt` was current.
   */
  test("re-resolves the handle after the persistence epoch moves", async () => {
    const first = { id: "before-recycle" } as unknown as Parameters<typeof Object.freeze>[0];
    const second = { id: "after-recycle" } as unknown as Parameters<typeof Object.freeze>[0];

    let epoch = 0;
    const handedOut: unknown[] = [];
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: "/nonexistent",
      tracker: TranscriptWatcherTracker.resetForTest(),
      getEpoch: () => epoch,
      getDb: async () => {
        const db = epoch === 0 ? first : second;
        handedOut.push(db);
        return db as never;
      },
    });

    const resolve = (watcher as unknown as { resolveDb: () => Promise<unknown> }).resolveDb.bind(
      watcher
    );

    expect(await resolve()).toBe(first);
    // Cached within one epoch: the resolver is not called again.
    expect(await resolve()).toBe(first);
    expect(handedOut).toHaveLength(1);

    // The recycle.
    epoch = 1;

    expect(await resolve()).toBe(second);
    expect(handedOut).toHaveLength(2);
  });

  test("a null handle is not cached, so a not-yet-ready container is retried", async () => {
    let ready = false;
    const live = { id: "live" };
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: "/nonexistent",
      tracker: TranscriptWatcherTracker.resetForTest(),
      getEpoch: () => 0,
      getDb: async () => (ready ? (live as never) : null),
    });

    const resolve = (watcher as unknown as { resolveDb: () => Promise<unknown> }).resolveDb.bind(
      watcher
    );

    expect(await resolve()).toBeNull();
    ready = true;
    expect(await resolve()).toBe(live);
  });
});

describe("TranscriptWatcher bounded ingest and in-flight visibility (mt#4492)", () => {
  let root: string;
  let tracker: TranscriptWatcherTracker;
  let ingestCalls: string[];
  let gate: Deferred | null;
  let clockMs: number;
  /**
   * Entry-counting seam: resolves once N ingests have been ENTERED.
   *
   * Needed because `processFile` is async and parks at its first await
   * (`fileExists`) — so an unawaited call has not reached the ingest, and
   * asserting straight after it observes a watcher that has done nothing yet.
   * Awaiting this makes "N ingests are now in flight" a fact rather than a
   * number of microtasks guessed at, and it counts rather than latching so the
   * concurrent case can wait for both.
   */
  let entriesSeen: number;
  let entriesWanted: number;
  let entriesDeferred: Deferred | null;

  const onIngestEntry = () => {
    entriesSeen++;
    if (entriesDeferred && entriesSeen >= entriesWanted) entriesDeferred.resolve();
  };
  const waitForEntries = (n: number): Promise<void> => {
    if (entriesSeen >= n) return Promise.resolve();
    entriesWanted = n;
    entriesDeferred = deferred();
    return entriesDeferred.promise;
  };

  /** A timeout arm that wins the race immediately — no real 90s wait. */
  const instantTimeout = async () => ({ timedOut: true }) as const;

  const makeWatcher = (
    over: { timeoutSignal?: (ms: number) => Promise<{ timedOut: true }> } = {}
  ) =>
    new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      now: () => clockMs,
      ingestFile: async (path: string) => {
        ingestCalls.push(path);
        onIngestEntry();
        if (gate) await gate.promise;
        return 1;
      },
      ...over,
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "transcript-watcher-bound-"));
    tracker = TranscriptWatcherTracker.resetForTest();
    ingestCalls = [];
    gate = null;
    entriesSeen = 0;
    entriesWanted = 0;
    entriesDeferred = null;
    clockMs = 1_000_000;
  });

  afterEach(async () => {
    TranscriptWatcherTracker.resetForTest();
    await rm(root, { recursive: true, force: true });
  });

  /**
   * The defect this task exists for, at its narrowest.
   *
   * NEGATIVE CONTROL: on the pre-fix tree the in-flight guard's `return`
   * preceded `recordSessionEvent`, so the second event stamped nothing and this
   * assertion fails. Removing the registry entry between the two calls is the
   * deterministic proxy for that: it makes "the second event stamped liveness"
   * observable without racing two `Date.now()` reads a millisecond apart.
   *
   * Why it matters in production: the stamp feeds `lastEventAt`, and
   * `getLiveSessions` drops any entry outside a 2-minute window. So a path whose
   * ingest hung stopped refreshing its stamp and simply vanished from the live
   * list — the conversation looked idle precisely because it was stuck.
   */
  test("an event arriving while an ingest is in flight still stamps liveness", async () => {
    const session = join(root, "proj-a", "busy.jsonl");
    await writeLines(session, [userLine("a", "2026-08-24T00:00:00.000Z")]);
    const watcher = makeWatcher();

    gate = deferred();
    const first = watcher.processFile(session); // enters, holds inFlight, awaits the gate
    await waitForEntries(1); // the ingest is genuinely in flight now
    // Drop the entry the first call registered, so the next assertion can only
    // pass if the SECOND call re-registers it from the in-flight guard branch.
    tracker.removeSession("busy");
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).not.toContain("busy");

    await watcher.processFile(session); // hits the in-flight guard

    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).toContain("busy");
    // The ingest itself is still correctly skipped — exactly one call.
    expect(ingestCalls).toEqual([session]);

    gate.resolve();
    await first;
  });

  test("an in-flight ingest reports a derived age on /api/health", async () => {
    const session = join(root, "proj-a", "slow.jsonl");
    await writeLines(session, [userLine("a", "2026-08-24T00:00:00.000Z")]);
    const watcher = makeWatcher();

    gate = deferred();
    const pending = watcher.processFile(session);
    await waitForEntries(1);

    // Read the summary 5s after the ingest started, with both clocks injected —
    // the age is the assertion, so it is derived, not slept for.
    const during = tracker.getSummary(clockMs + 5_000);
    expect(during.ingestsInFlight).toBe(1);
    expect(during.oldestIngestInFlightAgeMs).toBe(5_000);

    gate.resolve();
    await pending;

    const after = tracker.getSummary(clockMs + 5_000);
    expect(after.ingestsInFlight).toBe(0);
    expect(after.oldestIngestInFlightAgeMs).toBeNull();
  });

  test("an ingest that never settles is abandoned at the bound and releases the path", async () => {
    const session = join(root, "proj-a", "wedged.jsonl");
    await writeLines(session, [userLine("a", "2026-08-24T00:00:00.000Z")]);
    // Never resolves on its own — the injected timeout is the only way out.
    gate = deferred();
    const watcher = makeWatcher({ timeoutSignal: instantTimeout });

    await watcher.processFile(session);

    const s = tracker.getSummary(clockMs);
    expect(s.ingestsAbandoned).toBe(1);
    // Released, not leaked: the path is no longer reported in flight, so the
    // next event can retry it rather than bouncing off a permanently-held guard.
    expect(s.ingestsInFlight).toBe(0);
    // NOT counted as an error — the abandoned operation may still succeed late,
    // and would then record its own success from inside the ingest.
    expect(s.ingestErrors).toBe(0);
    expect(s.ingestPausedUntil).toBeNull();

    gate.resolve();
  });

  /**
   * PR #3282 R1 (BLOCKING). The tracker's in-flight map was keyed by
   * `agentSessionId`, which is only the jsonl BASENAME — so two files under
   * different project directories collapsed onto one entry: the second start
   * overwrote the first's timestamp and the first settle deleted the shared
   * entry while the other was still running. Both the count and the OLDEST age
   * were wrong, which is precisely the observability this task adds.
   *
   * NEGATIVE CONTROL: keyed by session id, `ingestsInFlight` reads 1 here, not
   * 2, and the age reflects the younger start.
   */
  test("two concurrent ingests sharing a session id are counted separately", async () => {
    // Same basename under different project dirs → same agentSessionId ("dup"),
    // different paths, so the per-path in-flight guard admits both.
    const a = join(root, "proj-a", "dup.jsonl");
    const b = join(root, "proj-b", "dup.jsonl");
    await writeLines(a, [userLine("a", "2026-08-24T00:00:00.000Z")]);
    await writeLines(b, [userLine("b", "2026-08-24T00:00:00.000Z")]);
    const watcher = makeWatcher();

    gate = deferred();
    const p1 = watcher.processFile(a);
    await waitForEntries(1);
    // Advance the clock between the two starts so the reported age can only be
    // right if the OLDER start survived.
    clockMs += 30_000;
    const p2 = watcher.processFile(b);
    await waitForEntries(2);

    const during = tracker.getSummary(clockMs + 1_000);
    expect(during.ingestsInFlight).toBe(2);
    // Oldest = the first start, 31s ago — not the second's 1s.
    expect(during.oldestIngestInFlightAgeMs).toBe(31_000);

    gate.resolve();
    await Promise.all([p1, p2]);
    expect(tracker.getSummary(clockMs).ingestsInFlight).toBe(0);
  });

  /**
   * PR #3282 R1 (BLOCKING). The watcher clears its pause lazily, on the next
   * event — correct for GATING, wrong for the health surface, which would keep
   * reporting an expired pause indefinitely if no further event arrived. A
   * field that misreports its own state is the defect class this task removes,
   * so the surface derives it at read time.
   *
   * NEGATIVE CONTROL: echoing the stored timestamp, the third read below still
   * returns the ISO string rather than null.
   */
  test("ingestPausedUntil goes null at read time once the window elapses, with no further events", () => {
    const pausedUntil = clockMs + 5 * 60_000;
    tracker.setIngestPausedUntil(pausedUntil);

    expect(tracker.getSummary(clockMs).ingestPausedUntil).toBe(new Date(pausedUntil).toISOString());
    // One ms before the horizon: still paused.
    expect(tracker.getSummary(pausedUntil - 1).ingestPausedUntil).not.toBeNull();
    // At and past the horizon: null, without any event having occurred.
    expect(tracker.getSummary(pausedUntil).ingestPausedUntil).toBeNull();
    expect(tracker.getSummary(pausedUntil + 60_000).ingestPausedUntil).toBeNull();
  });

  /**
   * mt#4502. `noteAbandonedIngest` re-armed the pause on EVERY abandon past the
   * threshold. During a pause `processFile` returns before starting any ingest,
   * so no success can reset the streak — while ingests started BEFORE the pause
   * keep timing out, each pushing the horizon a further window out. Measured on
   * the live daemon: 15:13:44Z → 15:14:19Z → 15:14:24Z → 15:14:48Z with
   * `ingestsTriggered`/`ingestsSucceeded` frozen, ending only when the last
   * straggler drained — which is not a bound.
   *
   * NEGATIVE CONTROL: re-arming unconditionally, the final horizon moves by the
   * 60s the clock advances below.
   */
  test("an abandon while already paused does not extend the pause window", async () => {
    const files = ["z", "a", "b", "c"].map((n) => join(root, "proj-a", `${n}.jsonl`));
    for (const f of files) await writeLines(f, [userLine("x", "2026-08-24T00:00:00.000Z")]);

    // A timeout arm whose firing this test controls, one gate per ingest, so a
    // straggler can be made to time out AFTER the pause is already armed.
    const gates: Deferred[] = [];
    const gatedTimeout = async (ms: number) => {
      // Not this test's subject: an ingest that was given up frees its place at once.
      if (ms > INGEST_BOUND_MS) return { timedOut: true } as const;
      const d = deferred();
      gates.push(d);
      await d.promise;
      return { timedOut: true } as const;
    };

    gate = deferred(); // ingests never settle on their own
    const watcher = makeWatcher({ timeoutSignal: gatedTimeout });

    // `z` starts first and stays in flight — the pre-pause straggler.
    const zPending = watcher.processFile(files[0] as string);
    await waitForEntries(1);

    // a, b, c each abandon in turn, tripping the threshold.
    for (let i = 1; i <= 3; i++) {
      const p = watcher.processFile(files[i] as string);
      await waitForEntries(i + 1);
      gates[i]?.resolve();
      await p;
    }

    const armed = tracker.getSummary(clockMs).ingestPausedUntil;
    expect(armed).not.toBeNull();
    expect(tracker.getSummary(clockMs).ingestsAbandoned).toBe(3);

    // Time passes, then the straggler finally times out — still inside the pause.
    clockMs += 60_000;
    gates[0]?.resolve();
    await zPending;

    const after = tracker.getSummary(clockMs);
    expect(after.ingestsAbandoned).toBe(4); // still counted
    expect(after.ingestPausedUntil).toBe(armed); // but NOT extended
  });

  /**
   * The streak must reset on a SETTLED ingest, or a busy stretch interleaved
   * with successes eventually pauses a perfectly healthy watcher.
   *
   * `instantTimeout` cannot express this: `raceAgainstTimeout` adds a `.then`
   * to the operation arm, so an immediately-resolving timeout always wins by a
   * microtask and even an intended success abandons. The gated arm is what
   * makes "the ingest won the race" constructible.
   */
  test("a settled ingest resets the abandon streak, so a busy stretch cannot pause", async () => {
    const files = ["a", "b", "s", "c", "d"].map((n) => join(root, "proj-a", `${n}.jsonl`));
    for (const f of files) await writeLines(f, [userLine("x", "2026-08-24T00:00:00.000Z")]);

    const gates: Deferred[] = [];
    const gatedTimeout = async (ms: number) => {
      // Not this test's subject: an ingest that was given up frees its place at once.
      if (ms > INGEST_BOUND_MS) return { timedOut: true } as const;
      const d = deferred();
      gates.push(d);
      await d.promise;
      return { timedOut: true } as const;
    };
    const watcher = makeWatcher({ timeoutSignal: gatedTimeout });

    /** Run one file to an ABANDON by firing its timeout gate. */
    const abandonOne = async (file: string, nthEntry: number) => {
      gate = deferred(); // this ingest never settles on its own
      const p = watcher.processFile(file);
      await waitForEntries(nthEntry);
      gates[nthEntry - 1]?.resolve();
      await p;
    };

    // Two abandons — one short of the threshold.
    await abandonOne(files[0] as string, 1);
    await abandonOne(files[1] as string, 2);
    expect(tracker.getSummary(clockMs).ingestsAbandoned).toBe(2);

    // One ingest that genuinely settles: clear the ingest gate so it resolves,
    // and never fire its timeout gate, so the operation arm wins the race.
    gate = null;
    await watcher.processFile(files[2] as string);
    expect(tracker.getSummary(clockMs).ingestsAbandoned).toBe(2);

    // Two more abandons. Without the reset these would be the 3rd and 4th
    // CONSECUTIVE and would pause; with it they are the 1st and 2nd.
    await abandonOne(files[3] as string, 4);
    await abandonOne(files[4] as string, 5);

    const s = tracker.getSummary(clockMs);
    expect(s.ingestsAbandoned).toBe(4);
    expect(s.ingestPausedUntil).toBeNull();
  });

  /**
   * PR #3284 R1 (BLOCKING). `isIngestPaused()` lazily clears an expired pause
   * AND resets the streak as a side effect. Testing the threshold before that
   * read meant an abandon arriving just past expiry was judged against the
   * streak the expiry had already cleared, and re-armed the pause immediately —
   * so a single straggler could keep a healthy watcher paused indefinitely, one
   * window at a time. Same latch as mt#4502, one branch over.
   *
   * NEGATIVE CONTROL: counting before reading, the final assertion sees a fresh
   * horizon instead of null.
   */
  test("an abandon arriving after the pause expired starts a fresh streak, it does not re-arm", async () => {
    // The abandon must reach `noteAbandonedIngest` WITHOUT a fresh `processFile`
    // ahead of it — a `processFile` calls `isIngestPaused()` itself and would
    // clear the expired pause (and the streak) before the ingest ever runs, so
    // routing the abandon through one cannot exercise this branch. A straggler
    // started before the pause and timing out after it expires is the only way
    // in, and is exactly the production shape.
    const files = ["z", "a", "b", "c"].map((n) => join(root, "proj-a", `${n}.jsonl`));
    for (const f of files) await writeLines(f, [userLine("x", "2026-08-24T00:00:00.000Z")]);

    const gates: Deferred[] = [];
    const gatedTimeout = async (ms: number) => {
      // Not this test's subject: an ingest that was given up frees its place at once.
      if (ms > INGEST_BOUND_MS) return { timedOut: true } as const;
      const d = deferred();
      gates.push(d);
      await d.promise;
      return { timedOut: true } as const;
    };
    gate = deferred();
    const watcher = makeWatcher({ timeoutSignal: gatedTimeout });

    const zPending = watcher.processFile(files[0] as string);
    await waitForEntries(1);

    for (let i = 1; i <= 3; i++) {
      const p = watcher.processFile(files[i] as string);
      await waitForEntries(i + 1);
      gates[i]?.resolve();
      await p;
    }
    expect(tracker.getSummary(clockMs).ingestPausedUntil).not.toBeNull();

    // The window elapses with no `processFile` in between, so nothing has
    // cleared the streak — it is still at the threshold.
    clockMs += 5 * 60_000 + 1;

    // Now the straggler times out. It is the FIRST abandon of a new window, not
    // the fourth of the old one.
    gates[0]?.resolve();
    await zPending;

    const s = tracker.getSummary(clockMs);
    expect(s.ingestsAbandoned).toBe(4);
    expect(s.ingestPausedUntil).toBeNull();
  });

  test("consecutive abandons pause the ingest path, and the pause lifts on its own", async () => {
    const files = ["a", "b", "c", "d"].map((n) => join(root, "proj-a", `${n}.jsonl`));
    for (const f of files) await writeLines(f, [userLine("x", "2026-08-24T00:00:00.000Z")]);
    gate = deferred();
    const watcher = makeWatcher({ timeoutSignal: instantTimeout });

    // Three abandons trips the threshold.
    for (const f of files.slice(0, 3)) await watcher.processFile(f);

    const paused = tracker.getSummary(clockMs);
    expect(paused.ingestsAbandoned).toBe(3);
    expect(paused.ingestPausedUntil).not.toBeNull();
    expect(ingestCalls).toHaveLength(3);

    // While paused: the event still stamps liveness, but no ingest is attempted.
    await watcher.processFile(files[3] as string);
    expect(ingestCalls).toHaveLength(3);
    expect(tracker.getActiveSessions().map((s) => s.agentSessionId)).toContain("d");

    // Once the window elapses the path resumes without any external prod.
    clockMs += 5 * 60_000 + 1;
    await watcher.processFile(files[3] as string);
    expect(ingestCalls).toHaveLength(4);
    expect(tracker.getSummary(clockMs).ingestPausedUntil).toBeNull();

    gate.resolve();
  });
});

describe("TranscriptWatcher limits how much it ingests at once (mt#5909)", () => {
  let root: string;
  let tracker: TranscriptWatcherTracker;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "transcript-watcher-limit-"));
    tracker = TranscriptWatcherTracker.resetForTest();
  });

  afterEach(async () => {
    TranscriptWatcherTracker.resetForTest();
    await rm(root, { recursive: true, force: true });
  });

  const writeSessions = async (count: number): Promise<string[]> => {
    const paths = Array.from({ length: count }, (_, i) => join(root, "proj", `sess-${i}.jsonl`));
    for (const path of paths) await writeLines(path, [userLine("a", "2026-06-18T00:00:00.000Z")]);
    return paths;
  };

  test.each(["ends", "never ends"])("an ingest that was given up and %s", async (how) => {
    const [hangs, waits] = ["hangs", "waits"].map((name) => join(root, `${name}.jsonl`));
    if (!hangs || !waits) throw new Error("no files");
    for (const file of [hangs, waits]) await writeFile(file, ONE_LINE);
    const begun: string[] = [];
    let end = (): void => {};
    let giveBack = (): void => {};
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      maxConcurrentIngests: 1,
      startTimer: () => () => {},
      // The first bound is over at once, the one for the place when the test says so.
      timeoutSignal: (ms) =>
        ms <= INGEST_BOUND_MS
          ? Promise.resolve({ timedOut: true } as const)
          : new Promise((resolve) => (giveBack = () => resolve({ timedOut: true }))),
      ingestFile: async (file) => {
        begun.push(basename(file, ".jsonl"));
        if (file === hangs) await new Promise<void>((resolve) => (end = resolve));
        return 1;
      },
    });

    await watcher.processFile(hangs);
    await appendFile(hangs, ONE_LINE);
    await watcher.processFile(hangs); // it still runs, so it is not begun again
    const second = watcher.processFile(waits);
    await Bun.sleep(20);
    expect(begun).toEqual(["hangs"]);
    expect(tracker.getSummary(Date.now()).ingestsInFlight).toBe(1);

    if (how === "ends") end();
    else giveBack();
    await second;
    expect(begun).toEqual(["hangs", "waits"]);
    await Bun.sleep(1);
    expect(tracker.getSummary(Date.now()).ingestsInFlight).toBe(0);
  });

  test("chats that turn out to need more than their new lines queue as whole chats", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const tails = new ChatTails();
    let [running, most] = [0, 0];
    const whole: string[] = [];
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      tails,
      ingestFile: async (file, onlyNewLines) => {
        const name = basename(file, ".jsonl");
        tails.forget(name); // as the ingest does, which takes out what is kept
        if (onlyNewLines) throw new NeedsWholeChatError();
        most = Math.max(most, ++running);
        await Bun.sleep(5);
        running--;
        whole.push(name);
        return 1;
      },
    });
    for (const name of names) {
      tails.keep(name, { lastOrdinal: 0, launchKnown: false }, [], 0);
      await writeFile(join(root, `${name}.jsonl`), ONE_LINE);
    }

    await Promise.all(names.map((name) => watcher.processFile(join(root, `${name}.jsonl`))));
    expect(whole.sort()).toEqual(names);
    expect(most).toBe(2);
  });

  test("nothing begins after a stop, neither what waits nor what is to be tried again", async () => {
    const [first, second] = ["first", "second"].map((name) => join(root, `${name}.jsonl`));
    if (!first || !second) throw new Error("no files");
    for (const file of [first, second]) await writeFile(file, ONE_LINE);
    const begun: string[] = [];
    let timers = 0;
    let fail = (): void => {};
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      maxConcurrentIngests: 1,
      startTimer: () => {
        timers++;
        return () => {};
      },
      ingestFile: async (file) => {
        begun.push(basename(file, ".jsonl"));
        await new Promise<never>((_, reject) => (fail = () => reject(new RetryIngestLaterError())));
        return 1;
      },
    });

    const work = [first, second].map((file) => watcher.processFile(file));
    while (begun.length === 0) await Bun.sleep(1);
    watcher.stop();
    fail();
    await Promise.all(work);
    // No name: each file is looked up on disk before it queues, so either can begin first.
    expect({ begun: begun.length, timers }).toEqual({ begun: 1, timers: 0 });
  });

  test("new lines of a known chat do not wait for whole chats", async () => {
    const [large, larger, small] = ["large", "larger", "small"].map((name) =>
      join(root, `${name}.jsonl`)
    );
    const tails = new ChatTails();
    tails.keep("small", { lastOrdinal: 0, launchKnown: false }, [], 0);
    const ingested: string[] = [];
    let release = (): void => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      tails,
      ingestFile: async (file) => {
        if (file !== small) await released;
        ingested.push(basename(file, ".jsonl"));
        return 1;
      },
    });

    const files = [large, larger, small].filter((file) => file !== undefined);
    for (const file of files) await writeFile(file, ONE_LINE);
    const wholeChats = [large, larger].map((file) => watcher.processFile(file ?? ""));
    await watcher.processFile(small ?? "");
    expect(ingested).toEqual(["small"]);

    release();
    await Promise.all(wholeChats);
    expect(ingested.sort()).toEqual(["large", "larger", "small"]);
  });

  test("many files that change together are ingested two at a time, and each one is ingested", async () => {
    const paths = await writeSessions(12);
    let running = 0;
    let mostAtOnce = 0;
    const ingested: string[] = [];
    // No ingest ends before every file has either started or queued, so a missing limit shows.
    const allArrived = async () => {
      for (;;) {
        const load = tracker.describeIngests(() => 0);
        if (ingested.length + load.running.length + load.waiting === paths.length) return;
        await Bun.sleep(1);
      }
    };
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      ingestFile: async (path) => {
        running++;
        mostAtOnce = Math.max(mostAtOnce, running);
        if (ingested.length === 0) await allArrived();
        ingested.push(path);
        running--;
        return 1;
      },
    });

    await Promise.all(paths.map((path) => watcher.processFile(path)));

    expect(mostAtOnce).toBe(2);
    expect(ingested.sort()).toEqual([...paths].sort());
  });

  test("a failed ingest gives its place to the next file", async () => {
    const paths = await writeSessions(5);
    const ingested: string[] = [];
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      maxConcurrentIngests: 1,
      ingestFile: async (path) => {
        ingested.push(path);
        throw new Error("made-up failure");
      },
    });

    await Promise.allSettled(paths.map((path) => watcher.processFile(path)));

    expect(ingested.sort()).toEqual([...paths].sort());
  });

  test("a file that grew during its ingest is ingested again without a further event", async () => {
    const [session] = await writeSessions(1);
    if (!session) throw new Error("no session");
    let ingests = 0;
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      ingestFile: async () => {
        ingests++;
        if (ingests === 1) {
          await appendFile(session, `${userLine("b", "2026-06-18T00:00:01.000Z")}\n`);
          await watcher.processFile(session); // the event for that append
        }
        return 1;
      },
    });

    await watcher.processFile(session);

    expect(ingests).toBe(2);
  });

  test("a failed ingest is tried again later, once, and with the same lines", async () => {
    const [session] = await writeSessions(1);
    if (!session) throw new Error("no session");
    const timers: Array<{ run: () => Promise<void>; ms: number }> = [];
    let databaseUp = false;
    let ingests = 0;
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      startTimer: (run, ms) => {
        timers.push({ run, ms });
        return () => {};
      },
      ingestFile: async () => {
        ingests++;
        if (!databaseUp) throw new RetryIngestLaterError();
        return 1;
      },
    });

    await watcher.processFile(session);
    await watcher.processFile(session); // a second event while the retry is due
    expect(ingests).toBe(2);
    expect(timers).toHaveLength(1);
    expect(tracker.getActiveSessions()[0]?.lastIngestAt).toBeNull();

    databaseUp = true;
    await timers[0]?.run();

    expect(ingests).toBe(3);
    expect(tracker.getActiveSessions()[0]?.lastIngestAt).not.toBeNull();
    expect(timers).toHaveLength(1);
  });

  test("a file whose ingest was given up is tried again, also after the pause that follows", async () => {
    const [session] = await writeSessions(1);
    if (!session) throw new Error("no session");
    const timers: Array<() => Promise<void>> = [];
    let clockMs = 0;
    let answers = false;
    let ingests = 0;
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      now: () => clockMs,
      startTimer: (run) => {
        timers.push(run);
        return () => {};
      },
      timeoutSignal: () =>
        answers ? new Promise<never>(() => {}) : Promise.resolve({ timedOut: true } as const),
      ingestFile: async () => {
        ingests++;
        if (!answers) await new Promise<never>(() => {});
        return 1;
      },
    });

    await watcher.processFile(session);
    await timers[0]?.();
    await timers[1]?.(); // the third ingest that is given up starts the pause
    expect(ingests).toBe(3);
    expect(tracker.getSummary(clockMs).ingestPausedUntil).not.toBeNull();

    await timers[2]?.(); // still pausing: no ingest, but the file is not forgotten
    expect(ingests).toBe(3);

    answers = true;
    clockMs = 6 * 60_000;
    await timers[3]?.();
    expect(ingests).toBe(4);
    expect(tracker.getActiveSessions()[0]?.lastIngestAt).not.toBeNull();
    expect(timers).toHaveLength(4);
  });

  test("the tracker names the running ingests and counts the waiting ones", async () => {
    const paths = await writeSessions(3);
    const release = deferred();
    const entered = deferred();
    const watcher = new TranscriptWatcher({
      claudeProjectsDir: root,
      tracker,
      maxConcurrentIngests: 1,
      now: () => 1_000,
      ingestFile: async () => {
        entered.resolve();
        await release.promise;
        return 1;
      },
    });

    const all = Promise.all(paths.map((path) => watcher.processFile(path)));
    await entered.promise;
    while (tracker.describeIngests(() => 0, 1_000).waiting < 2) await Bun.sleep(1);
    const load = tracker.describeIngests(() => 3 * 1024 * 1024, 5_000);
    release.resolve();
    await all;

    expect(load.running).toEqual([
      { file: expect.stringMatching(/^sess-\d\.jsonl$/), megabytes: 3, ageMs: 4_000 },
    ]);
    expect(load.waiting).toBe(2);
    expect(load.waitingMegabytes).toBe(6);
    expect(tracker.describeIngests(() => 0, 5_000)).toEqual({
      running: [],
      waiting: 0,
      waitingMegabytes: 0,
    });
  });
});
