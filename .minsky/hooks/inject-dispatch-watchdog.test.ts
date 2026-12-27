/* eslint-disable custom/no-real-fs-in-tests -- test infrastructure: the readCache tests
   exercise the REAL fs.existsSync/readFileSync pair readCache() calls, specifically to pin
   the missing-vs-malformed distinction (R1 non-blocking #1); mocking fs would defeat the
   point of testing that distinction against real filesystem semantics. The mt#5610 tests
   run the hook against a real state dir, because the record that several conversations
   share, and its lock, are files. */
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  parseDispatchWatchdogCache,
  formatDispatchWatchdogState,
  formatUnattendedDispatches,
  readCache,
  run,
  RECOGNIZED_ACTIVITY_SOURCES,
  UNATTENDED_NOTICE_INTERVAL_MS,
  type DispatchWatchdogCacheRecord,
} from "./inject-dispatch-watchdog";
import { DISPATCH_WATCHDOG_ACTIVITY_SOURCES } from "../../src/cockpit/dispatch-watchdog";
import { GUARD_REGISTRY } from "./registry";

const NOW = "2026-07-07T12:00:00.000Z";
const OWNER = "2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";

function cacheAt(
  flags: DispatchWatchdogCacheRecord["flags"] = [],
  over: Partial<DispatchWatchdogCacheRecord> = {}
): DispatchWatchdogCacheRecord {
  return {
    checkedAt: NOW,
    staleMs: 30 * 60 * 1000,
    flags,
    ...over,
  };
}

function flag(over: Partial<DispatchWatchdogCacheRecord["flags"][number]> = {}) {
  return {
    taskId: "mt#2646",
    subagentSessionId: "session-1",
    agentType: "implementer",
    taskStatus: "IN-PROGRESS",
    startedAt: "2026-07-07T11:00:00.000Z",
    lastActivityAt: "2026-07-07T11:00:00.000Z",
    staleForMs: 60 * 60 * 1000,
    activitySource: "dispatch-start" as const,
    invocationId: "row-1",
    ownerConversationId: OWNER,
    ownerGone: false,
    ...over,
  };
}

describe("parseDispatchWatchdogCache", () => {
  test("parses a valid record with flags", () => {
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([flag()])));
    expect(rec).toEqual(cacheAt([flag()]));
  });

  test("parses a valid record with no flags", () => {
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([])));
    expect(rec?.flags).toEqual([]);
  });

  test("returns null on malformed JSON", () => {
    expect(parseDispatchWatchdogCache("{not json")).toBeNull();
  });

  test("returns null when checkedAt is missing/empty", () => {
    expect(parseDispatchWatchdogCache(JSON.stringify({ staleMs: 100, flags: [] }))).toBeNull();
    expect(
      parseDispatchWatchdogCache(JSON.stringify({ checkedAt: "", staleMs: 100, flags: [] }))
    ).toBeNull();
  });

  test("returns null when staleMs is not a finite number", () => {
    expect(
      parseDispatchWatchdogCache(JSON.stringify({ checkedAt: "x", staleMs: "100", flags: [] }))
    ).toBeNull();
  });

  test("returns null when flags is not an array", () => {
    expect(
      parseDispatchWatchdogCache(JSON.stringify({ checkedAt: "x", staleMs: 100, flags: {} }))
    ).toBeNull();
  });

  test("skips malformed individual flag entries but keeps the well-formed ones", () => {
    const rec = parseDispatchWatchdogCache(
      // The second entry is malformed BY DESIGN — that is what this test asserts
      // the parser skips — so it is cast in rather than completed (mt#2900).
      JSON.stringify(
        cacheAt([
          flag(),
          { taskId: "mt#1" } as unknown as NonNullable<Parameters<typeof cacheAt>[0]>[number],
        ])
      )
    );
    expect(rec?.flags).toHaveLength(1);
    expect(rec?.flags[0]?.taskId).toBe("mt#2646");
  });

  test("normalizes a missing subagentSessionId to null", () => {
    const raw = { ...flag() };
    delete (raw as Record<string, unknown>).subagentSessionId;
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([raw as never])));
    expect(rec?.flags[0]?.subagentSessionId).toBeNull();
  });

  // mt#3172: a cache file written by a producer build that predates the
  // activitySource field (rollout window) must not drop the whole flag.
  test("normalizes a missing activitySource to 'dispatch-start'", () => {
    const raw = { ...flag() };
    delete (raw as Record<string, unknown>).activitySource;
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([raw as never])));
    expect(rec?.flags[0]?.activitySource).toBe("dispatch-start");
  });

  test("preserves a recognized non-default activitySource", () => {
    const rec = parseDispatchWatchdogCache(
      JSON.stringify(cacheAt([flag({ activitySource: "presence" })]))
    );
    expect(rec?.flags[0]?.activitySource).toBe("presence");
  });

  // mt#3193: "workspace-mtime" must be preserved, not normalized away — an
  // operator reading the banner needs to see the NEW signal name, not have
  // it silently collapse to "dispatch-start" (which would misreport WHY a
  // dispatch was flagged healthy/stale).
  test("preserves the mt#3193 'workspace-mtime' activitySource", () => {
    const rec = parseDispatchWatchdogCache(
      JSON.stringify(cacheAt([flag({ activitySource: "workspace-mtime" })]))
    );
    expect(rec?.flags[0]?.activitySource).toBe("workspace-mtime");
  });

  test("normalizes an unrecognized activitySource value to 'dispatch-start'", () => {
    const raw = { ...flag(), activitySource: "not-a-real-source" };
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([raw as never])));
    expect(rec?.flags[0]?.activitySource).toBe("dispatch-start");
  });
});

describe("parseDispatchWatchdogCache: the owner (mt#5610)", () => {
  test("a cache from a producer without the owner fields names no owner", () => {
    const raw: Record<string, unknown> = { ...flag() };
    delete raw.invocationId;
    delete raw.ownerConversationId;
    delete raw.ownerGone;
    const rec = parseDispatchWatchdogCache(JSON.stringify(cacheAt([raw as never])));
    expect(rec?.flags[0]).toMatchObject({
      invocationId: null,
      ownerConversationId: null,
      ownerGone: true,
    });
  });
});

describe("who is told about a silent dispatch (mt#5610)", () => {
  const STATE_DIR_VAR = "MINSKY_STATE_DIR";
  const NOW_MS = Date.parse(NOW);
  const OTHERS = ["chat-b", "chat-c", "chat-d"];
  const OWNER_NOTE = "DISPATCH WATCHDOG";
  const OTHERS_NOTE = "UNATTENDED DISPATCH";
  let savedStateDir: string | undefined;
  let stateDir: string;

  beforeEach(() => {
    savedStateDir = process.env[STATE_DIR_VAR];
    stateDir = mkdtempSync(join(tmpdir(), "mt5610-watchdog-"));
    process.env[STATE_DIR_VAR] = stateDir;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env[STATE_DIR_VAR];
    else process.env[STATE_DIR_VAR] = savedStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  });

  const noticesPath = () => join(stateDir, "dispatch-watchdog-notices.json");
  const writeFlags = (...flags: DispatchWatchdogCacheRecord["flags"]) =>
    writeFileSync(join(stateDir, "dispatch-watchdog-cache.json"), JSON.stringify(cacheAt(flags)));
  /** What one conversation gets with a prompt sent at `atMs`. */
  const prompt = (conversationId: string, atMs: number = NOW_MS) =>
    run(
      { session_id: conversationId, cwd: "/work", hook_event_name: "UserPromptSubmit" },
      undefined,
      atMs
    );

  test("the owner is told with every prompt, and no other conversation is", () => {
    writeFlags(flag());
    for (const atMs of [NOW_MS, NOW_MS + 1000]) {
      expect(prompt(OWNER, atMs)?.additionalContext).toContain(OWNER_NOTE);
      for (const other of OTHERS) expect(prompt(other, atMs)).toBeNull();
    }
  });

  test("the owner is recognised whatever the case of the recorded id", () => {
    writeFlags(flag({ ownerConversationId: OWNER.toUpperCase() }));
    expect(prompt(OWNER)?.additionalContext).toContain(OWNER_NOTE);
  });

  test("without a reachable owner one conversation is told, then one more after the interval", () => {
    for (const orphan of [
      flag({ invocationId: "unknown-owner", ownerConversationId: null, ownerGone: true }),
      flag({ invocationId: "gone-owner", ownerGone: true }),
    ]) {
      writeFlags(orphan);
      const told = (atMs: number) =>
        OTHERS.filter((other) => prompt(other, atMs)?.additionalContext?.includes(OTHERS_NOTE));

      expect(told(NOW_MS)).toEqual(["chat-b"]);
      expect(told(NOW_MS + UNATTENDED_NOTICE_INTERVAL_MS - 1)).toEqual([]);
      expect(told(NOW_MS + UNATTENDED_NOTICE_INTERVAL_MS)).toEqual(["chat-b"]);
    }
  });

  test("an owner thought to be gone still gets its own note when it returns", () => {
    writeFlags(flag({ ownerGone: true }));
    expect(prompt("chat-b")?.additionalContext).toContain(OTHERS_NOTE);
    expect(prompt(OWNER)?.additionalContext).toContain(OWNER_NOTE);
  });

  test("a conversation with its own flag leaves the unattended one to the next conversation", () => {
    writeFlags(
      flag(),
      flag({ invocationId: "row-2", taskId: "mt#2647", ownerConversationId: null, ownerGone: true })
    );
    const own = prompt(OWNER)?.additionalContext;
    expect(own).toContain("mt#2646");
    expect(own).not.toContain("mt#2647");
    const other = prompt("chat-b")?.additionalContext;
    expect(other).toContain("mt#2647");
    expect(other).not.toContain("mt#2646");
  });

  test("dispatches one note has no room for go to the next conversation", () => {
    const orphans = Array.from({ length: 7 }, (_, i) =>
      flag({ invocationId: `row-${i}`, taskId: `mt#${3000 + i}`, ownerGone: true })
    );
    writeFlags(...orphans);
    const named = (conversationId: string): string[] =>
      prompt(conversationId)?.additionalContext?.match(/mt#30\d\d/g) ?? [];
    expect(named("chat-b")).toEqual(orphans.slice(0, 5).map((f) => f.taskId));
    expect(named("chat-c")).toEqual(orphans.slice(5).map((f) => f.taskId));
    expect(named("chat-d")).toEqual([]);
  });

  test("the shared record drops dispatches that are no longer flagged", () => {
    writeFlags(flag({ invocationId: "old", ownerGone: true }));
    prompt("chat-b");
    writeFlags(flag({ invocationId: "new", ownerGone: true }));
    prompt("chat-b");
    expect(JSON.parse(readFileSync(noticesPath(), "utf8"))).toEqual({ new: NOW });
  });

  test("when the record cannot be written, nothing is shown and the reason is audited", () => {
    writeFlags(flag({ ownerGone: true }));
    mkdirSync(noticesPath());
    const outcome = prompt("chat-b");
    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.auditLines?.join("")).toContain("unattended note held back");
  });
});

describe("formatUnattendedDispatches (mt#5610)", () => {
  test("tells the reader to inform the user, not to recover it", () => {
    const out = formatUnattendedDispatches(cacheAt([flag({ ownerGone: true })]));
    expect(out).toContain("They are not yours");
    expect(out).toContain("Tell the user");
    expect(out).toContain("--close-reason");
    expect(formatUnattendedDispatches(cacheAt([]))).toBeNull();
  });
});

describe("formatDispatchWatchdogState", () => {
  test("null cache -> silent (no known-flaggable state yet)", () => {
    expect(formatDispatchWatchdogState(null)).toBeNull();
  });

  test("empty flags -> silent (nothing stalled)", () => {
    expect(formatDispatchWatchdogState(cacheAt([]))).toBeNull();
  });

  test("non-empty flags -> warning naming the task, status, and staleness age", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag()]));
    expect(out).toMatch(/DISPATCH WATCHDOG/);
    expect(out).toMatch(/mt#2646/);
    expect(out).toMatch(/IN-PROGRESS/);
    expect(out).toMatch(/1h/);
    expect(out).toMatch(/session-1/);
  });

  test("points at tasks.dispatch-recover (mt#2831) and the /orchestrate resume protocol", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag()]));
    expect(out).toMatch(/tasks\.dispatch-recover/);
    expect(out).toMatch(/continuationPrompt/);
    expect(out).toMatch(/orchestrate/);
    expect(out).toMatch(/escalate/);
    // mt#5610: the way to end the note, and the two results that are not a recovery.
    expect(out).toMatch(/closeReason/);
    expect(out).toMatch(/`finished` \/ `indeterminate`/);
  });

  test("a missing subagentSessionId renders a readable placeholder, not 'null'", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag({ subagentSessionId: null })]));
    expect(out).toMatch(/\(no session id\)/);
  });

  // mt#3172 AT3: the banner names the freshest signal consulted per flagged
  // dispatch (parity with tasks.dispatch-recover's activitySource field).
  test("AT3: the banner names the flag's activitySource", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag({ activitySource: "presence" })]));
    expect(out).toMatch(/source=presence/);
  });

  test("AT3: a dispatch-start-only flag names 'dispatch-start' as its source", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag({ activitySource: "dispatch-start" })]));
    expect(out).toMatch(/source=dispatch-start/);
  });

  // mt#3193: the banner names the new workspace-mtime signal too — an
  // operator seeing this flag knows a non-MCP file write, not a commit or
  // MCP tool call, was the freshest evidence.
  test("mt#3193: the banner names the flag's 'workspace-mtime' activitySource", () => {
    const out = formatDispatchWatchdogState(cacheAt([flag({ activitySource: "workspace-mtime" })]));
    expect(out).toMatch(/source=workspace-mtime/);
  });

  test("multiple flags each get their own line", () => {
    const out = formatDispatchWatchdogState(
      cacheAt([flag({ taskId: "mt#1" }), flag({ taskId: "mt#2" })])
    );
    expect(out).toMatch(/mt#1/);
    expect(out).toMatch(/mt#2/);
    expect(out).toMatch(/2 in-flight subagent dispatch/);
  });

  // mt#3485: the per-dispatch block was the only part of this banner that
  // scaled with input, which made its declared attentionCost a sample rather
  // than a bound. Capping the enumeration makes a real bound computable.
  describe("mt#3485: the per-dispatch enumeration is capped", () => {
    const manyFlags = (n: number) =>
      Array.from({ length: n }, (_, i) => flag({ taskId: `mt#${3000 + i}` }));

    test("at or below the cap, every flag is enumerated and nothing is elided", () => {
      const out = formatDispatchWatchdogState(cacheAt(manyFlags(5)));
      for (let i = 0; i < 5; i++) expect(out).toMatch(new RegExp(`mt#${3000 + i}\\b`));
      expect(out).not.toMatch(/more \(/);
    });

    test("above the cap, the excess is elided and NAMED — never silently dropped", () => {
      const out = formatDispatchWatchdogState(cacheAt(manyFlags(12)));
      // The count in the header still reports the TRUE total, so a reader is
      // never misled about how many dispatches are flagged.
      expect(out).toMatch(/12 in-flight subagent dispatch/);
      expect(out).toMatch(/\+7 more \(5 of 12 shown\)/);
      expect(out).toMatch(/mt#3004\b/);
      expect(out).not.toMatch(/mt#3005\b/);
    });

    test("the capped render stays within the guard's declared attentionCost ceiling", () => {
      // The whole point of the cap: this assertion could not hold for ANY flag
      // count before mt#3485, because the banner grew without limit. Asserted
      // against the registry's real annotation, not a copy of the number, so
      // lowering the annotation without re-checking the bound fails here.
      const registration = GUARD_REGISTRY.find((r) => r.name === "inject-dispatch-watchdog");
      if (!registration) throw new Error("inject-dispatch-watchdog is missing from the registry");
      const declared = registration.attentionCost?.denialMessageSizeChars;
      expect(typeof declared).toBe("number");

      // PR #2499 R1: probe the STRUCTURAL maximum, not just a big flag count.
      // Past the cap the flag count stops mattering, so the only remaining
      // variation is per-field WIDTH — a run of 200 default-width flags would
      // pass while a 6-flag run of wide ones exceeded the ceiling. Saturating
      // every field makes this a real upper-bound check: the longest agentType
      // in `.claude/agents`, a full-UUID sessionId, the `unknown` age string
      // (staleForMs < 0), the longest activitySource, and the widest task id.
      const widest = (i: number) =>
        flag({
          taskId: "md#123456",
          agentType: "claude-code-guide",
          subagentSessionId: `9f8e7d6c-1a2b-4c3d-8e9f-${String(i).padStart(12, "0")}`,
          taskStatus: "IN-PROGRESS",
          activitySource: "workspace-mtime",
          staleForMs: -1,
        });

      // Flat past the cap: 6 and 1000 must render the same length, which is
      // what "the size no longer scales with fleet activity" actually means.
      const atSix = formatDispatchWatchdogState(
        cacheAt(Array.from({ length: 6 }, (_, i) => widest(i)))
      );
      const atThousand = formatDispatchWatchdogState(
        cacheAt(Array.from({ length: 1000 }, (_, i) => widest(i)))
      );
      expect(atSix).not.toBeNull();
      expect(atThousand).not.toBeNull();
      // Only the "+N more" count digits differ between the two.
      expect((atThousand as string).length - (atSix as string).length).toBeLessThan(20);
      expect((atThousand as string).length).toBeLessThanOrEqual(declared as number);

      // mt#5610: the note to other conversations stays under the same ceiling.
      const unattended = formatUnattendedDispatches(
        cacheAt(Array.from({ length: 1000 }, (_, i) => widest(i)))
      );
      expect((unattended as string).length).toBeLessThanOrEqual(declared as number);
    });
  });
});

describe("readCache (R1 non-blocking #1: missing vs malformed distinction)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempCachePath(): string {
    const dir = mkdtempSync(join(tmpdir(), "mt2646-readcache-"));
    tempDirs.push(dir);
    return join(dir, "dispatch-watchdog-cache.json");
  }

  test("missing: a nonexistent cache path -> kind 'missing'", () => {
    const result = readCache(tempCachePath()); // never written
    expect(result.kind).toBe("missing");
  });

  test("ok: a well-formed cache file -> kind 'ok' with the parsed record", () => {
    const path = tempCachePath();
    const record = cacheAt([flag()]);
    writeFileSync(path, JSON.stringify(record));

    const result = readCache(path);
    expect(result.kind).toBe("ok");
    expect(result.kind === "ok" && result.record).toEqual(record);
  });

  test("malformed: a present-but-unparseable cache file -> kind 'malformed', distinct from 'missing'", () => {
    const path = tempCachePath();
    writeFileSync(path, "{not valid json");

    const result = readCache(path);
    expect(result.kind).toBe("malformed");
  });

  test("malformed: valid JSON that fails schema validation -> kind 'malformed'", () => {
    const path = tempCachePath();
    writeFileSync(path, JSON.stringify({ notTheRightShape: true }));

    const result = readCache(path);
    expect(result.kind).toBe("malformed");
  });
});

// PR #2307 R1 non-blocking: this hook duplicates the producer's
// DispatchWatchdogActivitySource union as its own
// DispatchWatchdogActivitySourceRecord (module-graph-isolation convention —
// see this file's own header comment on why it can't just import the type).
// A TS union has no runtime representation to diff automatically, so this
// test cross-imports each side's runtime-reflectable const array and
// asserts SET EQUALITY — the mechanical guard against exactly the drift
// that produced the original bug this PR fixes (this hook silently
// normalized "workspace-mtime" to "dispatch-start" before the mt#3193 fix
// landed, because it simply didn't know the new value existed).
describe("activitySource vocabulary parity with the producer (PR #2307 R1 non-blocking)", () => {
  test("RECOGNIZED_ACTIVITY_SOURCES (hook) matches DISPATCH_WATCHDOG_ACTIVITY_SOURCES (producer) exactly", () => {
    const hookSet = new Set<string>(RECOGNIZED_ACTIVITY_SOURCES);
    const producerSet = new Set<string>(DISPATCH_WATCHDOG_ACTIVITY_SOURCES);

    const missingFromHook = [...producerSet].filter((v) => !hookSet.has(v));
    const missingFromProducer = [...hookSet].filter((v) => !producerSet.has(v));

    expect(missingFromHook).toEqual([]);
    expect(missingFromProducer).toEqual([]);
  });
});
