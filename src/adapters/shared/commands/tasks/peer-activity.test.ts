/**
 * mt#6189: `tasks.get`, `session.start` and `tasks.claims.list` say who else is on a task.
 */
import { captureWorkspaceEvents } from "../../../../utils/test-utils/workspace-events.ts";
import { describe, expect, test } from "bun:test";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { Task } from "@minsky/domain/tasks/types";
import { SessionStatus, type SessionRecord } from "@minsky/domain/session/types";
import type { SessionProviderInterface } from "@minsky/domain/session";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SystemEvent } from "@minsky/domain/storage/schemas/system-events-schema";
import type { CommandExecutionContext, InferParams } from "../../command-registry";
import { createSessionStartCommand } from "../session/basic-commands";
import { createTasksClaimsListCommand } from "./claims-command";
import { TasksGetCommand } from "./crud-commands";
import {
  peerActivityFor,
  peerSourcesFrom,
  type PeerActivity,
  type PeerSources,
} from "./peer-activity";
import type { tasksGetParams } from "./task-parameters";

const ME = "com.anthropic.claude-code:conv:cbafdfe3-8d61-4e73-a679-e6f7ce9948a4";
const PEER = "com.anthropic.claude-code:conv:3a61b3a8-67a2-4536-8461-741a6c7f1b15";
const AT = "2026-12-22T10:00:00.000Z";

const CONFIRM =
  "Confirm any hit with events_list (relatedTaskId), session_list, the open pull requests and " +
  "the recent commits";
const SURFACE =
  "do not recommend the same action: surface which actor and what evidence to the principal, " +
  "and let the principal resolve who continues.";
const PEER_NOTE =
  "A session.started event you did not cause is positive evidence of another actor. " +
  "An open claim is a signal, not proof: it says when to look closer, never who holds the task. " +
  `An unfamiliar actorId may be your own. ${CONFIRM}. ` +
  `If a probe returns "another actor is here", ${SURFACE}`;
const UNREAD = 'Peer activity could not be read: an empty result is not "nobody".';
const PROC = "com.anthropic.claude-code:proc:a1b2c3d4e5f6a7b8";
const HASH = "unknown:hash:a1b2c3d4e5f6a7b8";

const CLAIMS_NOTE =
  "A claim is a signal, not proof: it says when to look closer, never who holds the task. " +
  'An unfamiliar actorId may be your own, and an empty result is not "nobody": only a write ' +
  "claims, and reading or previewing a task does not. A fresh claim outranks a stale " +
  "transcript: the claim shows a running process, while its id only names a conversation and " +
  "can go stale, so that transcript's mtime tests the id, never whether a peer exists. An id " +
  'you cannot confirm means "unknown actor", never "no actor": do not dispatch the work again ' +
  "on it. A worker you dispatched writes to <session-dir>/subagents/agent-<id>.jsonl, not to " +
  `the parent's transcript: look there, or message it. ${CONFIRM}; a clean pull-request or ` +
  `commit search is silence, not absence. If another actor is here, ${SURFACE}`;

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

type Record_ = Pick<SessionRecord, "sessionId" | "status" | "prState" | "pullRequest">;
const open = (sessionId: string): Record_ => ({ sessionId });
const OPEN = [open("s-peer"), open("s-mine"), open("s-new")];
const records =
  (rows: Record_[] = OPEN) =>
  async () =>
    rows as SessionRecord[];

const task: Task = { id: "mt#101", title: "Hold the order", status: "READY", spec: "## Summary\n" };
const graph = {
  getAncestors: async () => [],
  listChildren: async () => [],
} as unknown as TaskGraphService;
const MCP = { interface: "mcp", format: "json" } as CommandExecutionContext;

type Answer = { success: boolean; peerActivity?: PeerActivity };
const NOBODY = { claims: [], sessions: [] };

describe("tasks.get: who else is on the task", () => {
  const get = (
    resolve: () => Promise<PeerSources | null>,
    callerActorId?: string,
    opts: { rows?: Record_[] | "unreadable"; status?: string } = {}
  ) =>
    new TasksGetCommand(
      undefined,
      () => graph,
      () =>
        new FakeTaskService({
          initialTasks: [{ ...task, status: opts.status ?? task.status }],
        }),
      () =>
        ({
          listSessions: async () => {
            if (opts.rows === "unreadable") throw new Error("sessions unreadable");
            return records(opts.rows)();
          },
          getSessionByTaskId: async () => null,
        }) as unknown as SessionProviderInterface,
      undefined,
      resolve
    ).execute(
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

  test("another actor's open session is shown", async () => {
    const answer = await get(sources({ events: [started(PEER), started(ME, "s-mine")] }), ME);
    expect(answer.peerActivity).toEqual({
      note: PEER_NOTE,
      claims: [],
      sessions: [{ sessionId: "s-peer", actorId: PEER, startedAt: AT }],
    });
  });

  test("the caller's own claim and session are read and found to be nobody", async () => {
    const answer = await get(sources({ claims: [claim(ME)], events: [started(ME)] }), ME);
    expect(answer.peerActivity).toEqual(NOBODY);
  });

  test("a stale claim and a session with no writer are nobody", async () => {
    const answer = await get(
      sources({ claims: [claim(PEER, true)], events: [started(undefined)] }),
      ME
    );
    expect(answer.peerActivity).toEqual(NOBODY);
  });

  const gone: Array<[string, Record_[]]> = [
    ["deleted", []],
    ["closed", [{ sessionId: "s-peer", status: SessionStatus.CLOSED }]],
    ["merged by status", [{ sessionId: "s-peer", status: SessionStatus.MERGED }]],
    [
      "merged by its PR state",
      [{ sessionId: "s-peer", prState: { branchName: "b", lastChecked: AT, mergedAt: AT } }],
    ],
    [
      "merged by its pull request",
      [{ sessionId: "s-peer", pullRequest: { state: "merged" } as SessionRecord["pullRequest"] }],
    ],
  ];
  for (const [name, rows] of gone) {
    test(`a ${name} session is not another actor`, async () => {
      const answer = await get(sources({ events: [started(PEER)] }), ME, { rows });
      expect(answer.peerActivity).toEqual(NOBODY);
    });
  }

  for (const status of ["DONE", "CLOSED"]) {
    test(`a session on a ${status} task is not another actor`, async () => {
      const answer = await get(sources({ events: [started(PEER)] }), ME, { status });
      expect(answer.peerActivity).toEqual(NOBODY);
    });
  }

  for (const [name, caller] of [
    ["process-scoped", PROC],
    ["hash-scoped", HASH],
  ] as const) {
    test(`a ${name} caller cannot be told apart, so nothing is asked`, async () => {
      const asked: string[] = [];
      const answer = await get(sources({ events: [started(PEER)], asked }), caller);
      expect("peerActivity" in answer).toBe(false);
      expect(asked).toEqual([]);
    });
  }

  test("a writer that cannot be compared is marked, not proven", async () => {
    const answer = await get(sources({ events: [started(PROC)], claims: [claim(HASH)] }), ME);
    expect(answer.peerActivity).toEqual({
      note: PEER_NOTE,
      claims: [{ actorId: HASH, lastRefreshedAt: AT, relation: "not-compared" }],
      sessions: [{ sessionId: "s-peer", actorId: PROC, startedAt: AT, relation: "not-compared" }],
    });
  });

  test("a read that fails says so, and keeps what the other read found", async () => {
    const answer = await get(
      async () => ({
        claims: async () => [claim(PEER)],
        startedSessions: async () => {
          throw new Error("connection lost");
        },
      }),
      ME
    );
    expect(answer.success).toBe(true);
    expect(answer.peerActivity).toEqual({
      note: PEER_NOTE,
      unread: UNREAD,
      claims: [{ actorId: PEER, lastRefreshedAt: AT }],
      sessions: [],
    });
  });

  test("unreadable session records, no database and a failed connection are not nobody", async () => {
    const unread = { unread: UNREAD, claims: [], sessions: [] };
    const events = sources({ events: [started(PEER)] });
    expect((await get(events, ME, { rows: "unreadable" })).peerActivity).toEqual(unread);
    expect((await get(async () => null, ME)).peerActivity).toEqual(unread);
    const broken = async () => {
      throw new Error("connection lost");
    };
    expect((await get(broken, ME)).peerActivity).toEqual(unread);
  });
});

describe("peerActivityFor", () => {
  test("an unknown caller is told nothing and nothing is read", async () => {
    let reads = 0;
    const answer = await peerActivityFor({
      taskId: "mt#101",
      callerActorId: null,
      resolveSources: async () => {
        reads += 1;
        return null;
      },
      sessionRecords: records(),
    });
    expect(answer).toBeUndefined();
    expect(reads).toBe(0);
  });
});

describe("peerSourcesFrom: what the real reads ask the database", () => {
  test("claims under the task's presence key, session.started events under its id", async () => {
    const wheres: string[] = [];
    const query = {
      from: () => query,
      orderBy: () => query,
      where: (condition: SQL) => {
        wheres.push(JSON.stringify(new PgDialect().sqlToQuery(condition).params));
        return query;
      },
      limit: () => query,
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
    };
    const read = await peerSourcesFrom(() => ({
      getDatabaseConnection: async () => ({ select: () => query }),
    }))();
    await read?.claims("mt101");
    await read?.startedSessions("mt#101");
    expect(wheres).toEqual(['["task","mt101"]', '["session.started","mt#101"]']);
  });
});

describe("session.start: who else is on the task", () => {
  const start = (resolve: () => Promise<PeerSources | null>, rows: Record_[] = OPEN) =>
    createSessionStartCommand(
      async () => ({ sessionProvider: { listSessions: records(rows) } }) as never,
      undefined,
      undefined,
      {
        peerSources: resolve,
        startSession: async () => ({ sessionId: "s-new", taskId: "mt#101" }),
      }
    ).execute({ task: "mt#101", callerActorId: ME }, MCP) as Promise<Answer>;

  test("records the same actor and workspace as dispatch", async () => {
    const { provider, events } = captureWorkspaceEvents();
    const command = createSessionStartCommand(
      async () => ({ sessionProvider: { listSessions: records(OPEN) } }) as never,
      () => provider,
      undefined,
      {
        peerSources: sources({ events: [] }),
        startSession: async () => ({ sessionId: "s-new", taskId: "mt#101" }),
      }
    );
    await command.execute({ task: "mt#101", callerActorId: ME }, MCP);
    expect(events).toMatchObject([
      {
        eventType: "session.started",
        actor: ME,
        relatedTaskId: "mt#101",
        relatedSessionId: "s-new",
      },
    ]);
  });

  test("reattaching an existing workspace keeps peer activity without a second start event", async () => {
    const { provider, events } = captureWorkspaceEvents();
    const command = createSessionStartCommand(
      async () => ({ sessionProvider: { listSessions: records(OPEN) } }) as never,
      () => provider,
      undefined,
      {
        peerSources: sources({ events: [started(PEER)] }),
        startSession: async (_deps, args) => {
          expect(args.callerActorId).toBe(ME);
          return { sessionId: "s-mine", taskId: "mt#101", reused: true };
        },
      }
    );

    const answer = (await command.execute(
      { task: "mt#101", sessionId: "s-mine", callerActorId: ME },
      MCP
    )) as Answer;

    expect(answer).toMatchObject({ success: true, session: { reused: true } });
    expect(answer.peerActivity?.sessions.map((s) => s.sessionId)).toEqual(["s-peer"]);
    expect(events).toEqual([]);
  });

  test("another actor's session is shown, the one just made is not", async () => {
    const answer = await start(
      sources({ events: [started(PEER), started(PEER, "s-new")], claims: [claim(ME)] })
    );
    expect(answer.peerActivity?.note).toBe(PEER_NOTE);
    expect(answer.peerActivity?.sessions.map((s) => s.sessionId)).toEqual(["s-peer"]);
  });

  test("a session that is already gone is not named", async () => {
    const answer = await start(sources({ events: [started(PEER)] }), [open("s-new")]);
    expect(answer.peerActivity).toEqual(NOBODY);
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

  test("when the read fails", async () => {
    const answer = await list(() => ({
      getDatabaseConnection: async () => {
        throw new Error("connection lost");
      },
    }));
    expect(answer.note).toBe(CLAIMS_NOTE);
  });

  test("with an empty list, and with no database", async () => {
    expect((await list(providerWith([]))).note).toBe(CLAIMS_NOTE);
    expect((await list(() => undefined)).note).toBe(CLAIMS_NOTE);
  });
});
