/**
 * Tests for the prepare-only Claude worker handoff (mt#5591).
 *
 * Every dependency — session store, session start, task lookup, clock, environment
 * and diagnostics sink — is injected with synthetic data. Nothing here touches a real
 * session, process, model or credential.
 */
import { describe, expect, test } from "bun:test";
import { ValidationError } from "../errors";
import { CloveStartError } from "../session/clove/workspace";
import { SessionStatus } from "../session/types";
import {
  CLAUDE_HANDOFF_MAX_PROMPT_CHARS,
  prepareClaudeHandoff,
  resolveHandoffCaller,
  type ClaudeHandoffDeps,
  type ClaudeHandoffInput,
  type HandoffSession,
  type HandoffStartedSession,
} from "./claude-handoff";
import {
  compileWarning,
  MANUAL_COMPILE_COMMAND,
  NOT_A_MINSKY_CHECKOUT,
  skippedSourcesWarning,
  type CheckoutCompileOutcome,
} from "../compile/run-checkout-compile";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const R_UNVERIFIED = "session-unverified";
const R_NOT_READY = "workspace-not-ready";
const R_DEPS = "dependencies-failed";
const R_START_FAILED = "session-start-failed";
const TASK = "mt#9001";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_DIR = "/synthetic/sessions/11111111-2222-4333-8444-555555555555";
const CODEX_ID = "com.openai.codex:conv:abc123";
const CLAUDE_ID = "com.anthropic.claude-code:conv:abc123";
const UNKNOWN_ID = "unknown:conv:abc123";

const premise = {
  claim: "the task spec is current and fully specifies the work",
  falsifier: "the spec cites a task whose status changed after it was written",
  evidence: "tasks_spec_get shows no changed refs and all criteria are checkable",
};

function input(overrides: Partial<ClaudeHandoffInput> = {}): ClaudeHandoffInput {
  return {
    taskId: TASK,
    instructions: "Implement the feature described in the spec, test first.",
    premise,
    callerAgentId: CODEX_ID,
    ...overrides,
  };
}

interface Harness {
  deps: ClaudeHandoffDeps;
  calls: { start: string[]; find: string[]; diagnostics: string[] };
  sessions: Map<string, HandoffSession>;
  /** Mutable workspace state, so a test can remediate between retries. */
  state: { workspaceReady: boolean; dependenciesReady: boolean };
}

function harness(
  opts: {
    sessions?: HandoffSession[];
    taskStatus?: string | null;
    taskKind?: string;
    workspaceReady?: boolean;
    dependenciesReady?: boolean;
    lastActivityMs?: number | null;
    activityError?: string;
    startImpl?: (taskId: string, h: Harness) => Promise<HandoffStartedSession>;
    env?: NodeJS.ProcessEnv;
  } = {}
): Harness {
  const sessions = new Map<string, HandoffSession>();
  for (const s of opts.sessions ?? []) sessions.set(s.taskId, s);
  const calls = { start: [] as string[], find: [] as string[], diagnostics: [] as string[] };
  const h: Harness = {
    calls,
    sessions,
    state: {
      workspaceReady: opts.workspaceReady ?? true,
      dependenciesReady: opts.dependenciesReady ?? true,
    },
    deps: undefined as unknown as ClaudeHandoffDeps,
  };
  h.deps = {
    env: opts.env ?? {},
    now: () => NOW,
    task: async () => {
      const status = opts.taskStatus === undefined ? "READY" : opts.taskStatus;
      return status === null ? null : { status, kind: opts.taskKind };
    },
    workspaceReady: async () => h.state.workspaceReady,
    dependenciesReady: async () => h.state.dependenciesReady,
    lastSessionActivityMs: async () => {
      if (opts.activityError) throw new Error(opts.activityError);
      return opts.lastActivityMs ?? null;
    },
    findSessionByTask: async (taskId) => {
      calls.find.push(taskId);
      return sessions.get(taskId) ?? null;
    },
    startSession: async (taskId) => {
      calls.start.push(taskId);
      if (opts.startImpl) return opts.startImpl(taskId, h);
      const created: HandoffSession = {
        sessionId: SESSION_ID,
        taskId,
        status: SessionStatus.CREATED,
      };
      sessions.set(taskId, created);
      return { sessionId: SESSION_ID };
    },
    resolveSessionDir: async () => SESSION_DIR,
    diagnostics: (line) => calls.diagnostics.push(line),
  };
  return h;
}

describe("resolveHandoffCaller", () => {
  test("recognizes Codex, Claude and unknown agent ids", () => {
    expect(resolveHandoffCaller({ callerAgentId: CODEX_ID, env: {} })).toBe("codex");
    expect(resolveHandoffCaller({ callerAgentId: CLAUDE_ID, env: {} })).toBe("claude-code");
    expect(resolveHandoffCaller({ callerAgentId: UNKNOWN_ID, env: {} })).toBe("unknown");
    expect(resolveHandoffCaller({ callerAgentId: "garbage", env: {} })).toBe("unknown");
  });

  test("a supplied caller id wins over the process environment", () => {
    const env = { CLAUDECODE: "1" };
    expect(resolveHandoffCaller({ callerAgentId: CODEX_ID, env })).toBe("codex");
    expect(resolveHandoffCaller({ callerAgentId: UNKNOWN_ID, env })).toBe("unknown");
  });

  test("with no caller id the environment decides, and nothing is guessed", () => {
    expect(resolveHandoffCaller({ env: { CODEX_THREAD_ID: "t" } })).toBe("codex");
    expect(resolveHandoffCaller({ env: { CODEX_SESSION_ID: "t" } })).toBe("codex");
    expect(resolveHandoffCaller({ env: { CLAUDECODE: "1" } })).toBe("claude-code");
    expect(resolveHandoffCaller({ env: {} })).toBe("unknown");
    expect(resolveHandoffCaller({ callerAgentId: null, env: {} })).toBe("unknown");
  });
});

describe("prepareClaudeHandoff — gates", () => {
  test("rejects a missing or thin premise before any side effect", async () => {
    const h = harness();
    await expect(
      prepareClaudeHandoff(
        input({ premise: { claim: "ok", falsifier: "ok", evidence: "ok" } }),
        h.deps
      )
    ).rejects.toThrow(ValidationError);
    await expect(
      prepareClaudeHandoff(input({ premise: undefined as never }), h.deps)
    ).rejects.toThrow(ValidationError);
    expect(h.calls.start).toEqual([]);
    expect(h.calls.find).toEqual([]);
  });

  test("an unknown caller is blocked with the next usable step and no side effect", async () => {
    const h = harness();
    for (const callerAgentId of [UNKNOWN_ID, null]) {
      const result = await prepareClaudeHandoff(input({ callerAgentId }), h.deps);
      expect(result.status).toBe("blocked");
      if (result.status !== "blocked") throw new Error("unreachable");
      expect(result.reason).toBe("unknown-caller");
      expect(result.nextStep.length).toBeGreaterThan(20);
      expect(result.nextStep).toContain("session_start");
    }
    expect(h.calls.start).toEqual([]);
    expect(h.calls.find).toEqual([]);
  });

  test("a missing task is blocked and creates nothing", async () => {
    const h = harness({ taskStatus: null });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: "task-not-found" });
    expect(h.calls.start).toEqual([]);
  });

  test("a terminal task is blocked with a next step", async () => {
    for (const taskStatus of ["DONE", "CLOSED"]) {
      const h = harness({ taskStatus });
      const result = await prepareClaudeHandoff(input(), h.deps);
      expect(result).toMatchObject({ status: "blocked", reason: "task-terminal" });
      expect(h.calls.start).toEqual([]);
    }
  });

  test("an instructions body over the prompt bound is blocked, not truncated", async () => {
    const h = harness();
    const result = await prepareClaudeHandoff(
      input({ instructions: "x".repeat(CLAUDE_HANDOFF_MAX_PROMPT_CHARS + 1) }),
      h.deps
    );
    expect(result).toMatchObject({ status: "blocked", reason: "prompt-too-large" });
    if (result.status !== "blocked") throw new Error("unreachable");
    expect(result.nextStep).toContain("spec");
  });
});

describe("prepareClaudeHandoff — prepared handoff", () => {
  test("a Codex caller gets a validated session, bounded lean prompt and launch steps", async () => {
    const h = harness();
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result.status).toBe("prepared");
    if (result.status !== "prepared") throw new Error("unreachable");

    expect(result.caller).toBe("codex");
    expect(result.taskId).toBe(TASK);
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.sessionDir).toBe(SESSION_DIR);
    expect(result.reused).toBe(false);
    expect(result.preparedAt).toBe(new Date(NOW).toISOString());

    // Bounded and lean: no embedded skill bodies, well under the bound.
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt.length).toBe(result.promptChars);
    expect(result.promptChars).toBeLessThanOrEqual(CLAUDE_HANDOFF_MAX_PROMPT_CHARS);
    // Test and review rules survive: the operating envelope is present.
    expect(result.prompt).toContain("## Operating Envelope");
    expect(result.prompt).toContain(SESSION_ID);
    expect(result.prompt).toContain("session_commit");

    expect(result.launch.steps.join("\n")).toContain(SESSION_DIR);
    expect(result.launch.steps.join("\n")).toContain("claude --agent implementer");
    expect(result.launchAgent).toBe("implementer");
  });

  test("the prompt carries the direction lines the task serves, and is unchanged without them", async () => {
    const line = 'D1 [decided] "paint every boat before it goes into the water" — Mar 2';
    const asked: string[] = [];
    const h = harness();
    const withLines = await prepareClaudeHandoff(input(), {
      ...h.deps,
      directions: async (taskId) => {
        asked.push(taskId);
        return { home: "mt#100", lines: [line], more: 0 };
      },
    });
    const without = await prepareClaudeHandoff(input(), harness().deps);
    if (withLines.status !== "prepared" || without.status !== "prepared") {
      throw new Error("unreachable");
    }
    expect(asked).toEqual([TASK]);
    expect(withLines.prompt).toContain(`- ${line}`);
    expect(without.prompt).not.toContain("Direction this serves");
    const noHome = await prepareClaudeHandoff(input(), {
      ...harness().deps,
      directions: async () => undefined,
    });
    expect(noHome.status === "prepared" && noHome.prompt).toBe(without.prompt);
  });

  test("the answer carries the direction lines as a field, beside the prompt", async () => {
    const shown = {
      home: "mt#100",
      lines: ['D1 [decided] "paint every boat before it goes into the water" — Mar 2'],
      more: 2,
      hint: "and 2 more: minsky tasks direction list mt#100",
    };
    const withLines = await prepareClaudeHandoff(input(), {
      ...harness().deps,
      directions: async () => shown,
    });
    if (withLines.status !== "prepared") throw new Error("unreachable");
    // The supervisor that called reads the field; the worker reads the prompt.
    expect(withLines.directions).toEqual(shown);

    // A list that could not be read is said in the field too, not only inside the prompt.
    const unread = {
      home: "mt#100",
      lines: [],
      more: 0,
      couldNotLook: "mt#100 holds a direction list that could not be read",
    };
    const couldNot = await prepareClaudeHandoff(input(), {
      ...harness().deps,
      directions: async () => unread,
    });
    if (couldNot.status !== "prepared") throw new Error("unreachable");
    expect(couldNot.directions).toEqual(unread);
    expect(couldNot.prompt).toContain("could not be read");

    // A task that serves no recorded direction has no such field at all.
    const without = await prepareClaudeHandoff(input(), harness().deps);
    const noHome = await prepareClaudeHandoff(input(), {
      ...harness().deps,
      directions: async () => undefined,
    });
    expect("directions" in without).toBe(false);
    expect("directions" in noHome).toBe(false);
  });

  test("never pretends native subagent support, starts a model or marks a worker running", async () => {
    const h = harness();
    const result = await prepareClaudeHandoff(input(), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.nativeSubagent).toBe(false);
    expect(result.execution).toEqual({ started: false, workerState: "not-started" });
    expect(result.trustElevated).toBe(false);
    // Starting the session must not move the task to IN-PROGRESS.
    expect(h.calls.start).toEqual([TASK]);
    expect(result.statusUpdated).toBe(false);
  });

  test("a Claude caller is prepared too, with a pointer at native dispatch", async () => {
    const h = harness();
    const result = await prepareClaudeHandoff(input({ callerAgentId: CLAUDE_ID }), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.caller).toBe("claude-code");
    expect(result.nativeSubagent).toBe(false);
    expect(result.notes.join("\n")).toContain("tasks_dispatch");
  });

  test("the suggested model passes through and an unknown model is rejected", async () => {
    const ok = await prepareClaudeHandoff(input({ model: "opus" }), harness().deps);
    if (ok.status !== "prepared") throw new Error("unreachable");
    expect(ok.suggestedModel).toBe("opus");
    await expect(
      prepareClaudeHandoff(input({ model: "not-a-model" }), harness().deps)
    ).rejects.toThrow(ValidationError);
  });

  test("a scope that needs batching is blocked rather than half-handed-off", async () => {
    const scope = Array.from({ length: 80 }, (_, i) => `src/file-${i}.ts`).join(",");
    const result = await prepareClaudeHandoff(input({ scope }), harness().deps);
    expect(result).toMatchObject({ status: "blocked", reason: "scope-too-large" });
  });
});

describe("prepareClaudeHandoff — idempotent retry and session isolation", () => {
  test("a retry reuses one session and starts nothing new", async () => {
    const h = harness();
    const first = await prepareClaudeHandoff(input(), h.deps);
    const second = await prepareClaudeHandoff(input(), h.deps);
    if (first.status !== "prepared" || second.status !== "prepared") throw new Error("unreachable");
    expect(h.calls.start).toEqual([TASK]);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.sessionDir).toBe(first.sessionDir);
    expect(second.reused).toBe(true);
    expect(second.prompt).toBe(first.prompt);
  });

  test("a preexisting task session is reused without a start", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.ACTIVE }],
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.reused).toBe(true);
    expect(h.calls.start).toEqual([]);
  });

  test("a session past review (PR open, merged, closed) is blocked, never reused", async () => {
    for (const status of [SessionStatus.PR_OPEN, SessionStatus.MERGED, SessionStatus.CLOSED]) {
      const h = harness({ sessions: [{ sessionId: SESSION_ID, taskId: TASK, status }] });
      const result = await prepareClaudeHandoff(input(), h.deps);
      expect(result).toMatchObject({ status: "blocked", reason: "session-not-reusable" });
      expect(h.calls.start).toEqual([]);
    }
  });

  test("a session record bound to a different task is never used", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: "mt#1", status: SessionStatus.CREATED }],
    });
    // The lookup (wrongly) returns another task's session for this task.
    h.deps.findSessionByTask = async () => ({
      sessionId: SESSION_ID,
      taskId: "mt#1",
      status: SessionStatus.CREATED,
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: "session-isolation" });
    expect(h.calls.start).toEqual([]);
  });

  test("the returned session id must exist for the task before it is trusted", async () => {
    const h = harness({
      startImpl: async () => ({ sessionId: "99999999-0000-4000-8000-000000000000" }),
    });
    // start reports an id, but the record store has no session for this task.
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: R_UNVERIFIED });
  });
});

describe("prepareClaudeHandoff — startability, liveness and recovery safety", () => {
  test("an unplanned implementation task is blocked even though status is not updated", async () => {
    for (const taskStatus of ["TODO", "PLANNING"]) {
      const h = harness({ taskStatus });
      const result = await prepareClaudeHandoff(input(), h.deps);
      expect(result).toMatchObject({ status: "blocked", reason: "task-not-startable" });
      expect(h.calls.start).toEqual([]);
    }
  });

  test("a work package is never a session target", async () => {
    const h = harness({ taskKind: "work-package" });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: "task-not-startable" });
  });

  test("an existing workspace bypasses the planning gate", async () => {
    const h = harness({
      taskStatus: "PLANNING",
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.CREATED }],
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result.status).toBe("prepared");
  });

  test("an ACTIVE session with fresh activity is blocked as in use", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.ACTIVE }],
      lastActivityMs: NOW - 60_000,
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: "session-in-use" });
  });

  test("an ACTIVE session with stale activity is reused", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.ACTIVE }],
      lastActivityMs: NOW - 60 * 60_000,
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result.status).toBe("prepared");
  });

  test("an unverifiable liveness lookup blocks reuse", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.ACTIVE }],
      activityError: "db down",
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: R_UNVERIFIED });
  });

  test("a failed dependency install blocks with a remediation and keeps the session", async () => {
    const h = harness({
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        hh.state.dependenciesReady = false;
        return { sessionId: SESSION_ID, dependencies: { status: "failed", error: "EACCES" } };
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: R_DEPS });
    if (result.status !== "blocked") throw new Error("unreachable");
    expect(result.detail).toContain("EACCES");
    expect(result.nextStep).toContain("bun install");
    // Unremediated retries stay blocked (the failure persists, no new start).
    for (let i = 0; i < 2; i++) {
      const again = await prepareClaudeHandoff(input(), h.deps);
      expect(again).toMatchObject({ status: "blocked", reason: R_DEPS });
    }
    // Once remediated, the retry reuses the same session.
    h.state.dependenciesReady = true;
    const retry = await prepareClaudeHandoff(input(), h.deps);
    expect(retry.status).toBe("prepared");
    expect(h.calls.start).toEqual([TASK]);
  });

  test("a broken workspace stays blocked on every retry until repaired", async () => {
    const h = harness({
      workspaceReady: false,
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, { sessionId: SESSION_ID, taskId, status: SessionStatus.CREATED });
        throw new Error("clone interrupted");
      },
    });
    const first = await prepareClaudeHandoff(input(), h.deps);
    expect(first).toMatchObject({ status: "blocked", reason: R_START_FAILED });
    for (let i = 0; i < 2; i++) {
      const again = await prepareClaudeHandoff(input(), h.deps);
      expect(again).toMatchObject({ status: "blocked", reason: R_NOT_READY });
    }
    h.state.workspaceReady = true;
    expect((await prepareClaudeHandoff(input(), h.deps)).status).toBe("prepared");
    expect(h.calls.start).toEqual([TASK]);
  });

  test("a preexisting session with a missing workspace or dependencies is blocked", async () => {
    const sessions = [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.CREATED }];
    const ws = harness({ sessions, workspaceReady: false });
    expect(await prepareClaudeHandoff(input(), ws.deps)).toMatchObject({
      status: "blocked",
      reason: R_NOT_READY,
    });
    const deps = harness({ sessions, dependenciesReady: false });
    expect(await prepareClaudeHandoff(input(), deps.deps)).toMatchObject({
      status: "blocked",
      reason: R_DEPS,
    });
  });

  test("an unreadable workspace lookup fails closed", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.CREATED }],
    });
    h.deps.workspaceReady = async () => {
      throw new Error("fs error");
    };
    expect(await prepareClaudeHandoff(input(), h.deps)).toMatchObject({
      status: "blocked",
      reason: R_UNVERIFIED,
    });
  });

  test("a recovered ACTIVE session is liveness-checked too", async () => {
    const h = harness({
      lastActivityMs: NOW - 1000,
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, { sessionId: SESSION_ID, taskId, status: SessionStatus.ACTIVE });
        throw new Error("boom");
      },
    });
    expect(await prepareClaudeHandoff(input(), h.deps)).toMatchObject({
      status: "blocked",
      reason: "session-in-use",
    });
  });

  test("an installed dependency outcome is carried into the result", async () => {
    const h = harness({
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        return {
          sessionId: SESSION_ID,
          dependencies: { status: "installed", packageManager: "bun" },
        };
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.dependencies).toEqual({ status: "installed", packageManager: "bun" });
  });

  test("a failed start with an unusable workspace is blocked, not recovered", async () => {
    const h = harness({
      workspaceReady: false,
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        throw new Error("clone interrupted");
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: R_START_FAILED });
  });

  test("a recovered session that is no longer reusable is blocked", async () => {
    const h = harness({
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.PR_OPEN,
        });
        throw new Error("boom");
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: "session-not-reusable" });
  });
});

describe("prepareClaudeHandoff — partial success and clean machine output", () => {
  test("a start that created the session but failed afterwards is recovered by task lookup", async () => {
    const h = harness({
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        throw new Error("install step failed after the session was created");
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.recoveredFromPartialStart).toBe(true);
    expect(result.diagnostics.join("\n")).toContain("install step failed");
    expect(h.calls.start).toEqual([TASK]);
  });

  test("a start that failed before creating anything is blocked with a retry step", async () => {
    const h = harness({
      startImpl: async () => {
        throw new Error("network down");
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", reason: R_START_FAILED });
    if (result.status !== "blocked") throw new Error("unreachable");
    expect(result.nextStep).toContain("retry");
    expect(result.detail).toContain("network down");
  });

  test("install progress goes to diagnostics and never into the structured result", async () => {
    const h = harness({
      startImpl: async (taskId, hh) => {
        // Progress text that is NOT JSON, as `session start --json` emitted on 2026-12-20.
        hh.deps.diagnostics?.("Installing dependencies... 42 packages");
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        return { sessionId: SESSION_ID };
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    if (result.status !== "prepared") throw new Error("unreachable");
    expect(h.calls.diagnostics).toContain("Installing dependencies... 42 packages");
    // The whole result round-trips through JSON: clean machine output.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.prompt).not.toContain("Installing dependencies");
  });
});

describe("prepareClaudeHandoff — managed setup", () => {
  test("names a retained reservation even before its workspace record exists", async () => {
    const h = harness({
      startImpl: async () => {
        throw new CloveStartError(SESSION_ID, "retained", "registration");
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({
      status: "blocked",
      sessionId: SESSION_ID,
      taskId: TASK,
      allocation: "retained",
      detail: "registration",
    });
    expect(result).not.toHaveProperty("prompt");
  });

  test("a blocked start preserves the installer and compiler outcomes without a prompt", async () => {
    const setup = { source: "clove", ready: false, reason: "install" } as const;
    const dependencies = { status: "failed", error: "Nested install unavailable" } as const;
    const compile: CheckoutCompileOutcome = {
      status: "failed",
      warning: compileWarning("Compiler could not import a workspace dependency"),
    };
    const h = harness({
      startImpl: async () => ({ sessionId: SESSION_ID, setup, dependencies, compile }),
    });

    const result = await prepareClaudeHandoff(input(), h.deps);

    expect(result).toMatchObject({
      status: "blocked",
      reason: R_NOT_READY,
      taskId: TASK,
      sessionId: SESSION_ID,
      setup,
      dependencies,
      compile,
    });
    expect(result).not.toHaveProperty("prompt");
  });

  test("a recovered record still needs its completed setup, even with packages present", async () => {
    const h = harness({
      startImpl: async (taskId, state) => {
        state.sessions.set(taskId, { sessionId: SESSION_ID, taskId });
        throw new Error("Interrupted before compile");
      },
    });
    const setup = { source: "clove", ready: false, reason: "verification" } as const;
    h.deps.verifyWorkerSetup = async () => setup;
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", setup, sessionId: SESSION_ID });
    expect(result).not.toHaveProperty("prompt");
  });

  test("a managed result cannot be handed off without a live verification dependency", async () => {
    const h = harness({
      startImpl: async (taskId, state) => {
        state.sessions.set(taskId, { sessionId: SESSION_ID, taskId });
        return {
          sessionId: SESSION_ID,
          setup: { source: "clove", ready: true, reason: "prepared" },
        };
      },
    });
    const result = await prepareClaudeHandoff(input(), h.deps);
    expect(result).toMatchObject({ status: "blocked", sessionId: SESSION_ID });
    expect(result).not.toHaveProperty("prompt");
  });
});

describe("prepareClaudeHandoff — the compile of a freshly started workspace", () => {
  function startedWith(compile: CheckoutCompileOutcome) {
    return harness({
      startImpl: async (taskId, hh) => {
        hh.sessions.set(taskId, {
          sessionId: SESSION_ID,
          taskId,
          status: SessionStatus.CREATED,
        });
        return { sessionId: SESSION_ID, compile };
      },
    });
  }

  test("a compile that failed in the start is a warning on a prepared handoff", async () => {
    const compile: CheckoutCompileOutcome = {
      status: "failed",
      warning: compileWarning("exit code 1\nmade-up compiler error"),
    };

    const result = await prepareClaudeHandoff(input(), startedWith(compile).deps);

    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.compile).toEqual(compile);
    expect(result.notes.join("\n")).toContain(MANUAL_COMPILE_COMMAND);
    // The worker's prompt is the same whatever the compile did.
    expect(result.prompt).not.toContain("made-up compiler error");
  });

  test("a compile that left out a source is carried and named in the notes", async () => {
    const skippedSources = [
      { kind: "rule" as const, name: "made-up-rule", reason: "made-up reason" },
    ];
    const compile: CheckoutCompileOutcome = {
      status: "compiled",
      changedFiles: ["CLAUDE.md"],
      skippedSources,
      warning: skippedSourcesWarning(skippedSources),
    };

    const result = await prepareClaudeHandoff(input(), startedWith(compile).deps);

    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.compile).toEqual(compile);
    expect(result.notes.join("\n")).toContain("- rule made-up-rule: made-up reason");
    // Only the warning is a note: the files a compile changed are not.
    expect(result.notes.join("\n")).not.toContain("left uncommitted");
  });

  test("a skipped compile is carried with its reason and adds no note", async () => {
    const compile: CheckoutCompileOutcome = { status: "skipped", reason: NOT_A_MINSKY_CHECKOUT };

    const result = await prepareClaudeHandoff(input(), startedWith(compile).deps);

    if (result.status !== "prepared") throw new Error("unreachable");
    expect(result.compile).toEqual(compile);
    expect(result.notes.join("\n")).not.toContain(MANUAL_COMPILE_COMMAND);
  });

  test("a reused session has no compile to report", async () => {
    const h = harness({
      sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.CREATED }],
    });

    const result = await prepareClaudeHandoff(input(), h.deps);

    if (result.status !== "prepared") throw new Error("unreachable");
    expect("compile" in result).toBe(false);
  });
});

test("an active workspace can be reused after exactly fifteen minutes of inactivity", async () => {
  const h = harness({
    sessions: [{ sessionId: SESSION_ID, taskId: TASK, status: SessionStatus.ACTIVE }],
    lastActivityMs: NOW - 15 * 60_000,
  });
  expect((await prepareClaudeHandoff(input(), h.deps)).status).toBe("prepared");
});
