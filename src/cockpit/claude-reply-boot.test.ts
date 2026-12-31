/**
 * What a starting Cockpit does about the folders of chats with a process per reply (mt#7117), and
 * that a bad folder or a stalled chat costs no other chat anything.
 */
/* eslint-disable custom/no-real-fs-in-tests -- damaged and unreadable files are the subject */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import type { DrivenSessionRow } from "@minsky/domain/storage/schemas/driven-sessions-schema";
import {
  chatOfConversation,
  MAX_TRIES,
  pickUpReplies,
  stopUnopenedChat,
  type PickUpRepliesDeps,
  withKnownConversation,
} from "./claude-reply-boot";
import { ChatFolder, drivesRoot, KEEP_REPLY_MS } from "./claude-reply-folder";
import { claimTrialChats } from "./claude-reply-owner";
import { isPresent, startReplyProcess } from "./claude-reply-process";
import { DrivenSessionRegistry, TRANSPORT_ID_CLAUDE_PER_REPLY } from "./driven-session-host";
import {
  loadPersistedDrivenSessions,
  reconcilePersistedDrivenSessions,
} from "./driven-session-launch";
import {
  base,
  Cockpit,
  command,
  conversation,
  env,
  folder,
  LOCAL,
  replyOver,
  root,
  starts,
  until,
  useStandIn,
} from "./testing/claude-reply-chat";

useStandIn();

const DAY = KEEP_REPLY_MS;
const CHAT_FILE = "chat.json";
const GONE = "the process is gone";
const NEVER = new Promise<never>(() => undefined);

async function pickUp(changes: Partial<PickUpRepliesDeps> = {}) {
  const { chats } = await pickUpReplies({
    resume: async () => ({ outcome: "not-found" }),
    isSaved: async () => false,
    root,
    timing: { quietMs: 300, startMs: 300, pollMs: 10, retryMs: 20 },
    ...changes,
  });
  return chats;
}

/** What is left of the chats, beside the note of who owns them. */
const left = () => (readdirSync(root) as string[]).filter((name) => !name.startsWith(".owner"));

/** A chat whose folder cannot be read as one: its record is a folder. */
function unreadableChat(localId: string, at = root): string {
  mkdirSync(join(at, localId, CHAT_FILE), { recursive: true });
  return localId;
}

async function finishedWithoutCockpit(): Promise<void> {
  const cockpit = new Cockpit();
  cockpit.send("one");
  await until("the result", () => cockpit.frames("result").length > 0);
  await cockpit.die();
}

describe("a reply whose chat is not known", () => {
  test("loses its process at once, and its files after the stated time", async () => {
    await finishedWithoutCockpit();
    await pickUp();
    await until(GONE, () => starts().every(({ pid }) => !isPresent(pid)));
    expect(folder().current()?.ended()).toBeNull();
    await pickUp({ now: Date.now() + DAY / 2 });
    expect(folder().current()).not.toBeNull();

    const later = Date.now() + DAY + 60_000;
    expect(await pickUp({ now: later })).toEqual([
      { localId: LOCAL, result: "removed", reason: "not-found" },
    ]);
    expect(left()).toEqual([]);
  });

  test("a message that waits in it is removed after that time too", async () => {
    folder().open(crypto.randomUUID());
    folder().enqueue({ id: crypto.randomUUID(), text: "private", line: "{}" });
    await pickUp({ now: Date.now() + DAY / 2 });
    expect(folder().waiting()).toHaveLength(1);
    await pickUp({ now: Date.now() + DAY + 60_000 });
    expect(folder().waiting()).toHaveLength(0);
  });

  test("nothing unsettled is removed while the database cannot say which chats exist", async () => {
    folder().open(crypto.randomUUID());
    folder().enqueue({ id: crypto.randomUUID(), text: "wanted", line: "{}" });
    const isSaved = () => Promise.reject(new Error("no database"));
    for (let i = 0; i < 10; i++) await pickUp({ now: Date.now() + 2 * DAY, isSaved });
    expect(folder().waiting()).toHaveLength(1);
  });

  test("a message of a chat this Cockpit did not load is sent, not removed", async () => {
    folder().open(crypto.randomUUID());
    folder().enqueue({ id: crypto.randomUUID(), text: "wanted", line: "{}" });
    const asked: string[] = [];
    const resume = async (localId: string) => {
      asked.push(localId);
      return { outcome: "resumed" };
    };
    const later = Date.now() + 2 * DAY;
    expect(await pickUp({ now: later, resume })).toEqual([{ localId: LOCAL, result: "opened" }]);
    expect(asked).toEqual([LOCAL]);
    expect(folder().waiting()).toHaveLength(1);
  });

  test("a process that was started and given nothing is ended", async () => {
    folder().open(crypto.randomUUID());
    folder().enqueue({ id: crypto.randomUUID(), text: "one", line: "{}" });
    const files = folder().claimNext();
    if (!files) throw new Error("not claimed");
    startReplyProcess(files, { command, args: ["--session-id", conversation()], cwd: base, env });
    await until("a start", () => starts().length > 0);
    await pickUp();
    await until(GONE, () => starts().every(({ pid }) => !isPresent(pid)));
    expect(folder().waiting()).toHaveLength(1);
  });
});

test("drafts that a crash left are removed", async () => {
  folder().open(crypto.randomUUID());
  const old = join(folder().dir, "draft-old");
  const message = join(folder().dir, "waiting", "m.json.x.tmp");
  mkdirSync(old);
  writeFileSync(message, "half a private message");
  const hourAgo = new Date(Date.now() - 3_600_000);
  for (const path of [old, message]) utimesSync(path, hourAgo, hourAgo);
  mkdirSync(join(folder().dir, "draft-new"));
  const damaged = join(folder().dir, "waiting", "n.json.damaged");
  writeFileSync(damaged, "private");
  const twoDaysAgo = new Date(Date.now() - 2 * DAY);
  utimesSync(damaged, twoDaysAgo, twoDaysAgo);
  await pickUp();
  expect(existsSync(old)).toBe(false);
  expect(existsSync(message)).toBe(false);
  expect(existsSync(damaged)).toBe(false);
  // Expected a fresh one to stay before, as another Cockpit could be making it. Only the owner makes
  // any, never across a look, so every one is left over.
  expect(existsSync(join(folder().dir, "draft-new"))).toBe(false);
});

describe("picking up says what became of each chat", () => {
  async function withOutcome(outcome: string) {
    await finishedWithoutCockpit();
    return pickUp({ resume: async () => ({ outcome }) });
  }

  test("opened", async () => {
    expect(await withOutcome("resumed")).toEqual([{ localId: LOCAL, result: "opened" }]);
  });

  test("not opened: the process is ended all the same", async () => {
    expect(await withOutcome("not-found")).toEqual([
      { localId: LOCAL, result: "failed", reason: "not-found" },
    ]);
    await until(GONE, () => starts().every(({ pid }) => !isPresent(pid)));
  });

  test("left to the other Cockpit that has it", async () => {
    expect(await withOutcome("locked")).toEqual([{ localId: LOCAL, result: "locked" }]);
  });
});

describe("a chat that cannot be opened", () => {
  const saved = async () => true;
  const waitingChat = () => {
    folder().open(crypto.randomUUID());
    folder().enqueue({ id: crypto.randomUUID(), text: "one", line: "{}" });
  };

  test("for good: it is said once, not tried again, and its files go in time", async () => {
    waitingChat();
    const reason = "The folder of this chat no longer exists";
    let tries = 0;
    const told: string[] = [];
    const deps = {
      isSaved: saved,
      resume: async () => ({ outcome: "unrecoverable", reason: (tries++, reason) }),
      giveUp: (_localId: string, why: string) => void told.push(why),
    };
    for (let i = 0; i < 4; i++) await pickUp(deps);
    expect(tries).toBe(1);
    expect(told).toEqual([reason]);
    expect(folder().waiting()).toHaveLength(1);
    await pickUp({ ...deps, now: Date.now() + DAY + 60_000 });
    expect(left()).toEqual([]);
  });

  test("for now: it is tried a stated number of times", async () => {
    waitingChat();
    let tries = 0;
    const told: string[] = [];
    const deps = {
      isSaved: saved,
      resume: async () => {
        tries++;
        throw new Error("no connection");
      },
      giveUp: (_localId: string, why: string) => void told.push(why),
    };
    for (let i = 0; i < 9; i++) await pickUp(deps);
    expect(tries).toBe(MAX_TRIES);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("no connection");
  });

  test("and that the database has: its message stays, however long that lasts", async () => {
    waitingChat();
    let tries = 0;
    const resume = async () => ({ outcome: "not-found", reason: String(tries++) });
    const now = Date.now() + DAY + 60_000;
    for (let i = 0; i < MAX_TRIES + 5; i++) await pickUp({ isSaved: saved, resume, now });
    expect(folder().waiting()).toHaveLength(1);
    expect(tries).toBeLessThanOrEqual(MAX_TRIES + 1);
  });

  test("is tried once more before its files go", async () => {
    waitingChat();
    const isSaved = saved;
    let works = false;
    const resume = async () => ({ outcome: works ? "resumed" : "not-found" });
    for (let i = 0; i < MAX_TRIES; i++) await pickUp({ isSaved, resume });
    works = true;
    const now = Date.now() + DAY + 60_000;
    expect(await pickUp({ isSaved, resume, now })).toEqual([{ localId: LOCAL, result: "opened" }]);
    expect(folder().waiting()).toHaveLength(1);
  });
});

test("a stop reaches a reply whose chat is not open here", async () => {
  const cockpit = new Cockpit();
  cockpit.send("child");
  await until("the command", () => cockpit.frames("system").length > 1);
  await cockpit.die();
  await claimTrialChats(root);
  expect(stopUnopenedChat(LOCAL, root)).toBe("done");
  await until(GONE, () => starts().every(({ pid }) => !isPresent(pid)));
  // Expected "failed" before. Nothing runs and nothing waits, so there is nothing left to stop.
  expect(stopUnopenedChat("no-such-chat", root)).toBe("done");
  folder().open(crypto.randomUUID());
  const idle = new ChatFolder("idle", root);
  idle.open(crypto.randomUUID());
  expect(stopUnopenedChat("idle", root)).toBe("done");
  // This one would still go out.
  idle.enqueue({ id: crypto.randomUUID(), text: "one", line: "{}" });
  expect(stopUnopenedChat("idle", root)).toBe("failed");
});

describe("one bad chat", () => {
  test("a stalled one and an unreadable one do not keep a third from being picked up", async () => {
    for (const localId of ["a-stalled", "z-good"]) {
      const chat = new ChatFolder(localId, root);
      chat.open(crypto.randomUUID());
      chat.enqueue({ id: crypto.randomUUID(), text: "one", line: "{}" });
    }
    unreadableChat("b-broken");
    mkdirSync(join(root, "b-broken", "1", "end.json"), { recursive: true });
    const results = await pickUp({
      resumeTimeoutMs: 50,
      resume: (localId) =>
        localId === "a-stalled" ? NEVER : Promise.resolve({ outcome: "resumed" }),
    });
    expect(results.map(({ localId, result }) => `${localId} ${result}`)).toEqual([
      "a-stalled failed",
      "b-broken failed",
      "z-good opened",
    ]);
  });

  test("a folder of all chats that cannot be read is no error for the start", async () => {
    writeFileSync(root, "not a folder");
    const deps = { root, isSaved: async () => false, resume: async () => ({ outcome: "x" }) };
    // Nothing can be done there, so the look is not reported as a good one.
    expect(await pickUpReplies(deps)).toEqual({ ok: false, chats: [] });
    rmSync(root);
  });

  test("does not stop another conversation from being attached", () => {
    unreadableChat("a-broken");
    folder().open("wanted-conversation");
    expect(chatOfConversation("wanted-conversation", root)).toBe(LOCAL);
    expect(chatOfConversation("another", root)).toBeNull();
  });

  test("a damaged file counts as missing, and the chat goes on", async () => {
    const cockpit = new Cockpit();
    cockpit.send("one");
    await replyOver(1);
    writeFileSync(join(folder().dir, CHAT_FILE), "");
    writeFileSync(folder().current()?.path("end.json") ?? "", '{"at":');
    cockpit.send("two");
    await until("the answer", () => cockpit.answers().includes("answer to two"));
    expect(starts()).toHaveLength(2);
  });

  test("a folder that breaks under an open chat ends no server, and the page says so", async () => {
    const lost: unknown[] = [];
    const note = (reason: unknown) => lost.push(reason);
    process.on("unhandledRejection", note);
    try {
      folder().open(crypto.randomUUID());
      const waiting = join(folder().dir, "waiting");
      const cockpit = new Cockpit(conversation(), {}, () => {
        rmSync(waiting, { recursive: true });
        writeFileSync(waiting, "not a folder");
      });
      await until("the notice", () => cockpit.frames("minsky_reply_ended").length > 0);
      expect(String(cockpit.frames("minsky_reply_ended")[0]?.["error"])).toContain("files");
      // Thrown from here it would reach the server's socket handler, and end every chat.
      expect(cockpit.transport.stopReply(cockpit.driver)).toBe("failed");
      expect(cockpit.transport.sendUserTurn(cockpit.driver, "lost?")).toBe(false);
      expect(lost).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });
});

describe("chats that never used the trial", () => {
  const DB = {} as never;
  const row = (localId: string, changes: Partial<DrivenSessionRow> = {}) =>
    ({
      localId,
      harnessSessionId: `conversation-of-${localId}`,
      harnessKind: "claude-code",
      transportId: "claude-stream-json",
      harnessConversationId: null,
      authMode: "subscription",
      cwd: base,
      permissionMode: "default",
      taskId: null,
      minskySessionId: null,
      status: "running",
      unrecoverableReason: null,
      pid: null,
      pidCmdline: null,
      model: null,
      driverGeneration: 0,
      startedAt: new Date(),
      ...changes,
    }) as DrivenSessionRow;

  test("are all loaded beside a trial chat that cannot be read, which is not retired", async () => {
    const localId = unreadableChat(`broken-${crypto.randomUUID()}`, drivesRoot());
    const registry = new DrivenSessionRegistry();
    const trial = { transportId: TRANSPORT_ID_CLAUDE_PER_REPLY, harnessSessionId: null };
    const verdicts: string[] = [];
    const outcome = await reconcilePersistedDrivenSessions({
      getDb: async () => DB,
      listNonTerminal: async () => [
        row(localId, trial),
        row("ordinary"),
        row("codex", { harnessKind: "codex", transportId: "acp" }),
      ],
      registry,
      persistTerminalVerdict: (async (_db: unknown, input: { localId: string }) => {
        verdicts.push(input.localId);
      }) as never,
    });
    expect(registry.list().map((record) => record.localId)).toEqual(["ordinary", "codex"]);
    expect(outcome).toEqual({ kind: "loaded", count: 2, retired: 0, degraded: ["chat-folder"] });
    expect(verdicts).toEqual([]);
    expect(withKnownConversation(row(localId, trial))).toBeNull();
    rmSync(join(drivesRoot(), localId), { recursive: true });
  });

  test("are loaded whatever becomes of the pick-up", async () => {
    const registry = new DrivenSessionRegistry();
    const count = await loadPersistedDrivenSessions({
      getDb: async () => DB,
      listNonTerminal: async () => [row("ordinary")],
      registry,
      pickUpReplies: async () => {
        throw new Error("everything is broken");
      },
    });
    expect(count).toBe(1);
    expect(registry.get("ordinary")?.status).toBe("reconnecting");
  });
});
