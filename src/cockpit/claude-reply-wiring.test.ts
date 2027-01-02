/**
 * How the Cockpit starts, resumes and picks up chats with a process per reply (mt#7117): the
 * switch, the host, the saved row and the start of the server. The agent is the stand-in, the
 * database is faked.
 */
import { describe, expect, test } from "bun:test";
import type { Server } from "http";
import express from "express";
import type { DrivenSessionRow } from "@minsky/domain/storage/schemas/driven-sessions-schema";
import { pickUpReplies } from "./claude-reply-boot";
import { ChatFolder } from "./claude-reply-folder";
import { isPresent } from "./claude-reply-process";
import { driveSelectionError } from "./drive-auth";
import {
  buildReconnectingDrivenSessionRecord,
  DrivenSessionRegistry,
  isDrivenSessionMidTurn,
  sendDrivenSessionInput,
  startDrivenSession,
  stopDrivenSession,
  TRANSPORT_ID_CLAUDE_PER_REPLY,
  type DrivenSessionRecord,
} from "./driven-session-host";
import {
  loadPersistedDrivenSessions,
  orchestrateDrivenSessionAttach,
  orchestrateDrivenSessionResume,
  replyChatDeps,
  type OrchestrateDrivenSessionResumeDeps,
} from "./driven-session-launch";
import type { ReplyDriver } from "./claude-reply-driver";
import { claimTrialChats } from "./claude-reply-owner";
import { mountDrivenSessionRoutes } from "./routes/driven-sessions";
import { base, command, env, starts, until, useStandIn } from "./testing/claude-reply-chat";

useStandIn();

const CLAUDE = "claude-code";
const OVER = "the reply is over";
const DB = {} as NonNullable<
  Awaited<ReturnType<NonNullable<OrchestrateDrivenSessionResumeDeps["getDb"]>>>
>;

function open(registry = new DrivenSessionRegistry()): DrivenSessionRecord {
  const transportId = TRANSPORT_ID_CLAUDE_PER_REPLY;
  const { record } = startDrivenSession({
    cwd: base,
    transportId,
    command,
    env,
    registry,
    mcpConfig: null,
  });
  return record;
}

async function die(record: DrivenSessionRecord): Promise<void> {
  const driver = record.proc as ReplyDriver;
  driver.close();
  await driver.finished;
}

function has(record: DrivenSessionRecord, type: string): boolean {
  return record.eventLog.some(({ payload }) => payload["type"] === type);
}

function answers(record: DrivenSessionRecord): string[] {
  return record.eventLog
    .filter(({ payload }) => payload["type"] === "assistant")
    .map(({ payload }) => {
      const message = payload["message"] as { content: Array<{ text: string }> };
      return message.content[0]?.text ?? "";
    });
}

/** The row as it was saved when the chat was opened, before its conversation was known. */
function rowOf(record: DrivenSessionRecord, changes: Partial<DrivenSessionRow> = {}) {
  return {
    localId: record.localId,
    harnessSessionId: null,
    harnessKind: record.harnessKind,
    transportId: record.transportId,
    harnessConversationId: null,
    authMode: record.authMode,
    cwd: record.cwd,
    permissionMode: record.permissionMode,
    taskId: null,
    minskySessionId: null,
    status: "spawned",
    unrecoverableReason: null,
    pid: null,
    pidCmdline: null,
    model: null,
    driverGeneration: 0,
    startedAt: new Date(record.startedAt),
    ...changes,
  } as DrivenSessionRow;
}

function resumeDeps(
  row: DrivenSessionRow,
  registry: DrivenSessionRegistry
): OrchestrateDrivenSessionResumeDeps {
  return {
    getDb: async () => DB,
    getPersisted: async () => row,
    withResumeLock: async (_db, _id, run) => ({ acquired: true, result: await run() }),
    registry,
    command,
    env,
    onStateChange: () => undefined,
    nextCostRow: async () => 0,
    killOrphan: async () => {
      throw new Error("nothing may be killed");
    },
  };
}

describe("a chat in the host", () => {
  test("stays open through its replies and a stop, with no pid to save", async () => {
    const record = open();
    expect(sendDrivenSessionInput(record, "one")).toBe(true);
    await until("the answer", () => has(record, "result"));
    expect(record.harnessSessionId).not.toBeNull();
    expect(record.pid).toBeUndefined();
    expect(record.costHistory).toHaveLength(1);
    await until("no process", () => starts().every(({ pid }) => !isPresent(pid)));
    expect(record.status).toBe("running");

    sendDrivenSessionInput(record, "slow 50");
    await until("text", () => record.eventLog.at(-1)?.payload["type"] === "stream_event");
    // A restart does not hurt this reply, so it must not hold one up.
    expect(isDrivenSessionMidTurn(record)).toBe(false);
    stopDrivenSession(record);
    await until("the stop", () => has(record, "minsky_reply_ended"));
    expect(record.status).toBe("running");
    // Expected "exited" before: a stop with no reply running ended the chat.
    await until("no process", () => starts().every(({ pid }) => !isPresent(pid)));
    stopDrivenSession(record);
    expect(record.status).toBe("running");
    expect(sendDrivenSessionInput(record, "onward")).toBe(true);
    await until("the answer", () => answers(record).includes("answer to onward"));
    await die(record);
  });

  test("only Claude's own binary may use it", () => {
    const allowed = (harness: string) =>
      driveSelectionError(harness, TRANSPORT_ID_CLAUDE_PER_REPLY, "api-key");
    expect(allowed(CLAUDE)).toBeNull();
    expect(allowed("codex")).toContain("Use acp");
    expect(allowed("claude-code-acp")).toContain("Use acp");
  });
});

describe("a Cockpit that starts", () => {
  test("follows a running reply, though the saved row does not know the conversation", async () => {
    const before = open();
    sendDrivenSessionInput(before, "slow 10");
    await until("text", () => has(before, "stream_event"));
    await die(before);

    const registry = new DrivenSessionRegistry();
    const row = rowOf(before);
    await loadPersistedDrivenSessions({
      getDb: async () => DB,
      listNonTerminal: async () => [row],
      registry,
      persistTerminalVerdict: async () => {
        throw new Error("the chat must not be retired");
      },
      pickUpReplies: (deps) =>
        pickUpReplies({
          ...deps,
          resume: (localId) => orchestrateDrivenSessionResume(localId, resumeDeps(row, registry)),
        }),
    });
    const after = registry.get(before.localId);
    if (!after) throw new Error("the chat is not registered");
    expect(after.harnessSessionId).toBe(before.harnessSessionId);
    expect(after.driverGeneration).toBe(1);
    expect(after.logStartsWith).toEqual(["slow 10"]);
    const reply = new ChatFolder(before.localId).current();
    expect(after.resumedAt).toBe(reply?.meta().startedAt ?? "no reply");
    await until("the answer", () => has(after, "result"));
    expect(answers(after)).toEqual(["answer to slow 10"]);
    expect(starts()).toHaveLength(1);

    // Its page connects now. It gets this record, not another driver.
    const again = await orchestrateDrivenSessionResume(before.localId, resumeDeps(row, registry));
    expect(again).toEqual({ outcome: "resumed", record: after });
    await die(after);
  });

  test("opens an idle chat without starting a process or sending a notice", async () => {
    const before = open();
    sendDrivenSessionInput(before, "one");
    await until(OVER, () => Boolean(new ChatFolder(before.localId).current()?.ended()));
    await die(before);
    const registry = new DrivenSessionRegistry();
    const row = rowOf(before, { harnessSessionId: before.harnessSessionId, status: "running" });
    const outcome = await orchestrateDrivenSessionResume(before.localId, resumeDeps(row, registry));
    if (outcome.outcome !== "resumed") throw new Error(outcome.outcome);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(starts()).toHaveLength(1);
    expect(outcome.record.eventLog).toEqual([]);
    sendDrivenSessionInput(outcome.record, "two");
    await until("the answer", () => answers(outcome.record).length > 0);
    expect(answers(outcome.record)).toEqual(["answer to two"]);
    await die(outcome.record);
  });

  test("ends the process of a reply whose chat was never saved, once it is done", async () => {
    const before = open();
    sendDrivenSessionInput(before, "slow 5");
    await until("text", () => has(before, "stream_event"));
    await die(before);
    await pickUpReplies({
      isSaved: async () => false,
      resume: async () => {
        throw new Error("there is no such chat");
      },
    });
    const pid = starts()[0]?.pid ?? 0;
    expect(isPresent(pid)).toBe(true);
    await until("the process is gone", () => !isPresent(pid));
    expect(new ChatFolder(before.localId).current()?.stopRequested()).toBe(false);
  });
});

test("cost rows are numbered on from the database when the chat's folder is gone", async () => {
  const before = open();
  sendDrivenSessionInput(before, "one");
  await until(OVER, () => Boolean(new ChatFolder(before.localId).current()?.ended()));
  await die(before);
  expect(new ChatFolder(before.localId).removeSettled(0)).toBe(true);
  const registry = new DrivenSessionRegistry();
  const row = rowOf(before, { harnessSessionId: before.harnessSessionId });
  const deps = { ...resumeDeps(row, registry), nextCostRow: async () => 7 };
  const outcome = await orchestrateDrivenSessionResume(before.localId, deps);
  if (outcome.outcome !== "resumed") throw new Error(outcome.outcome);
  sendDrivenSessionInput(outcome.record, "two");
  await until("the result", () => outcome.record.costHistory.length > 0);
  expect(outcome.record.costHistory[0]?.turnIndex).toBe(7);
  await die(outcome.record);
});

test("a stop of a chat that is loaded but not opened ends its reply", async () => {
  const before = open();
  sendDrivenSessionInput(before, "child");
  await until("the command", () => before.eventLog.some(({ payload }) => payload["pid"]));
  await die(before);
  const placeholder = buildReconnectingDrivenSessionRecord({
    localId: before.localId,
    harnessSessionId: before.harnessSessionId,
    transportId: TRANSPORT_ID_CLAUDE_PER_REPLY,
    cwd: base,
    permissionMode: "default",
    taskId: null,
    minskySessionId: null,
    status: "reconnecting",
    unrecoverableReason: null,
    driverGeneration: 0,
    startedAt: before.startedAt,
  });
  await claimTrialChats();
  // Its workspace can be gone while its reply runs on. Then it is no less to be stopped.
  placeholder.status = "unrecoverable";
  expect(stopDrivenSession(placeholder)).toBe(true);
  await until("the process is gone", () => starts().every(({ pid }) => !isPresent(pid)));
  // Expected false before: a chat with nothing to stop is stopped, as an opened one is.
  expect(stopDrivenSession({ ...placeholder, localId: "unknown" })).toBe(true);
});

test("opening a chat and asking whether it is saved use the same database handle", async () => {
  const handles: unknown[] = [];
  const execute = async function (this: unknown) {
    handles.push(this);
    return [];
  };
  const db = { execute } as unknown as typeof DB;
  const getDb = async () => db;
  const deps = replyChatDeps(new DrivenSessionRegistry(), getDb);
  expect(await deps.isSaved("a")).toBe(false);
  expect(await deps.resume("a")).toEqual({ outcome: "not-found" });
  expect(handles).toEqual([db, db]);
});

describe("attaching a conversation that is already a chat of the trial", () => {
  const NO_HOLDER = { liveness: "not_running" as const, holder: null, basis: "test: not held" };
  const IDLE = {
    getDb: async () => DB,
    locateConversation: async () => ({ jsonlPath: "/x.jsonl", cwd: base }),
    readPresence: async () => "IDLE" as const,
    classifyHolder: async () => NO_HOLDER,
  };

  async function chatWithReply(): Promise<DrivenSessionRecord> {
    const chat = open();
    sendDrivenSessionInput(chat, "one");
    await until(OVER, () => Boolean(new ChatFolder(chat.localId).current()?.ended()));
    return chat;
  }

  test("opens that chat, found by its record, also when its folder is gone", async () => {
    const chat = await chatWithReply();
    new ChatFolder(chat.localId).removeSettled(0);
    const registry = new DrivenSessionRegistry();
    registry.register(chat);
    const row = rowOf(chat, { harnessSessionId: chat.harnessSessionId });
    const outcome = await orchestrateDrivenSessionAttach(chat.harnessSessionId ?? "", {
      ...resumeDeps(row, registry),
      ...IDLE,
      resumeChat: (localId) => orchestrateDrivenSessionResume(localId, resumeDeps(row, registry)),
    });
    expect(outcome).toEqual({ outcome: "attached", record: chat });
    await die(chat);
  });

  test("finds it in the database, and attaches no second one when it cannot be opened", async () => {
    const outcome = await orchestrateDrivenSessionAttach("theirs", {
      ...IDLE,
      registry: new DrivenSessionRegistry(),
      savedReplyChat: async () => "their-chat",
      resumeChat: async () => ({ outcome: "not-found" }),
    });
    expect(outcome).toMatchObject({ outcome: "refused", reason: "own-chat" });
  });

  test("is refused while another program holds an idle one", async () => {
    const chat = await chatWithReply();
    const registry = new DrivenSessionRegistry();
    registry.register(chat);
    const outcome = await orchestrateDrivenSessionAttach(chat.harnessSessionId ?? "", {
      ...IDLE,
      registry,
      readPresence: async () => "LIVE" as const,
      resumeChat: async () => {
        throw new Error("it must not be opened");
      },
    });
    expect(outcome).toMatchObject({ outcome: "refused", reason: "live-writer" });
    await die(chat);
  });
});

test("a chat of another Cockpit is not opened, and its page says who has it", async () => {
  const chat = open();
  const registry = new DrivenSessionRegistry();
  const row = rowOf(chat, { harnessSessionId: "c1" });
  const deps = { ...resumeDeps(row, registry), claimTrialChats: async () => false };
  const outcome = await orchestrateDrivenSessionResume(chat.localId, deps);
  expect(outcome).toMatchObject({ outcome: "unrecoverable", retryable: true });
  expect(outcome.outcome === "unrecoverable" && outcome.reason).toContain("Another Cockpit");
  // Listed, so that its page has something to show the reason on, and can try again.
  expect(registry.list().map(({ status }) => status)).toEqual(["reconnecting"]);
  await die(chat);
});

describe("the switch, on the route of the page", () => {
  async function start(on: boolean, body: Record<string, unknown>, owner = true) {
    const app = express();
    app.use(express.json());
    const registry = new DrivenSessionRegistry();
    mountDrivenSessionRoutes(app, {
      registry,
      command,
      scratchCwd: base,
      processPerReply: () => on,
      claimTrialChats: async () => owner,
      onHarnessSessionLinked: () => undefined,
      onStateChange: () => undefined,
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/api/driven-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      const [record] = registry.list();
      if (record?.transportId === TRANSPORT_ID_CLAUDE_PER_REPLY) await die(record);
      return { status: response.status, transportId: record?.transportId };
    } finally {
      server.close();
    }
  }

  test("on: a Claude chat gets a process per reply", async () => {
    expect(await start(true, {})).toEqual({
      status: 201,
      transportId: TRANSPORT_ID_CLAUDE_PER_REPLY,
    });
  });

  test("on, but another Cockpit has these chats: it gets the present way", async () => {
    expect(await start(true, {}, false)).toEqual({
      status: 201,
      transportId: "claude-stream-json",
    });
  });

  test("off: it cannot be asked for either", async () => {
    const asked = { transportId: TRANSPORT_ID_CLAUDE_PER_REPLY };
    expect(await start(false, asked)).toEqual({ status: 400, transportId: undefined });
  });
});
