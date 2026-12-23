/**
 * mt#6189: `tasks.get`, `session.start` and `tasks.claims.list` say who else is on a task.
 */
import { describe, expect, test } from "bun:test";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { Task } from "@minsky/domain/tasks/types";
import type { SystemEvent } from "@minsky/domain/storage/schemas/system-events-schema";
import type { CommandExecutionContext, InferParams } from "../../command-registry";
import { createSessionStartCommand } from "../session/basic-commands";
import { createTasksClaimsListCommand } from "./claims-command";
import { TasksGetCommand } from "./crud-commands";
import type { PeerActivity, PeerSources } from "./peer-activity";
import type { tasksGetParams } from "./task-parameters";

const ME = "com.anthropic.claude-code:conv:cbafdfe3-8d61-4e73-a679-e6f7ce9948a4";
const PEER = "com.anthropic.claude-code:conv:3a61b3a8-67a2-4536-8461-741a6c7f1b15";
const AT = "2026-12-22T10:00:00.000Z";

const PEER_NOTE =
  "A session.started event you did not cause is positive evidence of another actor. " +
  "An open claim is a signal, not proof: it says when to look closer, never who holds the task. " +
  "If another actor is here, do not recommend the same action: say which actor and what " +
  "evidence, and let the principal resolve who continues.";

const CLAIMS_NOTE =
  "A claim is a signal, not proof: it says when to look closer, never who holds the task. " +
  'An unfamiliar actorId may be your own, and an empty result is not "nobody": only a write ' +
  "claims. A fresh claim outranks a stale transcript: the claim shows a running process, while " +
  "its id only names a conversation and can go stale. An id you cannot confirm means " +
  '"unknown actor", never "no actor": do not dispatch the work again on it. A worker you ' +
  "dispatched writes to <session-dir>/subagents/agent-<id>.jsonl, not to the parent's " +
  "transcript: look there, or message it. Confirm any hit with events_list (relatedTaskId), " +
  "session_list, the open pull requests and the recent commits.";

const claim = (actorId: string, stale = false) => ({
  actorId,
  lastRefreshedAt: AT,
  stale,
});

const started = (actor: string | undefined, sessionId = "s-peer") =>
  ({
    eventType: "session.started",
    payload: { sessionId },
    actor,
    createdAt: AT,
  }) as unknown as SystemEvent;

function sources(input: {
  claims?: ReturnType<typeof claim>[];
  events?: SystemEvent[];
  asked?: string[];
}) {
  return async (): Promise<PeerSources> => ({
    claims: async (subjectId) => {
      input.asked?.push(subjectId);
      return input.claims ?? [];
    },
    startedSessions: async (taskId) => {
      input.asked?.push(taskId);
      return input.events ?? [];
    },
  });
}

const task: Task = { id: "mt#101", title: "Hold the order", status: "READY", spec: "## Summary\n" };
const service = () => new FakeTaskService({ initialTasks: [task] });
const graph = {
  getAncestors: async () => [],
  listChildren: async () => [],
} as unknown as TaskGraphService;
const MCP = { interface: "mcp", format: "json" } as CommandExecutionContext;

type Answer = { success: boolean; peerActivity?: PeerActivity };

describe("tasks.get: who else is on the task", () => {
  const get = (resolve: () => Promise<PeerSources | null>, callerActorId?: string) =>
    new TasksGetCommand(undefined, () => graph, service, undefined, undefined, resolve).execute(
      { taskId: "mt#101", json: true, callerActorId } as InferParams<typeof tasksGetParams>,
      MCP
    ) as Promise<Answer>;

  test("another actor's open claim is shown, under both keys of the task", async () => {
    const asked: string[] = [];
    const answer = await get(sources({ claims: [claim(PEER), claim(ME)], asked }), ME);
    expect(answer.peerActivity).toEqual({
      note: PEER_NOTE,
      claims: [{ actorId: PEER, lastRefreshedAt: AT }],
      sessions: [],
    });
    expect(asked.sort()).toEqual(["mt#101", "mt101"]);
  });

  test("another actor's started session is shown", async () => {
    const answer = await get(sources({ events: [started(PEER), started(ME, "s-mine")] }), ME);
    expect(answer.peerActivity).toEqual({
      note: PEER_NOTE,
      claims: [],
      sessions: [{ sessionId: "s-peer", actorId: PEER, startedAt: AT }],
    });
  });

  test("the caller's own claim and session say nothing", async () => {
    const answer = await get(sources({ claims: [claim(ME)], events: [started(ME)] }), ME);
    expect(answer.success).toBe(true);
    expect("peerActivity" in answer).toBe(false);
  });

  test("a stale claim and a session with no writer say nothing", async () => {
    const answer = await get(
      sources({ claims: [claim(PEER, true)], events: [started(undefined)] }),
      ME
    );
    expect("peerActivity" in answer).toBe(false);
  });

  test("an unknown caller is told nothing", async () => {
    const asked: string[] = [];
    const answer = await get(sources({ claims: [claim(PEER)], asked }), "  ");
    // The CLI path falls back to the harness environment, so only an explicit blank is certain
    // to be nobody where no harness runs the test.
    if (!process.env["CLAUDE_CODE_SESSION_ID"] && !process.env["CLAUDE_AGENT_ID"]) {
      expect("peerActivity" in answer).toBe(false);
      expect(asked).toEqual([]);
    }
  });

  test("a read that fails does not cost the caller the task", async () => {
    const answer = await get(async () => {
      throw new Error("connection lost");
    }, ME);
    expect(answer.success).toBe(true);
    expect("peerActivity" in answer).toBe(false);
  });
});

describe("session.start: who else is on the task", () => {
  const start = (resolve: () => Promise<PeerSources | null>) =>
    createSessionStartCommand(async () => ({}) as never, undefined, undefined, {
      peerSources: resolve,
      startSession: async () => ({ sessionId: "s-new", taskId: "mt#101" }),
    }).execute({ task: "mt#101", callerActorId: ME }, MCP) as Promise<Answer>;

  test("another actor's session is shown, the one just made is not", async () => {
    const answer = await start(
      sources({ events: [started(PEER), started(PEER, "s-new")], claims: [claim(ME)] })
    );
    expect(answer.peerActivity?.note).toBe(PEER_NOTE);
    expect(answer.peerActivity?.sessions.map((s) => s.sessionId)).toEqual(["s-peer"]);
  });

  test("only the caller's own says nothing", async () => {
    const answer = await start(sources({ claims: [claim(ME)], events: [started(ME)] }));
    expect("peerActivity" in answer).toBe(false);
  });
});

describe("tasks.claims.list: what a claim means", () => {
  const list = async (getProvider: () => unknown) =>
    (await createTasksClaimsListCommand(getProvider).execute(
      { taskId: "mt#101", includeStale: false, staleThresholdMs: undefined },
      MCP
    )) as { claims: unknown[]; note?: string };

  const providerWith = (rows: unknown[]) => () => ({
    getDatabaseConnection: async () => ({
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => rows }) }) }),
    }),
  });

  test("with a full list", async () => {
    const now = new Date();
    const answer = await list(
      providerWith([
        {
          id: "row",
          subjectKind: "task",
          subjectId: "mt101",
          actorId: PEER,
          claimedAt: now,
          lastRefreshedAt: now,
        },
      ])
    );
    expect(answer.claims).toHaveLength(1);
    expect(answer.note).toBe(CLAIMS_NOTE);
  });

  test("with an empty list, and with no database", async () => {
    expect((await list(providerWith([]))).note).toBe(CLAIMS_NOTE);
    expect((await list(() => undefined)).note).toBe(CLAIMS_NOTE);
  });
});
