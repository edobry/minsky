/* eslint-disable custom/no-real-fs-in-tests -- the last part runs the hook as a process, on a
   made-up store in a temporary directory. */

/**
 * BINDING-level tests for the dispatch-intent write gate.
 *
 * The DECISION tests — the allow/deny acceptance matrix, the declaration
 * matching, and the denial text — moved to
 * `packages/domain/src/detectors/dispatch-intent-gate.test.ts` with the
 * decision itself (mt#4374 SC4).
 *
 * What is left is what the binding owns: which tools are gated, whether the
 * caller is a subagent, and how a session id is resolved from the payload. The
 * last two blocks deliberately still call the decision — they walk payload →
 * decision end-to-end, which is the seam this module exists to be, and is
 * mt#4374 AT3's replay for this guard.
 */
import { describe, expect, it, afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerOf } from "./test-support/registered-hooks";
import {
  isSubagentContext,
  resolveSessionIdFromInput,
  GATED_TOOL_NAMES,
  cloneSessionDirRegex,
  decideFromPayload,
} from "./dispatch-intent-write-gate";
import { decideDispatchIntentGate } from "@minsky/domain/detectors/dispatch-intent-gate";
import { getSessionsDir } from "@minsky/shared/paths";
import { SESSION_DIR_RE } from "./check-guessed-session-path";
import type { DispatchIntentDeclaration } from "./dispatch-intent-store";
import type { ToolHookInput } from "./types";

const WRITE_GATE_SCRIPT = "dispatch-intent-write-gate.ts";
const NOW = Date.parse("2026-07-17T20:00:00.000Z");
const SESSION_ID = "6b71e8fb-0c8e-4543-8347-3c3ade427e71";
/** Shared tool-name fixture — satisfies custom/no-magic-string-duplication. */
const SESSION_PR_EDIT_TOOL = "mcp__minsky__session_pr_edit";

const COMMIT_TOOL = "mcp__minsky__session_commit";

function makeInput(overrides: Partial<ToolHookInput> = {}): ToolHookInput {
  return {
    session_id: "test-session",
    cwd: "/some/repo",
    hook_event_name: "PreToolUse",
    tool_name: COMMIT_TOOL,
    tool_input: {},
    ...overrides,
  };
}

function makeDeclaration(
  overrides: Partial<DispatchIntentDeclaration> = {}
): DispatchIntentDeclaration {
  return {
    sessionId: SESSION_ID,
    intent: "read-only",
    issuedAt: new Date(NOW).toISOString(),
    ttlMs: 30 * 60 * 1000,
    reason: "search memory for reviewer-empty-findings context, report back under 300 words",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// GATED_TOOL_NAMES
// ---------------------------------------------------------------------------

// Which tools belong here at all is checked against `tool-effect.ts` and the registration in
// `session-tool-coverage.test.ts`.
describe("GATED_TOOL_NAMES", () => {
  it("keeps the tools that the gate has covered from the start", () => {
    for (const tool of [
      COMMIT_TOOL,
      "mcp__minsky__session_edit_file",
      "mcp__minsky__session_write_file",
      "mcp__minsky__session_search_replace",
      "mcp__minsky__session_pr_create",
      SESSION_PR_EDIT_TOOL,
    ]) {
      expect(GATED_TOOL_NAMES).toContain(tool);
    }
  });

  it("leaves session_pr_merge to its own guard", () => {
    expect(GATED_TOOL_NAMES).not.toContain("mcp__minsky__session_pr_merge");
  });
});

// ---------------------------------------------------------------------------
// isSubagentContext
// ---------------------------------------------------------------------------

describe("isSubagentContext", () => {
  it("returns true when agent_id is a non-empty string", () => {
    expect(isSubagentContext(makeInput({ agent_id: "agent-abc-123" }))).toBe(true);
  });

  it("returns false when agent_id is undefined (main agent / main-thread)", () => {
    expect(isSubagentContext(makeInput({ agent_id: undefined }))).toBe(false);
  });

  it("returns false when agent_id is empty string", () => {
    expect(isSubagentContext(makeInput({ agent_id: "" }))).toBe(false);
  });

  it("returns false when agent_id is absent from the input object entirely", () => {
    const input = makeInput();
    delete (input as Partial<ToolHookInput>).agent_id;
    expect(isSubagentContext(input)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// cloneSessionDirRegex (PR #2033 R1 BLOCKING #1 — regex-clone flag bug)
// ---------------------------------------------------------------------------

describe("cloneSessionDirRegex", () => {
  it("clones SESSION_DIR_RE with its exact flags, not a hardcoded subset", () => {
    const cloned = cloneSessionDirRegex();
    expect(cloned.flags).toBe(SESSION_DIR_RE.flags);
    expect(cloned.source).toBe(SESSION_DIR_RE.source);
  });

  it("global flag matters: repeated exec() on the SAME clone instance walks through DISTINCT matches", () => {
    // Demonstrates why deriving flags from the source constant (rather than
    // a hardcoded literal) is load-bearing: a properly `g`-flagged clone
    // advances `lastIndex` across exec() calls on the same instance,
    // finding the SECOND session path on the second call. A clone that
    // dropped the `g` flag would ignore `lastIndex` and return the FIRST
    // match again on every call — silently resolving the wrong session id
    // if this pattern were ever reused for multi-match scanning.
    const cwd = "/a/state/minsky/sessions/session-A/foo /b/state/minsky/sessions/session-B/bar";
    const clone = cloneSessionDirRegex();
    const first = clone.exec(cwd);
    const second = clone.exec(cwd);
    expect(first?.[2]).toBe("session-A");
    expect(second?.[2]).toBe("session-B");
  });

  it("negative control: a clone WITHOUT the global flag repeats the first match instead of walking forward", () => {
    const cwd = "/a/state/minsky/sessions/session-A/foo /b/state/minsky/sessions/session-B/bar";
    const nonGlobalClone = new RegExp(SESSION_DIR_RE.source); // no flags — the shape of the original bug
    const first = nonGlobalClone.exec(cwd);
    const second = nonGlobalClone.exec(cwd);
    expect(first?.[2]).toBe("session-A");
    expect(second?.[2]).toBe("session-A"); // repeats — proves the flag is load-bearing
  });
});

// ---------------------------------------------------------------------------
// resolveSessionIdFromInput
// ---------------------------------------------------------------------------

describe("resolveSessionIdFromInput", () => {
  it("uses an unconfirmed logical folder only to enforce read-only intent", () => {
    const cwd = `${getSessionsDir()}/${SESSION_ID}/src`;
    const input = makeInput({ cwd, agent_id: "worker" });
    const unknown = () => undefined;
    const decision = (call: ToolHookInput, entry = makeDeclaration()) =>
      decideFromPayload(call, [entry], NOW, unknown).decision;
    // mt#6583: an incomplete mount is no proof of ownership, but cannot erase a restriction.
    expect(resolveSessionIdFromInput(input, unknown)).toBeNull();
    expect(decision(input)).toBe("deny");
    expect(decision({ ...input, tool_input: { sessionId: "other" } })).toBe("allow");
    const task = "mt#127";
    expect(
      decision(
        { ...input, tool_input: { task } },
        makeDeclaration({ sessionId: "other", taskId: task })
      )
    ).toBe("deny");
    expect(decision({ ...input, cwd: `${cwd}/../../another` })).toBe("allow");
    expect(decision({ ...input, cwd: `/a/state/minsky/clove/mounts/${SESSION_ID}/repo` })).toBe(
      "allow"
    );
  });

  it("retains read-only intent for the configured physical checkout without trusting its name", () => {
    const mount = join(getSessionsDir(), "..", "clove", "mounts", SESSION_ID);
    const cwd = join(mount, "repo", "src");
    const input = makeInput({ cwd, agent_id: "worker" });
    const unknown = () => undefined;
    const decision = (call: ToolHookInput, entry = makeDeclaration()) =>
      decideFromPayload(call, [entry], NOW, unknown).decision;
    // An unverified alias can enforce an existing restriction, never supply authority.
    expect(resolveSessionIdFromInput(input, unknown)).toBeNull();
    expect(decision(input)).toBe("deny");
    expect(decision({ ...input, cwd: join(mount, "repo") })).toBe("deny");
    expect(decision({ ...input, tool_input: { task: "mt#999" } })).toBe("deny");
    expect(decision({ ...input, tool_input: { sessionId: "other" } })).toBe("allow");
    expect(decision(input, makeDeclaration({ sessionId: "other" }))).toBe("allow");
    expect(decision({ ...input, cwd: join(mount, "repository") })).toBe("allow");
    expect(decision({ ...input, cwd: join(mount, "repo", "..", "outside") })).toBe("allow");
    expect(decision({ ...input, agent_id: undefined })).toBe("allow");
  });

  it("applies read-only intent to a verified mount and keeps explicit IDs", () => {
    const cwd = `/a/state/minsky/clove/mounts/${SESSION_ID}/repo/src`;
    const input = makeInput({ cwd, agent_id: "worker" });
    const map = () => `/a/state/minsky/sessions/${SESSION_ID}/src`;
    expect(decideFromPayload(input, [makeDeclaration()], NOW, map).decision).toBe("deny");
    expect(resolveSessionIdFromInput(input, () => undefined)).toBeNull();
    expect(
      resolveSessionIdFromInput(makeInput({ cwd, tool_input: { sessionId: "other" } }), map)
    ).toBe("other");
  });

  it("prefers tool_input.sessionId when present", () => {
    const input = makeInput({ tool_input: { sessionId: SESSION_ID } });
    expect(resolveSessionIdFromInput(input)).toBe(SESSION_ID);
  });

  it("trims whitespace from tool_input.sessionId", () => {
    const input = makeInput({ tool_input: { sessionId: `  ${SESSION_ID}  ` } });
    expect(resolveSessionIdFromInput(input)).toBe(SESSION_ID);
  });

  it("ignores a non-string tool_input.sessionId and falls through to cwd resolution", () => {
    const input = makeInput({
      tool_input: { sessionId: 12345 },
      cwd: `/Users/edobry/.local/state/minsky/sessions/${SESSION_ID}`,
    });
    expect(resolveSessionIdFromInput(input)).toBe(SESSION_ID);
  });

  it("falls back to parsing cwd's .../sessions/<id> segment", () => {
    const input = makeInput({
      tool_input: {},
      cwd: `/Users/edobry/.local/state/minsky/sessions/${SESSION_ID}`,
    });
    expect(resolveSessionIdFromInput(input)).toBe(SESSION_ID);
  });

  it("falls back to cwd resolution for a subdirectory inside the session workspace", () => {
    const input = makeInput({
      tool_input: {},
      cwd: `/Users/edobry/.local/state/minsky/sessions/${SESSION_ID}/services/reviewer`,
    });
    expect(resolveSessionIdFromInput(input)).toBe(SESSION_ID);
  });

  it("returns null when neither tool_input.sessionId nor cwd resolve to a session path", () => {
    const input = makeInput({ tool_input: {}, cwd: "/Users/edobry/Projects/minsky" });
    expect(resolveSessionIdFromInput(input)).toBeNull();
  });

  it("returns null when cwd is empty", () => {
    const input = makeInput({ tool_input: {}, cwd: "" });
    expect(resolveSessionIdFromInput(input)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// decideDispatchIntentGate — the deny / allow / expired / wrong-session matrix
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Agent-identity independence (mt#2865 core finding: session-scoped, not
// agent_id-scoped — a fork with a DIFFERENT agent_id than its parent is
// still covered as long as it operates against the declared session)
// ---------------------------------------------------------------------------

describe("agent-identity independence", () => {
  it("denies a call whose agent_id differs from whatever agent_id issued the declaration", () => {
    // The declaration schema carries no agentId field at all — matching is
    // purely session-scoped. A fork's own distinct agent_id is irrelevant.
    const declarations = [makeDeclaration({ issuedBy: "session.generate_prompt:mt#2865" })];
    const forkInput = makeInput({
      agent_id: "agent-fork-xyz-completely-different-from-parent",
      tool_name: SESSION_PR_EDIT_TOOL,
      tool_input: { sessionId: SESSION_ID },
    });
    const sessionId = resolveSessionIdFromInput(forkInput);
    const decision = decideDispatchIntentGate(sessionId, declarations, NOW + 1000);
    expect(decision.decision).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// Acceptance walk (mt#2865): the incident fork's session_pr_edit
// ---------------------------------------------------------------------------

describe("acceptance walk — the mt#2865 incident fork's session_pr_edit", () => {
  it("would have been denied had the orchestrator declared read-only intent before forking", () => {
    // Reconstructed from the mt#2865 spec's "Incident reconstruction" section:
    // the fork operated with cwd inside the shared session workspace
    // (6b71e8fb-0c8e-4543-8347-3c3ade427e71) and, per its own transcript,
    // called session_pr_edit to rewrite PR #1964's body with a false
    // test-count claim. Simulating: the orchestrator had called
    // session_generate_prompt(intent: "read-only") before dispatching the
    // fork, writing a declaration BEFORE the fork's first write attempt.
    const declarations = [
      makeDeclaration({
        reason: "search memory for reviewer-empty-findings context, report back under 300 words",
        issuedBy: "session.generate_prompt:mt#2865",
      }),
    ];
    const forkPrEditCall = makeInput({
      agent_id: "agent-aa133221d6c16d677", // the fork's own, distinct agent_id
      tool_name: SESSION_PR_EDIT_TOOL,
      tool_input: {},
      cwd: `/Users/edobry/.local/state/minsky/sessions/${SESSION_ID}`,
    });

    expect(GATED_TOOL_NAMES.has(forkPrEditCall.tool_name)).toBe(true);
    expect(isSubagentContext(forkPrEditCall)).toBe(true);

    const sessionId = resolveSessionIdFromInput(forkPrEditCall);
    expect(sessionId).toBe(SESSION_ID);

    // The fork's directive was issued ~00:24:15Z; a write attempt shortly
    // after (well inside the 30-minute TTL) is denied.
    const shortlyAfterDirective = NOW + 5 * 60 * 1000; // 5 minutes later
    const decision = decideDispatchIntentGate(sessionId, declarations, shortlyAfterDirective);
    expect(decision.decision).toBe("deny");
  });
});

// mt#5080 — the payload-level decision, mirroring block-nested-fork-dispatch's
// `decideFromPayload`, so the entry point and the canary share one function.
describe("decideFromPayload", () => {
  it("DENIES a subagent's gated write under a live read-only declaration", () => {
    const d = decideFromPayload(
      makeInput({ agent_id: "agent-fork", tool_input: { sessionId: SESSION_ID } }),
      [makeDeclaration()],
      NOW + 1000
    );
    expect(d.decision).toBe("deny");
  });

  it("allows an ungated tool, a main-thread call, and a subagent write with no live declaration", () => {
    expect(
      decideFromPayload(
        makeInput({ tool_name: "Read", agent_id: "agent-fork" }),
        [makeDeclaration()],
        NOW
      ).decision
    ).toBe("allow");
    expect(
      decideFromPayload(
        makeInput({ tool_input: { sessionId: SESSION_ID } }),
        [makeDeclaration()],
        NOW
      ).decision
    ).toBe("allow");
    expect(
      decideFromPayload(
        makeInput({ agent_id: "agent-fork", tool_input: { sessionId: SESSION_ID } }),
        [],
        NOW
      ).decision
    ).toBe("allow");
  });
});

// ---------------------------------------------------------------------------
// Calls that name the workspace in another way (mt#5870). The hook runs as a
// process, on made-up calls, against a made-up store in a temporary directory.
// ---------------------------------------------------------------------------

describe("a read-only worker, however its call names the workspace", () => {
  const READ_ONLY = "aaaaaaaa-0000-4000-8000-000000000001";
  const SIBLING = "bbbbbbbb-0000-4000-8000-000000000002";
  const OLD = "cccccccc-0000-4000-8000-000000000003";
  let scratch: string;

  const answer = async (
    input: Record<string, unknown>,
    options: { agentId?: string; cwd?: string } = { agentId: "made-up-worker" }
  ): Promise<string | null> => {
    const call = { toolName: COMMIT_TOOL, input, ...options };
    return (await answerOf(WRITE_GATE_SCRIPT, call, scratch)).refusal;
  };

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "write-gate-names-"));
    mkdirSync(join(scratch, "state"));
    const issued = { intent: "read-only", issuedAt: new Date().toISOString(), ttlMs: 3_600_000 };
    writeFileSync(
      join(scratch, "state", "dispatch-intents.json"),
      JSON.stringify({
        declarations: [
          { ...issued, sessionId: READ_ONLY, taskId: "mt#9001", shortId: "ws#41" },
          // Written before the store held a task id or a short id.
          { ...issued, sessionId: OLD },
        ],
      })
    );
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const suffix of ["edit_file_2b4508df1450", "edit_file_c311f1617ebc", "migrate_backend"]) {
    it(`checks a Codex workspace mutation called ${suffix}`, async () => {
      const call = {
        toolName: `mcp__minsky__session_${suffix}`,
        input: { sessionId: READ_ONLY },
        agentId: "made-up-worker",
      };
      const { refusal } = await answerOf(WRITE_GATE_SCRIPT, call, scratch);
      expect(refusal).toEqual(expect.stringContaining("read-only"));
    });
  }

  const REFUSED: [string, Record<string, unknown>][] = [
    ["the full id", { sessionId: READ_ONLY }],
    ["the task id", { task: "mt#9001" }],
    ["the task id without the #", { task: "mt9001" }],
    ["the task id in sessionId", { sessionId: "mt#9001" }],
    ["the short id", { sessionId: "ws#41" }],
    ["the start of the full id", { sessionId: "aaaaaaaa" }],
    ["the full id and another task", { sessionId: READ_ONLY, task: "mt#9002" }],
  ];

  for (const [name, input] of REFUSED) {
    it(`is refused when the call names ${name}`, async () => {
      expect(await answer(input)).toEqual(expect.stringContaining("read-only"));
    });

    it(`does not stop the main thread when the call names ${name}`, async () => {
      expect(await answer(input, {})).toBeNull();
    });
  }

  const ALLOWED: [string, Record<string, unknown>][] = [
    ["another workspace of the same task", { sessionId: SIBLING }],
    ["both that task and another workspace of it", { sessionId: SIBLING, task: "mt#9001" }],
    ["another task", { task: "mt#9002" }],
    ["another short id", { sessionId: "ws#42" }],
    ["fewer than 8 characters of the id", { sessionId: "aaaaaaa" }],
    ["nothing", {}],
  ];

  for (const [name, input] of ALLOWED) {
    it(`leaves a worker alone whose call names ${name}`, async () => {
      expect(await answer(input)).toBeNull();
    });
  }

  it("is still refused by the directory it stands in when the call names another task", async () => {
    const cwd = `/made-up/state/minsky/sessions/${READ_ONLY}`;
    expect(await answer({ task: "mt#9002" }, { agentId: "made-up-worker", cwd })).toEqual(
      expect.stringContaining("read-only")
    );
  });

  // The directory the caller stands in decides before the task does.
  it("leaves a worker alone that stands in another workspace and names the task", async () => {
    const cwd = `/made-up/state/minsky/sessions/${SIBLING}`;
    expect(await answer({ task: "mt#9001" }, { agentId: "made-up-worker", cwd })).toBeNull();
  });

  it("is refused when it stands in the declared workspace and names the task", async () => {
    const cwd = `/made-up/state/minsky/sessions/${READ_ONLY}`;
    expect(await answer({ task: "mt#9001" }, { agentId: "made-up-worker", cwd })).toEqual(
      expect.stringContaining("read-only")
    );
  });

  it("keeps a declaration without the new fields working as before", async () => {
    expect(await answer({ sessionId: OLD })).toEqual(expect.stringContaining("read-only"));
  });
});

// The two commands that issue a declaration, each run in its own process with made-up providers
// and a temporary state directory, so that no test writes to the real store. Each import is awaited
// in turn: the commands' imports need the reflect polyfill first.
const ISSUED_BY = [
  {
    command: "session.generate_prompt",
    taskId: "mt#9003",
    shortId: "ws#77",
    run: `
      const { createSessionGeneratePromptCommand } =
        await import("./src/adapters/shared/commands/session/prompt-command");
      const command = createSessionGeneratePromptCommand(async () => ({ sessionProvider }));
      await command.execute(
        { task: "mt#9003", type: "review", instructions: "look", intent: "read-only" }, {});
    `,
  },
  {
    command: "tasks.dispatch",
    taskId: "mt#9004",
    shortId: "ws#78",
    run: `
      const { createTasksDispatchCommand } =
        await import("./src/adapters/shared/commands/tasks/dispatch-command");
      const { FakeTaskService } = await import("@minsky/domain/tasks/fake-task-service");
      const { FakePersistenceProvider } =
        await import("@minsky/domain/persistence/fake-persistence-provider");
      const tasks = new FakeTaskService({
        initialTasks: [{ id: "mt#9004", title: "made up", status: "IN-PROGRESS" }] });
      const command = createTasksDispatchCommand(
        () => new FakePersistenceProvider(), async () => sessionProvider, undefined,
        () => tasks);
      const result = await command.execute({
        taskId: "mt#9004", type: "review", instructions: "look", intent: "read-only",
        callerActorId: "com.anthropic.claude-code:conv:00000000-0000-4000-8000-000000000000",
        premiseClaim: "the made-up module has no made-up export at all",
        premiseFalsifier: "search the made-up module for the made-up export",
        premiseEvidence: "made-up search output shows no match for the export" });
      if (!result.success) throw new Error(result.error);
    `,
  },
];

for (const { command, taskId, shortId, run } of ISSUED_BY) {
  describe(`a declaration that ${command} writes`, () => {
    const SESSION = "dddddddd-0000-4000-8000-000000000004";
    const root = join(import.meta.dir, "..", "..");
    let scratch: string;
    const store = (): string => join(scratch, "state", "dispatch-intents.json");

    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), "write-gate-issued-"));
      mkdirSync(join(scratch, "state"));
      const script = `
        await import("reflect-metadata");
        const { FakeSessionProvider } =
          await import("@minsky/domain/session/fake-session-provider");
        const record = { sessionId: "${SESSION}", shortId: "${shortId}", taskId: "${taskId}",
          repoName: "o-r", repoUrl: "https://example.invalid/o/r.git", status: "CREATED",
          createdAt: new Date().toISOString() };
        const sessionProvider = new FakeSessionProvider({ initialSessions: [record] });
        ${run}
        process.exit(0);
      `;
      const child = Bun.spawn(["bun", "-e", script], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: scratch, MINSKY_STATE_DIR: join(scratch, "state") },
        stdout: "ignore",
        stderr: "pipe",
      });
      const errors = await new Response(child.stderr).text();
      const code = await child.exited;
      if (code !== 0 || !existsSync(store())) {
        throw new Error(`No declaration was written (exit ${code}): ${errors}`);
      }
    });

    afterAll(() => {
      rmSync(scratch, { recursive: true, force: true });
    });

    it("stores the task id and the short id", () => {
      const { declarations } = JSON.parse(String(readFileSync(store())));
      expect(declarations).toEqual([
        expect.objectContaining({ sessionId: SESSION, taskId, shortId }),
      ]);
    });

    for (const input of [{ task: taskId }, { sessionId: shortId }]) {
      it(`covers a call with ${JSON.stringify(input)}`, async () => {
        const call = { toolName: COMMIT_TOOL, input, agentId: "made-up-worker" };
        const { refusal } = await answerOf(WRITE_GATE_SCRIPT, call, scratch);
        expect(refusal).toEqual(expect.stringContaining("read-only"));
      });
    }
  });
}
