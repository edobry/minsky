/**
 * The per-reply transport (mt#7117) when a Cockpit dies, at each step of a reply, and with two
 * Cockpits. See ./testing/claude-reply-chat.ts.
 */
/* eslint-disable custom/no-real-fs-in-tests -- named pipes, renames and hard links are the subject */
import { describe, expect, test } from "bun:test";
import { closeSync, constants, openSync, readFileSync, writeFileSync, writeSync } from "fs";
import { ChatFolder, type ReplyFiles } from "./claude-reply-folder";
import { isPresent, startReplyProcess } from "./claude-reply-process";
import { findConversationFile } from "./claude-reply-transport";
import {
  REFUSED,
  ENDED,
  Cockpit,
  base,
  command,
  conversation,
  env,
  folder,
  noProcessLeft,
  replyOver,
  savedMessages,
  starts,
  until,
  useStandIn,
} from "./testing/claude-reply-chat";

useStandIn();

/** Everything the page shows of the reply, from the view of one Cockpit. */
function shown(cockpit: Cockpit) {
  return {
    asked: cockpit.frames("minsky_operator_input").map((frame) => frame["text"]),
    answers: cockpit.answers(),
    refused: cockpit.frames(REFUSED).map((frame) => frame["text"]),
  };
}

/** A chat whose last Cockpit is gone, with nothing sent yet. */
function chatWithoutCockpit(): ChatFolder {
  folder().open(crypto.randomUUID());
  return folder();
}

function message(text: string) {
  const id = crypto.randomUUID();
  const content = [{ type: "text", text }];
  const line = JSON.stringify({ type: "user", uuid: id, message: { role: "user", content } });
  return { id, text, line };
}

function start(files: ReplyFiles): void {
  const flag = findConversationFile(conversation(), env) ? "--resume" : "--session-id";
  startReplyProcess(files, { command, args: [flag, conversation()], cwd: base, env });
}

function write(files: ReplyFiles, text: string): void {
  const fd = openSync(files.path("in"), constants.O_RDWR | constants.O_NONBLOCK);
  writeSync(fd, new TextEncoder().encode(text));
  closeSync(fd);
}

async function nextCockpitAnswers(text: string, processes: number): Promise<Cockpit> {
  const cockpit = new Cockpit(conversation());
  await until("the answer", () => cockpit.answers().length > 0);
  await until("no process", noProcessLeft);
  await until("the reply is over", () => folder().current()?.ended() !== null);
  expect(shown(cockpit)).toEqual({ asked: [text], answers: [`answer to ${text}`], refused: [] });
  expect(savedMessages()).toEqual([text]);
  expect(starts()).toHaveLength(processes);
  return cockpit;
}

describe("when the Cockpit dies", () => {
  test("after the message was accepted, before the reply was begun", async () => {
    chatWithoutCockpit().enqueue(message("one"));
    await nextCockpitAnswers("one", 1);
  });

  test("before the start", async () => {
    const chat = chatWithoutCockpit();
    chat.enqueue(message("one"));
    expect(chat.claimNext()?.n).toBe(1);
    await nextCockpitAnswers("one", 1);
    expect(folder().current()?.n).toBe(2);
  });

  test("after the start, before it could write anything down", async () => {
    const chat = chatWithoutCockpit();
    chat.enqueue(message("one"));
    const files = chat.claimNext();
    if (!files) throw new Error("not claimed");
    start(files);
    await nextCockpitAnswers("one", 1);
    expect(folder().current()?.n).toBe(1);
  });

  test("while a start is under way that comes too late", async () => {
    const chat = chatWithoutCockpit();
    chat.enqueue(message("one"));
    const files = chat.claimNext();
    if (!files) throw new Error("not claimed");
    expect(files.settleNeverStarted()).toBe(true);
    start(files);
    await nextCockpitAnswers("one", 1);
  });

  test("while it wrote the first message", async () => {
    const chat = chatWithoutCockpit();
    const { name, line } = chat.enqueue(message("one"));
    const files = chat.claimNext();
    if (!files) throw new Error("not claimed");
    start(files);
    expect(files.claimWrite(name)).toBe(true);
    write(files, line.slice(0, 20));
    await nextCockpitAnswers("one", 2);
  });

  test("after the first message was written, before that was written down", async () => {
    const chat = chatWithoutCockpit();
    const { name, line } = chat.enqueue(message("one"));
    const files = chat.claimNext();
    if (!files) throw new Error("not claimed");
    start(files);
    files.claimWrite(name);
    write(files, `${line}\n`);
    await nextCockpitAnswers("one", 1);
  });

  test("while it wrote a message into a running reply", async () => {
    const first = new Cockpit();
    first.send("slow 10");
    await until("text", () => first.frames("stream_event").length > 1);
    await first.die();
    const chat = folder();
    const { name, line } = chat.enqueue(message("two"));
    const files = chat.current();
    files?.claimWrite(name);
    if (files) write(files, line.slice(0, 20));

    const second = new Cockpit(conversation());
    second.send("three");
    await replyOver(2);
    await until("no process", noProcessLeft);
    expect(shown(second).answers[0]).toBe("answer to slow 10");
    expect(savedMessages()).toEqual(["slow 10", "two", "three"]);
    expect(shown(second).refused).toEqual([]);
    expect(second.frames("minsky_input_kept").map((frame) => frame["text"])).toContain("three");
  });

  test("during the reply: it runs on, and is shown whole and once", async () => {
    const first = new Cockpit();
    first.send("slow 12");
    await until("text", () => first.frames("stream_event").length > 2);
    await first.die();
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = new Cockpit(conversation());
    expect(second.logStartsAt).toBe(folder().current()?.meta().startedAt ?? "none");
    second.send("and more");
    await until("the answer", () => second.answers().length > 0);
    await replyOver(1);
    expect(shown(second)).toEqual({
      asked: ["slow 12"],
      answers: ["answer to slow 12 + and more"],
      refused: [],
    });
    expect(starts()).toHaveLength(1);
    expect(noProcessLeft()).toBe(true);
  });

  test("between the end of the reply and the end of its process", async () => {
    const first = new Cockpit();
    first.send("slow 4");
    await until("text", () => first.frames("stream_event").length > 1);
    await first.die();
    const output = folder().current()?.path("out.jsonl") ?? "";
    await until("the result", () =>
      (readFileSync(output, "utf8") as string).includes('"type":"result"')
    );
    expect(noProcessLeft()).toBe(false);
    const second = await nextCockpitAnswers("slow 4", 1);
    expect(second.costRows()).toEqual([0]);
  });

  test("after the process ended, before the reply was settled", async () => {
    const first = new Cockpit();
    first.send("slow 4");
    await until("the result", () => first.frames("result").length > 0);
    await first.die();
    for (const { pid } of starts()) if (isPresent(pid)) process.kill(pid, "SIGTERM");
    await until("no process", noProcessLeft);
    const second = await nextCockpitAnswers("slow 4", 1);
    // The first Cockpit wrote the cost row. Seeing the result again writes none.
    expect(first.costRows()).toEqual([0]);
    expect(second.costRows()).toEqual([]);
    second.send("next");
    await replyOver(2);
    expect(second.costRows()).toEqual([1]);
  });

  test("and Claude ended with it, as after a restart of the Mac: it says the reply was cut off", async () => {
    const first = new Cockpit();
    first.send("slow 50");
    await until("text", () => first.frames("stream_event").length > 1);
    await first.die();
    for (const { pid } of starts()) process.kill(pid, "SIGKILL");
    await until("no process", noProcessLeft);
    const second = new Cockpit(conversation());
    await until("the notice", () => second.frames(ENDED).length > 0);
    expect(second.frames(ENDED)[0]?.["how"]).toBe("cut-off");
    expect(shown(second)).toEqual({ asked: ["slow 50"], answers: [], refused: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(starts()).toHaveLength(1);
  });

  test("a pid that went to another program is left alone", async () => {
    const first = new Cockpit();
    first.send("slow 50");
    await until("text", () => first.frames("stream_event").length > 1);
    await first.die();
    for (const { pid } of starts()) process.kill(pid, "SIGKILL");
    const other = Bun.spawn(["sleep", "60"]);
    writeFileSync(folder().current()?.path("pid") ?? "", `${other.pid} Thu Jan 1 00:00:00 2026`);
    const second = new Cockpit(conversation());
    await until("the notice", () => second.frames(ENDED).length > 0);
    expect(isPresent(other.pid)).toBe(true);
    other.kill();
    await other.exited;
  });
});

describe("two Cockpits with the same chat", () => {
  test("never have two processes, and no message is sent twice", async () => {
    const first = new Cockpit();
    const second = new Cockpit(conversation());
    let most = 0;
    const count = () => {
      most = Math.max(most, starts().filter(({ pid }) => isPresent(pid)).length);
    };
    const sampling = setInterval(count, 5);
    for (let i = 0; i < 6; i++) {
      first.send(`a${i}`);
      second.send(`b${i}`);
      await new Promise((resolve) => setTimeout(resolve, i * 90));
    }
    await until(
      "everything is answered",
      () => savedMessages().length >= 12 && folder().current()?.ended() !== null
    );
    clearInterval(sampling);
    expect(most).toBe(1);
    expect(starts().length).toBeGreaterThan(1);
    expect(savedMessages().sort()).toEqual(
      [0, 1, 2, 3, 4, 5].flatMap((i) => [`a${i}`, `b${i}`]).sort()
    );
    expect([...first.costRows(), ...second.costRows()].sort((a, b) => a - b)).toEqual(
      [...new Set([...first.costRows(), ...second.costRows()])].sort((a, b) => a - b)
    );
  }, 20_000);

  test("the slower one shows every reply, also when the other went on to the next", async () => {
    const first = new Cockpit();
    const second = new Cockpit(conversation(), { pollMs: 600, startMs: 100 });
    first.send("slow 15");
    await until("the second one follows", () => second.frames("stream_event").length > 0);
    first.send("and this");
    await replyOver(1);
    first.send("two");
    await until("the last answer", () => second.answers().includes("answer to two"));
    expect(second.answers()).toEqual(first.answers());
    second.send("three");
    await until("the next answer", () => first.answers().includes("answer to three"));
    await until("no process", noProcessLeft);
    expect(shown(second).refused).toEqual([]);
  });

  test("a second start of the same reply ends without running Claude", async () => {
    folder().open(crypto.randomUUID());
    const files = folder().claimNext();
    if (!files) throw new Error("not claimed");
    const args = ["--session-id", conversation()];
    const start = () => startReplyProcess(files, { command, args, cwd: base, env });
    for (let i = 0; i < 5; i++) start();
    await until("a start", () => starts().length > 0);
    // One that comes when the first already runs.
    start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(starts()).toHaveLength(1);
    expect(files.process()?.pid).toBe(starts()[0]?.pid ?? -1);
  });

  test("a message handed to a reply that the other one is settling goes to the next", () => {
    const chat = chatWithoutCockpit();
    chat.enqueue(message("early"));
    const late = chat.enqueue(message("late"));
    const files = chat.claimNext();
    const [early] = chat.waiting();
    expect(files?.claimWrite(early?.name ?? "")).toBe(true);
    files?.markWritten();
    files?.close();
    // Taken in before the reply was closed, so it is this reply's to settle.
    expect(files?.messages().map(({ text }) => text)).toEqual(["early"]);
    expect(files?.claimWrite(late.name)).toBe(false);
    expect(files?.writing()).toBe(false);
    expect(chat.waiting().map(({ text }) => text)).toEqual(["late"]);
  });

  test("a message is answered though the other one is about to end the process", async () => {
    const first = new Cockpit();
    first.send("one");
    await until("the result", () => first.frames("result").length > 0);
    await first.die();
    // The first Cockpit found nothing left to do and stopped here, before its signal.
    folder().current()?.close();
    const second = new Cockpit(conversation());
    second.send("two");
    await until("the answer", () => second.answers().includes("answer to two"));
    await until("no process", noProcessLeft);
    expect(savedMessages()).toEqual(["one", "two"]);
    expect(folder().current()?.n).toBe(2);
  });

  test("a message handed over while the other one ends the process is answered", async () => {
    const first = new Cockpit();
    first.send("one");
    // The other Cockpit, at the first moment after the answer at which it is let in or refused.
    const chat = folder();
    await until("the result", () => first.frames("result").length > 0);
    const { name, line } = chat.enqueue(message("slow 8 two"));
    const files = chat.current();
    // Slow, so that a signal already on its way would cut it off.
    if (files?.claimWrite(name)) {
      write(files, `${line}\n`);
      files.markWritten();
    }
    await until("the second answer", () => first.answers().includes("answer to slow 8 two"));
    await until("no process", noProcessLeft);
    expect(savedMessages()).toEqual(["one", "slow 8 two"]);
    expect(first.frames(ENDED)).toEqual([]);
  });

  test("a message that was left in a closed reply is not lost", async () => {
    const chat = chatWithoutCockpit();
    const { name } = chat.enqueue(message("one"));
    const files = chat.claimNext();
    files?.claimWrite(name);
    files?.settleNeverStarted();
    files?.close();
    // Its Cockpit ended while settling, so another takes over after a moment.
    expect(files?.claimSettling(60_000)).toBe(true);
    await nextCockpitAnswers("one", 1);
  });

  test("only one settles, and a message is given back once", () => {
    const chat = chatWithoutCockpit();
    const { name } = chat.enqueue(message("one"));
    const files = chat.claimNext();
    files?.claimWrite(name);
    files?.close();
    expect([files?.claimSettling(60_000), files?.claimSettling(60_000)]).toEqual([true, false]);
    const [stored] = files?.messages() ?? [];
    if (!files || !stored) throw new Error("not in the reply");
    expect([files.drop(stored), files.drop(stored)]).toEqual([true, false]);
    const waiting = chat.enqueue(message("two"));
    expect([chat.dropWaiting(waiting), chat.dropWaiting(waiting)]).toEqual([true, false]);
  });

  test("both pages hear of a stop and of what was not sent", async () => {
    const first = new Cockpit();
    const second = new Cockpit(conversation());
    first.send("slow 40 late deaf");
    await until("both follow", () => second.frames("stream_event").length > 1);
    first.send("too late");
    await until("handed over", () => (folder().current()?.messages().length ?? 0) === 2);
    second.transport.stopReply(second.driver);
    for (const cockpit of [first, second]) {
      await until("the notice", () => cockpit.frames(ENDED).length > 0);
      expect(cockpit.frames(ENDED)[0]?.["how"]).toBe("stopped");
      expect(shown(cockpit).refused).toEqual(["too late"]);
    }
  });

  test("only one of them begins the next reply", () => {
    folder().open(crypto.randomUUID());
    expect(folder().claimNext()?.n).toBe(1);
    expect(folder().claimNext()).toBeNull();
  });
});
