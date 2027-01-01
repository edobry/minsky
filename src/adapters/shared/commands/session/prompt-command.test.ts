/**
 * Tests for the session.generate_prompt dispatch-time invocation writer (mt#2796).
 *
 * `session_generate_prompt` is the primary subagent-dispatch path (per the
 * Subagent Routing convention — "Always use session_generate_prompt"). Unlike
 * `tasks_dispatch` (which already wrote a pending `subagent_invocations` row
 * with `suggestedModel` at dispatch time, see dispatch-command.ts Step 5),
 * this command previously wrote no row at all — the only row for a
 * session_generate_prompt-then-Agent-tool dispatch was the SubagentStop
 * hook's orphan INSERT, with `suggested_model` left null forever.
 *
 * This suite verifies the new pending-row write: a `session.generate_prompt`
 * call records a `subagent_invocations` row carrying `suggestedModel` and
 * `agentType` from the generated prompt result, keyed by `subagentSessionId`
 * so the SubagentStop hook's later upsert can find and extend it.
 *
 * @see mt#2796 — this task
 * @see src/adapters/shared/commands/session/prompt-command.ts — implementation under test
 * @see src/adapters/shared/commands/tasks/dispatch-command.ts — the sibling Step 5 pattern
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { resolve } from "node:path";
import { createFileShownStore } from "@minsky/domain/session/scoped-rule-delivery";
import { createSessionGeneratePromptCommand } from "./prompt-command";
import { CONNECTOR_PROMPT_CALLER_ID } from "../../../../mcp/connector-caller";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type { SessionRecord } from "@minsky/domain/session/types";
import { SessionStatus } from "@minsky/domain/session/types";
import type { SessionCommandDependencies } from "./types";
import { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";
import type { SubagentInvocationInput } from "../../../../mcp/subagent-dispatch-tracker";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

const TASK_ID = "mt#2796";
const SESSION_ID = "prompt-command-test-session";

function buildSessionRecord(): SessionRecord {
  return {
    sessionId: SESSION_ID,
    repoName: "owner-repo",
    repoUrl: "https://github.com/owner/repo.git",
    createdAt: new Date().toISOString(),
    taskId: TASK_ID,
    status: SessionStatus.ACTIVE,
    lastActivityAt: new Date().toISOString(),
  };
}

function buildGetDeps(sessionDB: FakeSessionProvider): () => Promise<SessionCommandDependencies> {
  return async () =>
    ({
      sessionProvider: sessionDB,
    }) as unknown as SessionCommandDependencies;
}

/**
 * Minimal fake DB — only supports what `recordSubagentInvocation`'s INSERT
 * path needs: a SELECT that always resolves empty (so both the mt#2831
 * strong-binding id lookup and the heuristic subagentSessionId lookup find
 * no existing row, and the upsert always takes the INSERT branch, since the
 * store starts empty) and an INSERT that captures the inserted row via
 * `onInsert` and supports `.returning()` (mt#2831 — `recordSubagentInvocation`
 * now reads back the inserted row's id). `.orderBy()` is a pass-through
 * no-op (mt#2831 R1: the heuristic upsert path now orders by startedAt) —
 * this fake ignores ordering/filtering entirely since the store is always
 * empty, so it's a no-op chain link, not a real sort. No groupBy/update
 * support — this test only exercises one dispatch-time write, not the
 * cadence-aggregation surface (covered by subagent-dispatch-tracker.test.ts).
 */
function makeMinimalFakeDb(onInsert: (input: SubagentInvocationInput) => void): PostgresJsDatabase {
  const selectChain = {
    from() {
      return selectChain;
    },
    where() {
      return selectChain;
    },
    orderBy() {
      return selectChain;
    },
    limit() {
      return selectChain;
    },
    then(resolve: (v: unknown[]) => void, _reject: (e: unknown) => void): Promise<unknown> {
      return Promise.resolve([]).then(resolve);
    },
  };

  const db = {
    select() {
      return selectChain;
    },
    insert(_table: unknown) {
      return {
        values(input: SubagentInvocationInput) {
          onInsert(input);
          return {
            returning(_fields?: unknown): Promise<Array<{ id: string }>> {
              return Promise.resolve([{ id: "fake-inserted-id" }]);
            },
          };
        },
      };
    },
  };

  return db as unknown as PostgresJsDatabase;
}

describe("session.generate_prompt dispatch-time invocation writer (mt#2796)", () => {
  let inserted: SubagentInvocationInput[];

  beforeEach(() => {
    inserted = [];
    SubagentDispatchTracker.resetForTest(makeMinimalFakeDb((input) => inserted.push(input)));
  });

  afterEach(() => {
    // Reset to a fresh no-op tracker so this suite doesn't bleed into others.
    SubagentDispatchTracker.resetForTest(makeMinimalFakeDb(() => undefined));
  });

  test("an unverified copy cannot produce a legacy prompt or pending invocation", async () => {
    const sessionDB = new FakeSessionProvider({ initialSessions: [buildSessionRecord()] });
    const setup = { source: "clove", ready: false, reason: "verification" } as const;
    const command = createSessionGeneratePromptCommand(
      buildGetDeps(sessionDB),
      undefined,
      undefined,
      async () => setup
    );

    const result = await command.execute(
      { task: TASK_ID, type: "implementation", instructions: "Prepare the workspace" },
      {}
    );

    expect(result).toMatchObject({ success: false, taskId: TASK_ID, sessionId: SESSION_ID, setup });
    expect(result).not.toHaveProperty("prompt");
    expect(inserted).toHaveLength(0);
  });

  test("writes a pending invocation row carrying suggestedModel and agentType", async () => {
    const sessionDB = new FakeSessionProvider({ initialSessions: [buildSessionRecord()] });
    const command = createSessionGeneratePromptCommand(buildGetDeps(sessionDB));

    const result = (await command.execute(
      {
        task: TASK_ID,
        type: "implementation",
        instructions: "do the thing",
        callerActorId: "com.anthropic.claude-code:conv:2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61",
      },
      {}
    )) as { success: boolean; suggestedModel?: string; agentType?: string };

    expect(result.success).toBe(true);
    expect(inserted).toHaveLength(1);

    const row = inserted[0];
    expect(row).toBeDefined();
    expect(row?.taskId).toBe(TASK_ID);
    expect(row?.subagentSessionId).toBe(SESSION_ID);
    // mt#5610: the caller's conversation owns the dispatch from the start.
    expect(row?.parentAgentSessionId).toBe("2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61");
    // mt#1770: the seed is `pending`, matching what this test is already NAMED for
    // ("writes a pending invocation row"). It previously asserted `crashed-no-output`
    // — the old pessimistic default, which made a never-closed row indistinguishable
    // from an observed crash. This is the seed site that actually fires.
    expect(row?.outcome).toBe("pending");
    expect(row?.outcome).not.toBe("crashed-no-output");
    expect(row?.suggestedModel).toBe(result.suggestedModel ?? null);
    expect(row?.suggestedModel).toBeTruthy();
    expect(row?.agentType).toBe(result.agentType ?? "implementation");
  });

  test("tells the rule delivery that a worker starts in the session's workspace (mt#6159)", async () => {
    const sessionDB = new FakeSessionProvider({ initialSessions: [buildSessionRecord()] });
    const command = createSessionGeneratePromptCommand(buildGetDeps(sessionDB));
    const key = `worker-start|${resolve(await sessionDB.getRepoPath(buildSessionRecord()))}`;
    const before = Date.now();

    await command.execute(
      { task: TASK_ID, type: "implementation", instructions: "do the thing" },
      {}
    );

    expect(createFileShownStore().get(key)["start"]?.at ?? 0).toBeGreaterThanOrEqual(before);
  });

  test("R1 BLOCKING fix: writes the resolved session's own taskId, not a re-derived value from the raw task input", async () => {
    // The session record's own taskId is "md#2796" (what validateQualifiedTaskId
    // produces for a bare-numeric input — also what FakeSessionProvider.
    // getSessionByTaskId uses for lookup matching). Passing task: "2796"
    // resolves this session (both sides normalize to "md#2796" for the lookup
    // comparison), but `normalizeTaskIdInput("2796")` would independently
    // produce a DIFFERENT value ("mt#2796" — minsky is the default backend).
    // The write must prefer the canonical `session.taskId` over re-deriving
    // from the loosely-formatted caller input, so it can never diverge from
    // what session_records.task_id actually holds.
    const looseSession: SessionRecord = {
      ...buildSessionRecord(),
      sessionId: "loose-task-id-session",
      taskId: "md#2796",
    };
    const sessionDB = new FakeSessionProvider({ initialSessions: [looseSession] });
    const command = createSessionGeneratePromptCommand(buildGetDeps(sessionDB));

    await command.execute(
      {
        task: "2796",
        type: "implementation",
        instructions: "do the thing",
      },
      {}
    );

    expect(inserted).toHaveLength(1);
    const row = inserted[0];
    // session.taskId ("md#2796") wins — NOT normalizeTaskIdInput("2796")'s
    // "mt#2796", and NOT the raw "2796" input.
    expect(row?.taskId).toBe("md#2796");
  });

  test("does not block prompt generation when the tracker write fails", async () => {
    // A DB whose select() throws synchronously — recordSubagentInvocation's
    // own try/catch should swallow it, and this command's own try/catch is a
    // second layer; either way, execute() must still resolve successfully.
    const throwingDb = {
      select() {
        throw new Error("boom");
      },
      insert() {
        throw new Error("boom");
      },
    } as unknown as PostgresJsDatabase;
    SubagentDispatchTracker.resetForTest(throwingDb);

    const sessionDB = new FakeSessionProvider({ initialSessions: [buildSessionRecord()] });
    const command = createSessionGeneratePromptCommand(buildGetDeps(sessionDB));

    const result = (await command.execute(
      {
        task: TASK_ID,
        type: "implementation",
        instructions: "do the thing",
      },
      {}
    )) as { success: boolean };

    expect(result.success).toBe(true);
  });
});

/**
 * mt#5413: the prompt's shape follows the CALLER's harness. Before this, the
 * generator re-read the shared daemon's `process.env`, so a Claude Code caller
 * served by a daemon spawned without Claude Code's env got `standalone` and a
 * ~150 KB skills-embedded prompt. The cursor case is the discriminating one:
 * no test environment sets Cursor's env, so a `cursor` answer can only come
 * from the injected caller id.
 */
describe("session.generate_prompt reads the harness from the MCP caller (mt#5413)", () => {
  beforeEach(() => {
    SubagentDispatchTracker.resetForTest(makeMinimalFakeDb(() => undefined));
  });

  async function generateAs(callerActorId: string) {
    const sessionDB = new FakeSessionProvider({ initialSessions: [buildSessionRecord()] });
    const command = createSessionGeneratePromptCommand(buildGetDeps(sessionDB));
    return (await command.execute(
      { task: TASK_ID, type: "implementation", instructions: "do the thing", callerActorId },
      {}
    )) as { success: boolean; harness?: string; skillsEmbedded?: string[]; prompt?: string };
  }

  test("a Claude Code caller gets the lean prompt with no embedded skills", async () => {
    const result = await generateAs(
      "com.anthropic.claude-code:conv:2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61"
    );
    expect(result.success).toBe(true);
    expect(result.harness).toBe("claude-code");
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt ?? "").not.toContain("## Embedded Skills");
  });

  test("a connector caller gets skill names and no skill bodies (mt#5989)", async () => {
    const result = await generateAs(CONNECTOR_PROMPT_CALLER_ID);
    expect(result.harness).toBe("claude-code");
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt ?? "").toContain("## Recommended Skills");
    expect(result.prompt ?? "").not.toContain("## Embedded Skills");
  });

  test("a Cursor caller resolves to cursor, which only the caller id can supply", async () => {
    const result = await generateAs("com.cursor.cursor:proc:0123456789abcdef");
    expect(result.success).toBe(true);
    expect(result.harness).toBe("cursor");
  });
});

describe("session.generate_prompt — the description of intent (mt#5870)", () => {
  test("says what the write gate refuses, without a list of tools", () => {
    const command = createSessionGeneratePromptCommand(buildGetDeps(new FakeSessionProvider()));
    const { description } = (command.parameters as unknown as { intent: { description: string } })
      .intent;
    expect(description).toContain("every session tool that changes files");
    expect(description).not.toContain("session_search_replace");
  });
});
