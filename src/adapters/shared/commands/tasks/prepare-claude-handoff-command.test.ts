/**
 * Adapter tests for tasks.prepare-claude-handoff (mt#5591).
 *
 * The domain logic is covered in packages/domain/src/capacity/claude-handoff.test.ts;
 * these assert the thin adapter's boundary behavior using the in-memory fakes, so no
 * session is started and nothing touches disk or a model.
 */
import { captureWorkspaceEvents } from "../../../../utils/test-utils/workspace-events.ts";
import { describe, expect, test } from "bun:test";
import { ValidationError } from "@minsky/domain/errors";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { verifyWorkerSetup } from "../session/local-clove";
import { classifyTool } from "@minsky/shared/tool-effect";
import {
  CLAUDE_HANDOFF_COMMAND_ID,
  createPrepareClaudeHandoffCommand,
} from "./prepare-claude-handoff-command";

const CALLER_ACTOR = "com.openai.codex:conv:abc";
const WORKSPACE_ID = "11111111-2222-4333-8444-555555555555";

const validPremise = {
  premiseClaim: "the task spec is current and fully specifies the work",
  premiseFalsifier: "the spec cites a task whose status changed after it was written",
  premiseEvidence: "tasks_spec_get shows no changed refs and all criteria are checkable",
};

function makeCommand() {
  return createPrepareClaudeHandoffCommand(
    async () => new FakeSessionProvider(),
    () => new FakeTaskService()
  );
}

describe("tasks.prepare-claude-handoff adapter", () => {
  test("is registered under a stable id and classified as mutating", () => {
    expect(makeCommand().id).toBe(CLAUDE_HANDOFF_COMMAND_ID);
    expect(classifyTool(CLAUDE_HANDOFF_COMMAND_ID)).toBe("mutates");
  });

  test("refuses a raw remote request to select a host executable", async () => {
    await expect(
      makeCommand().execute(
        {
          taskId: "mt#9001",
          instructions: "work",
          ...validPremise,
          cloveBinary: "/opt/clove",
        } as never,
        { interface: "mcp" } as never
      )
    ).rejects.toThrow(/local CLI/);
  });

  test("withholds a failed start and rechecks managed readiness on every retry", async () => {
    const sessions = new FakeSessionProvider({ initialSessions: [] });
    const taskId = "mt#9001";
    const tasks = new FakeTaskService({
      initialTasks: [{ id: taskId, title: "Paint", status: "READY" }] as never,
    });
    const failed = { source: "clove", ready: false, reason: "compile" } as const;
    let ready = false;
    let optedIn = false;
    const command = createPrepareClaudeHandoffCommand(
      async () => sessions,
      () => tasks,
      undefined,
      undefined,
      {
        startSession: async (id, pilot) => {
          optedIn = Boolean(pilot);
          await sessions.addSession({
            sessionId: WORKSPACE_ID,
            taskId: id,
            repoName: "r",
            repoUrl: "u",
            createdAt: "2026-12-20T00:00:00Z",
            status: SessionStatus.CREATED,
          });
          return { sessionId: WORKSPACE_ID, setup: failed };
        },
        resolveSessionDir: async () => "/mock/workspace",
        workspaceReady: async () => true,
        dependenciesReady: async () => true,
        verifyWorkerSetup: async () => ({ source: "clove", ready, reason: "verification" }),
      }
    );
    const prepare = (cloveBinary?: string) =>
      command.execute(
        {
          taskId,
          cloveBinary,
          instructions: "work",
          callerActorId: CALLER_ACTOR,
          ...validPremise,
        } as never,
        { interface: "cli" } as never
      );
    const first = await prepare("/opt/clove");
    expect(optedIn).toBe(true);
    expect(first).toMatchObject({ status: "blocked", sessionId: WORKSPACE_ID, setup: failed });
    expect(first).not.toHaveProperty("prompt");
    const retry = await prepare();
    expect(retry).toMatchObject({ status: "blocked", setup: { ready: false } });
    expect(retry).not.toHaveProperty("prompt");
    ready = true;
    expect(await prepare()).toMatchObject({ status: "prepared", reused: true, setup: { ready } });
  });

  test.each(["compile", "nested", "pending"])(
    "withholds a reused ordinary fallback when its recorded setup is %s",
    async (reason) => {
      const taskId = "mt#9001";
      const sessions = new FakeSessionProvider({
        initialSessions: [
          {
            sessionId: WORKSPACE_ID,
            taskId,
            repoName: "r",
            repoUrl: "u",
            createdAt: "2026-12-20T00:00:00Z",
            status: SessionStatus.CREATED,
          },
        ],
      });
      const tasks = new FakeTaskService({
        initialTasks: [{ id: taskId, title: "Paint", status: "READY" }],
      });
      const setup = { source: "ordinary", ready: false, reason };
      const command = createPrepareClaudeHandoffCommand(
        async () => sessions,
        () => tasks,
        undefined,
        undefined,
        {
          resolveSessionDir: async () => "/mock/workspace",
          workspaceReady: async () => true,
          dependenciesReady: async () => true,
          verifyWorkerSetup: (id, dir, fresh) =>
            verifyWorkerSetup(id, dir, fresh, {
              managed: () => false,
              verify: async () => {
                throw new Error("Not a mounted copy");
              },
              fallbackFiles: { read: () => JSON.stringify({ id: WORKSPACE_ID, ...setup }) },
            }),
        }
      );
      const result = await command.execute(
        {
          taskId,
          instructions: "work",
          callerActorId: CALLER_ACTOR,
          ...validPremise,
        } as never,
        { interface: "cli" } as never
      );
      expect(result).toMatchObject({ status: "blocked", sessionId: WORKSPACE_ID, setup });
      expect(result).not.toHaveProperty("prompt");
    }
  );

  test("the premise gate rejects a thin premise before any lookup", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute(
        {
          taskId: "mt#9001",
          instructions: "do the work",
          type: "implementation",
          premiseClaim: "ok",
          premiseFalsifier: "ok",
          premiseEvidence: "ok",
          callerActorId: CALLER_ACTOR,
        } as never,
        { interface: "mcp" } as never
      )
    ).rejects.toThrow(ValidationError);
  });

  test("an ACTIVE session with no liveness provider fails closed instead of reading as idle", async () => {
    const sessions = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: WORKSPACE_ID,
          repoName: "r",
          repoUrl: "u",
          createdAt: "2026-12-20T00:00:00Z",
          taskId: "mt#9001",
          status: SessionStatus.ACTIVE,
        },
      ],
    });
    const tasks = new FakeTaskService({
      initialTasks: [{ id: "mt#9001", title: "t", status: "READY" } as never],
    });
    const cmd = createPrepareClaudeHandoffCommand(
      async () => sessions,
      () => tasks
    );
    const result = (await cmd.execute(
      {
        taskId: "mt#9001",
        instructions: "do the work",
        type: "implementation",
        ...validPremise,
        callerActorId: CALLER_ACTOR,
      } as never,
      { interface: "mcp" } as never
    )) as { status: string; reason?: string };
    expect(result).toMatchObject({ status: "blocked", reason: "session-unverified" });
  });

  describe("the direction lines of the task (mt#6168)", () => {
    // No day in the lines: the command reads the real clock to decide whether a year is printed.
    const LIST = [
      "## Direction (Eugene's words)",
      "",
      "### D1. Boats are painted before they are launched",
      "> paint every boat before it goes into the water",
      "State: decided.",
      "### D2. One ledger for all moorings",
      "> keep a single ledger for the moorings",
      "State: leaning.",
      "Carried by: nobody.",
    ].join("\n");
    const D1 = 'D1 [decided] "paint every boat before it goes into the water"';
    const D2 = 'D2 [leaning] "keep a single ledger for the moorings" · nobody carries it';

    /** The command with a session that is ready, and no workspace on disk to be checked. */
    function prepared(parentSpec: string) {
      const sessions = new FakeSessionProvider({
        initialSessions: [
          {
            sessionId: WORKSPACE_ID,
            repoName: "r",
            repoUrl: "u",
            createdAt: "2026-12-20T00:00:00Z",
            taskId: "mt#9001",
            status: SessionStatus.CREATED,
          },
        ],
      });
      const tasks = new FakeTaskService({
        initialTasks: [
          { id: "mt#9000", title: "Harbour", status: "IN-PROGRESS", spec: parentSpec },
          { id: "mt#9001", title: "Paint the dinghies", status: "READY", spec: "## Summary\n" },
        ] as never,
      });
      const graph = {
        getAncestors: async (id: string) => (id === "mt#9001" ? ["mt#9000"] : []),
        listChildren: async () => [],
      } as unknown as TaskGraphService;
      const cmd = createPrepareClaudeHandoffCommand(
        async () => sessions,
        () => tasks,
        () => undefined,
        () => graph,
        {
          resolveSessionDir: async () => "/mock/session-dir",
          workspaceReady: async () => true,
          dependenciesReady: async () => true,
        }
      );
      return (conversation: string) =>
        cmd.execute(
          {
            taskId: "mt#9001",
            instructions: "do the work",
            type: "implementation",
            ...validPremise,
            callerActorId: `com.openai.codex:conv:${conversation}`,
          } as never,
          { interface: "mcp" } as never
        ) as Promise<{
          status: string;
          prompt?: string;
          directions?: {
            home: string | null;
            lines: string[];
            more: number;
            couldNotLook?: string;
          };
        }>;
    }

    test("records the preparing caller once across creation and reuse", async () => {
      const { events, provider } = captureWorkspaceEvents();
      const sessions = new FakeSessionProvider({ initialSessions: [] });
      const taskId = "mt#9001";
      const sessionId = WORKSPACE_ID;
      const tasks = new FakeTaskService({
        initialTasks: [{ id: taskId, title: "Paint", status: "READY" }] as never,
      });
      const cmd = createPrepareClaudeHandoffCommand(
        async () => sessions,
        () => tasks,
        () => provider,
        undefined,
        {
          startSession: async () => {
            await sessions.addSession({
              sessionId,
              taskId,
              repoName: "r",
              repoUrl: "u",
              createdAt: "2026-12-20T00:00:00Z",
              status: SessionStatus.CREATED,
            });
            return { sessionId };
          },
          resolveSessionDir: async () => "/mock/session-dir",
          workspaceReady: async () => true,
          dependenciesReady: async () => true,
        }
      );
      const callerActorId = "com.openai.codex:conv:2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";
      const prepare = () =>
        cmd.execute(
          {
            taskId: "#9001",
            instructions: "do the work",
            type: "implementation",
            ...validPremise,
            callerActorId,
          } as never,
          { interface: "mcp" } as never
        );
      expect(await prepare()).toMatchObject({ status: "prepared" });
      expect(await prepare()).toMatchObject({ status: "prepared" });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: "session.started",
        actor: callerActorId,
        payload: { taskId, sessionId },
      });
    });

    test("the answer carries them as a field, and the brief prints the same lines", async () => {
      const prepare = prepared(LIST);
      const result = await prepare("handoff-lines");
      expect(result.status).toBe("prepared");
      expect(result.directions).toEqual({ home: "mt#9000", lines: [D2, D1], more: 0 });
      expect(result.prompt).toContain("## Direction this serves");
      expect(result.prompt).toContain(D2);
      expect(result.prompt).toContain(D1);
      // A handoff is a hand-out: the same conversation is shown them again the next time.
      expect((await prepare("handoff-lines")).directions?.lines).toEqual([D2, D1]);
    });

    test("a task that serves no list has no such field, and the brief no such section", async () => {
      const result = await prepared("## Summary\n")("handoff-no-list");
      expect(result.status).toBe("prepared");
      expect("directions" in result).toBe(false);
      expect(result.prompt).not.toContain("## Direction this serves");
    });

    test("a list that cannot be read is said in the field and in the brief", async () => {
      const unread = ["## Direction (Eugene's words)", "", '- "paint every boat first of all"'];
      const result = await prepared(unread.join("\n"))("handoff-unread");
      expect(result.status).toBe("prepared");
      expect(result.directions?.home).toBe("mt#9000");
      expect(result.directions?.lines).toEqual([]);
      expect(result.directions?.couldNotLook).toContain("could not be read");
      expect(result.prompt).toContain("mt#9000 holds a direction list that could not be read");
    });
  });

  test("an unrecognized MCP caller is blocked with a next step and creates nothing", async () => {
    const sessions = new FakeSessionProvider();
    const cmd = createPrepareClaudeHandoffCommand(
      async () => sessions,
      () => new FakeTaskService()
    );
    const result = (await cmd.execute(
      {
        taskId: "mt#9001",
        instructions: "do the work",
        type: "implementation",
        ...validPremise,
        callerActorId: "unknown:conv:abc",
      } as never,
      { interface: "mcp" } as never
    )) as { status: string; reason?: string; nextStep?: string };
    expect(result.status).toBe("blocked");
    expect(result.reason).toBe("unknown-caller");
    expect(result.nextStep).toContain("session_start");
    expect(await sessions.listSessions()).toEqual([]);
  });
});
