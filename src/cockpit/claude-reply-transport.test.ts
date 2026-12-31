/** The per-reply transport (mt#7117) in ordinary use. See ./testing/claude-reply-chat.ts. */
/* eslint-disable custom/no-real-fs-in-tests -- named pipes, renames and hard links are the subject */
import { describe, expect, test } from "bun:test";
import { readdirSync, rmSync, statSync } from "fs";
import { join } from "path";
import { ChatFolder, listChatFolders, removeLeftovers } from "./claude-reply-folder";
import { isPresent } from "./claude-reply-process";
import type { ReplyDriver } from "./claude-reply-driver";
import { ClaudeReplyTransport } from "./claude-reply-transport";
import {
  LOCAL,
  REFUSED,
  ENDED,
  Cockpit,
  command,
  folder,
  noProcessLeft,
  replyOver,
  root,
  savedMessages,
  starts,
  until,
  useStandIn,
  base,
  env,
} from "./testing/claude-reply-chat";

useStandIn();

describe("a chat with a process only while it replies", () => {
  test("has none before the first message and after each reply, and goes on with the conversation", async () => {
    const cockpit = new Cockpit();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(starts()).toHaveLength(0);
    expect(cockpit.events).toHaveLength(0);

    cockpit.send("one");
    await replyOver(1);
    expect(noProcessLeft()).toBe(true);
    cockpit.send("two");
    await replyOver(2);

    expect(starts()).toHaveLength(2);
    expect(noProcessLeft()).toBe(true);
    expect(cockpit.answers()).toEqual(["answer to one", "answer to two"]);
    expect(savedMessages()).toEqual(["one", "two"]);
    expect(cockpit.costRows()).toEqual([0, 1]);
    // The receipts are for us. The host shows what was sent.
    expect(cockpit.frames("user")).toHaveLength(0);
    expect(cockpit.frames("minsky_operator_input")).toHaveLength(0);
  });

  test("keeps its files for the user alone, and only those of the last reply", async () => {
    const cockpit = new Cockpit();
    cockpit.send("one");
    await replyOver(1);
    cockpit.send("two");
    await replyOver(2);
    const dir = join(root, LOCAL);
    expect((readdirSync(dir) as string[]).sort()).toEqual(["2", "chat.json", "waiting"]);
    const modes = (path: string): string[] => {
      const info = statSync(path);
      const own = `${info.isDirectory() ? "dir" : "file"} ${(info.mode & 0o777).toString(8)}`;
      if (!info.isDirectory()) return [own];
      return [own, ...(readdirSync(path) as string[]).flatMap((name) => modes(join(path, name)))];
    };
    expect([...new Set(modes(dir))].sort()).toEqual(["dir 700", "file 600"]);
  });

  test("starts at once for a message sent while it was still looking around", async () => {
    const cockpit = new Cockpit(undefined, { retryMs: 60_000 });
    cockpit.send("one");
    await replyOver(1);
    expect(cockpit.answers()).toEqual(["answer to one"]);
  });

  test("a message during the reply reaches that reply", async () => {
    const cockpit = new Cockpit();
    cockpit.send("slow 8");
    await until("text", () => cockpit.frames("stream_event").length > 1);
    cockpit.send("and this");
    await replyOver(1);
    expect(cockpit.answers()).toEqual(["answer to slow 8 + and this"]);
    expect(starts()).toHaveLength(1);
  });

  test("a message far longer than the pipe arrives whole", async () => {
    const cockpit = new Cockpit();
    const long = "x".repeat(300_000);
    cockpit.send(long);
    await replyOver(1);
    expect(savedMessages()).toEqual([long]);
  });

  test("waits for a background command, and takes in the answer that follows it", async () => {
    const cockpit = new Cockpit();
    cockpit.send("background");
    await replyOver(1);
    expect(cockpit.answers()).toEqual(["answer to background", "the background command ended"]);
    expect(cockpit.costRows()).toEqual([0, 1]);
    expect(noProcessLeft()).toBe(true);
  });

  test("shows a message as not sent when Claude fails on it, and the chat goes on", async () => {
    const cockpit = new Cockpit();
    cockpit.send("die");
    await replyOver(1);
    const [ended] = cockpit.frames(ENDED);
    expect(ended?.["how"]).toBe("cut-off");
    expect(String(ended?.["error"])).toContain("it broke");
    cockpit.send("again");
    await replyOver(2);
    expect(cockpit.answers()).toEqual(["answer to again"]);
  });

  test("gives the message back when Claude cannot be started", async () => {
    rmSync(command);
    const cockpit = new Cockpit();
    cockpit.send("one");
    await replyOver(1);
    expect(cockpit.frames(REFUSED).map((frame) => frame["text"])).toEqual(["one"]);
    expect(folder().waiting()).toHaveLength(0);
  });
});

test("a chat between replies does not look at its files by itself", async () => {
  const cockpit = new Cockpit(undefined, {}, undefined, 0);
  cockpit.send("one");
  await replyOver(1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  let steps = 0;
  const folderOfDriver = cockpit.driver["folder"] as ChatFolder;
  const current = folderOfDriver.current.bind(folderOfDriver);
  folderOfDriver.current = () => {
    steps += 1;
    return current();
  };
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(steps).toBe(0);
  cockpit.send("two");
  await replyOver(2);
  expect(cockpit.answers()).toEqual(["answer to one", "answer to two"]);
});

test("a reply is settled without the key it was started with", async () => {
  let key: string | null = "test-key";
  const transport = new ClaudeReplyTransport({
    command,
    root,
    timing: { startMs: 100, retryMs: 20, pollMs: 10 },
    getAnthropicApiKey: () => key,
  });
  const start = { cwd: base, permissionMode: "default" as const, mcpConfig: null, env };
  const spawned = transport.spawn({ ...start, localId: LOCAL, authMode: "api-key" });
  if (!spawned.ok) throw new Error(spawned.reason);
  const ended: unknown[] = [];
  transport.attach(spawned.proc, base, (event) => {
    if ("raw" in event && event.raw["type"] === ENDED) ended.push(event.raw["how"]);
  });
  transport.sendUserTurn(spawned.proc, "slow 40 late deaf");
  await until("it runs", () => starts().length > 0);
  await until("taken in", () => savedMessages().length > 0);
  transport.sendUserTurn(spawned.proc, "not taken in");
  await until("handed over", () => (folder().current()?.messages().length ?? 0) === 2);
  key = null;
  transport.stopReply(spawned.proc);
  await until("the notice", () => ended.length > 0);
  expect(ended).toEqual(["stopped"]);
  (spawned.proc as ReplyDriver).close();
});

describe("stopping a reply", () => {
  function childPid(cockpit: Cockpit): number {
    const frame = cockpit.frames("system").find((candidate) => candidate["subtype"] === "child");
    return Number(frame?.["pid"] ?? 0);
  }

  for (const how of ["child", "child deaf"]) {
    test(`ends its process and the command it runs (${how})`, async () => {
      const cockpit = new Cockpit();
      cockpit.send(how);
      await until("the command", () => childPid(cockpit) > 0);
      expect(isPresent(childPid(cockpit))).toBe(true);
      expect(cockpit.transport.stopReply(cockpit.driver)).toBe("done");
      await replyOver(1);
      expect(isPresent(childPid(cockpit))).toBe(false);
      expect(noProcessLeft()).toBe(true);
      expect(cockpit.frames(ENDED).map((frame) => frame["how"])).toEqual(["stopped"]);
      cockpit.send("next");
      await replyOver(2);
      expect(cockpit.answers()).toEqual(["answer to next"]);
    });
  }

  test("ends a command that survives Claude", async () => {
    const cockpit = new Cockpit();
    cockpit.send("child deaf");
    await until("the command", () => childPid(cockpit) > 0);
    // Killed hard, it cannot end its command. So Claude is made unable to act on SIGTERM.
    const pid = folder().current()?.process()?.pid ?? 0;
    process.kill(pid, "SIGSTOP");
    cockpit.transport.stopReply(cockpit.driver);
    await replyOver(1);
    await until("the command is gone", () => !isPresent(childPid(cockpit)));
    expect(noProcessLeft()).toBe(true);
  }, 15_000);

  test("before the reply began gives the message back, and the page can write again", async () => {
    const cockpit = new Cockpit();
    cockpit.send("one");
    cockpit.transport.stopReply(cockpit.driver);
    await until("the refusal", () => cockpit.frames(REFUSED).length > 0);
    expect(cockpit.frames(ENDED).map((frame) => frame["how"])).toEqual(["stopped"]);
    expect(starts()).toHaveLength(0);
  });

  test("shows messages it had not taken in as not sent", async () => {
    const cockpit = new Cockpit();
    cockpit.send("slow 30 late deaf");
    await until("text", () => cockpit.frames("stream_event").length > 1);
    cockpit.send("too late");
    await until("written", () => (folder().current()?.messages().length ?? 0) === 2);
    cockpit.transport.stopReply(cockpit.driver);
    await replyOver(1);
    expect(cockpit.frames(REFUSED).map((frame) => frame["text"])).toEqual(["too late"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(starts()).toHaveLength(1);
  });

  // Expected the chat to end before. Which of the two a click meant depended on timing that nobody
  // sees, so a stop with no reply running now does nothing.
  test("between replies there is nothing to stop, and the chat goes on", async () => {
    const cockpit = new Cockpit();
    cockpit.send("one");
    await until("the result", () => cockpit.frames("result").length > 0);
    expect(cockpit.transport.stopReply(cockpit.driver)).toBe("done");
    await replyOver(1);
    expect(cockpit.transport.stopReply(cockpit.driver)).toBe("done");
    expect(folder().current()?.ended()?.how).toBe("complete");
    expect(cockpit.frames(ENDED)).toEqual([]);
    cockpit.send("two");
    await replyOver(2);
    expect(cockpit.answers()).toEqual(["answer to one", "answer to two"]);
  });
});

describe("the folder", () => {
  test("refuses an id that leads elsewhere", () => {
    expect(() => new ChatFolder("../elsewhere", root)).toThrow("Not the id of a chat");
  });

  test("keeps the output for the stated time after the reply, then removes it", () => {
    const chat = folder();
    chat.open(crypto.randomUUID());
    const files = chat.claimNext();
    files?.end({ at: "2026-12-31T10:00:00.000Z", how: "complete", nextTurn: 3 });
    const at = Date.parse("2026-12-31T10:00:00.000Z");
    expect(chat.removeSettled(1000, at + 999)).toBe(false);
    expect(chat.removeSettled(1000, at + 1000)).toBe(true);
    // Expected the folder to stay with its counts. It goes whole now, and the counts come from
    // whoever opens the chat again.
    expect(readdirSync(root)).toEqual([]);
    chat.open(crypto.randomUUID(), 3);
    const next = chat.claimNext();
    expect(next?.meta().firstTurn).toBe(3);
    // Another Cockpit that saw reply 1 must not take the new one for an old one.
    expect(next?.n).toBeGreaterThan(1);
  });

  test("a removal that breaks off leaves nothing that looks like an open reply", () => {
    const chat = folder();
    chat.open(crypto.randomUUID());
    chat.claimNext()?.end({ at: new Date(0).toISOString(), how: "complete", nextTurn: 3 });
    const gone = chat.moveAway();
    expect(gone).not.toBeNull();
    expect(chat.current()).toBeNull();
    expect(listChatFolders(root)).toEqual([]);
    removeLeftovers(root);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a Cockpit that slept for a day removes nothing that came meanwhile", () => {
    const chat = folder();
    chat.open(crypto.randomUUID());
    const files = chat.claimNext();
    files?.end({ at: new Date(0).toISOString(), how: "complete", nextTurn: 3 });
    // It decided to remove the chat, slept, and the other Cockpit went on in between.
    const moveAway = chat.moveAway.bind(chat);
    chat.moveAway = () => {
      chat.moveAway = moveAway;
      folder().claimNext();
      return moveAway();
    };
    expect(chat.removeIfSettled()).toBe(false);
    expect(chat.current()?.n).toBe(2);
    expect(chat.current()?.meta().firstTurn).toBe(3);
    chat.current()?.end({ at: new Date(0).toISOString(), how: "complete", nextTurn: 4 });
    chat.moveAway = () => {
      folder().enqueue({ id: crypto.randomUUID(), text: "late", line: "{}" });
      return moveAway();
    };
    expect(chat.removeIfSettled()).toBe(false);
    expect(chat.waiting()).toHaveLength(1);
  });
});
