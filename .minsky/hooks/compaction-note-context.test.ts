/** What the start hook hands a chat after a compaction. Every chat, note and task here is made up. */
import { describe, expect, test } from "bun:test";

import {
  typedMessages,
  withTypedMessages,
  type CompactNote,
} from "../../packages/domain/src/compact-note/compact-note";
import type { CompactionLogLine } from "../../packages/domain/src/compact-note/after-compaction";
import type { ChatMainGoal } from "../../packages/domain/src/watch/chat-main-goal";

import {
  chatFileText,
  closeWhenOver,
  compactionNoteContext,
  type ChatFiles,
  type CompactionDeps,
} from "./compaction-note-context";

const CHAT = "chat-1";
const PATH = "/state/compact-notes/chat-1.md";
const FILE = "/home/someone/.claude/projects/-garden/chat-1.jsonl";
const PAINT = "Paint the shed green.";
const NO_RED = "- No red paint.";
const GOAL = "## Goal and current priority";
const FIRST = new Date(Date.UTC(2026, 11, 1, 12));

const typed = (minute: number, text: string) =>
  JSON.stringify({
    type: "user",
    uuid: `u${minute}`,
    timestamp: new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString(),
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
const TRANSCRIPT = typed(0, PAINT);
const NOTE: CompactNote = {
  kind: "note",
  path: PATH,
  text: withTypedMessages(null, CHAT, typedMessages(CHAT, TRANSCRIPT))
    .text.replace(`${GOAL}\n`, () => `${GOAL}\n\nMain goal: "${PAINT}"\n`)
    .replace("## Limits\n", () => `## Limits\n\n${NO_RED}\n`),
};

const PROJECTS = "/home/someone/.claude/projects";
const files = (disk: Record<string, string>): ChatFiles => ({
  projects: PROJECTS,
  list: (dir) =>
    Object.keys(disk)
      .filter((path) => path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1).split("/")[0] ?? ""),
  read(path) {
    const text = disk[path];
    if (text === undefined) throw new Error(`no ${path}`);
    return text;
  },
});

function fake(changes: Partial<CompactionDeps> = {}) {
  const log: CompactionLogLine[] = [];
  const asked: Array<string | undefined> = [];
  let ticks = 0;
  const deps: CompactionDeps = {
    findNote: () => NOTE,
    readTranscript(_chat, named) {
      asked.push(named);
      return { all: TRANSCRIPT, current: named ? TRANSCRIPT : undefined };
    },
    mainGoal: () => Promise.resolve<ChatMainGoal>({ kind: "none" }),
    readLog: () => log.map((line) => JSON.stringify(line)).join("\n"),
    appendLog: (line) => void log.push(line),
    noteCommand: "bun /garden/scripts/compact-note.ts",
    // Each look at the clock is 40 ms after the one before.
    now: () => new Date(FIRST.getTime() + 40 * ticks++),
    ...changes,
  };
  const compacted = (input: Record<string, unknown> = {}) =>
    compactionNoteContext({ session_id: CHAT, source: "compact", ...input }, deps);
  return { compacted, log, asked };
}
const textOf = async (output: ReturnType<ReturnType<typeof fake>["compacted"]>) =>
  (await output)?.hookSpecificOutput?.additionalContext ?? "";

describe("a start that is no compaction", () => {
  const untouched = (): never => {
    throw new Error("nothing is read at a start that is no compaction");
  };

  test.each(["startup", "resume", "clear", "fork", undefined])(
    "source %p gets nothing, and nothing is read or logged",
    async (source) => {
      const { compacted, log } = fake({
        findNote: untouched,
        readTranscript: untouched,
        mainGoal: untouched,
        readLog: untouched,
      });

      expect(await compacted({ source })).toBeNull();
      expect(log).toEqual([]);
    }
  );

  test.each([undefined, "", "../chat", 7])(
    "a compaction without a usable chat id (%p) gets nothing",
    async (id) => {
      expect(await fake().compacted({ session_id: id })).toBeNull();
    }
  );
});

describe("a worker's compaction", () => {
  // A worker's input holds the chat's `session_id` and `transcript_path`; `agent_id` is
  // what the chat's own input does not have. Seen on Claude Code 2.1.357.
  const untouched = (): never => {
    throw new Error("nothing of the chat is read at a worker's compaction");
  };
  const asWorker = { transcript_path: FILE, agent_id: "a1b2c3d4", agent_type: "general-purpose" };

  test("gets nothing of the chat's note, and nothing is read or logged", async () => {
    const { compacted, log } = fake({
      findNote: untouched,
      readTranscript: untouched,
      mainGoal: untouched,
      readLog: untouched,
    });

    expect(await compacted(asWorker)).toBeNull();
    expect(log).toEqual([]);
  });

  test.each(["", null, 7])(
    "an agent id that cannot be read (%p) does not make it the chat",
    async (agentId) => {
      expect(await fake().compacted({ agent_id: agentId })).toBeNull();
    }
  );

  test("a chat started as a named agent has a type and no id, and gets its text", async () => {
    const text = await textOf(fake().compacted({ agent_type: "reviewer" }));

    expect(text).toContain(`## Limits\n${NO_RED}`);
  });
});

describe("Codex turn after a scheduled check", () => {
  const event = (type: string, turn_id: string, turn_trigger?: string) =>
    JSON.stringify({
      type: "event_msg",
      payload: { type, turn_id, turn_attribution: { turn_trigger }, message: "private payload" },
    });
  const scheduled = "automation_heartbeat_scheduled";
  const started = "task_started";
  const prior = "prior-private";
  const current = "current-private";
  const history = [event(started, prior, scheduled), event("task_complete", prior)];
  const contactTrigger = "app_tool_send_message";
  const contact = event(started, current, contactTrigger);
  const advice = "A message started this turn";

  const copy = `${PROJECTS}/-shed/${CHAT}.jsonl`;
  const active = [...history, contact].join("\n");
  const fromDisk = (disk: Record<string, string>, named?: string) => {
    const { compacted } = fake({
      findNote: () => ({ kind: "none", path: PATH }),
      readTranscript: (chat, path) => chatFileText(chat, path, files(disk)),
    });
    return textOf(compacted({ transcript_path: named }));
  };

  test("uses the named turn even with duplicate history and keeps typed words from copies", async () => {
    const text = await fromDisk({ [FILE]: active, [copy]: [active, TRANSCRIPT].join("\n") }, FILE);
    expect(text).toContain(advice);
    expect(text).toContain(PAINT);
  });

  test.each([undefined, FILE, "/missing.jsonl"])(
    "keeps typed fallback without attributing its turn when the named file is unavailable (%p)",
    async (named) => {
      const text = await fromDisk({ [FILE]: "", [copy]: [active, TRANSCRIPT].join("\n") }, named);
      expect(text).not.toContain(advice);
      expect(text).toContain(PAINT);
    }
  );

  test("never combines a prior check with a contact from a different file", async () => {
    const text = await fromDisk({ [FILE]: history.join("\n"), [copy]: contact }, FILE);
    expect(text).not.toContain(advice);
  });

  const readCurrent =
    (...rows: string[]): CompactionDeps["readTranscript"] =>
    (chat, path) =>
      chatFileText(chat, path, files({ [FILE]: [...history, ...rows].join("\n") }));
  const userEvent = "user_message";
  const response = (turn_id?: string) =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", turn_id },
    });

  test.each([true, false])(
    "identifies the open turn without copying content (note %p)",
    async (withNote) => {
      const { compacted, log } = fake({
        findNote: () => (withNote ? NOTE : { kind: "none", path: PATH }),
        readTranscript: readCurrent(contact),
      });

      const text = await textOf(compacted({ transcript_path: FILE }));

      expect(text).toContain(advice);
      expect(text).toContain("earlier scheduled check");
      expect(text).toContain("unfinished authorized work");
      if (withNote) expect(text).toContain(NO_RED);
      for (const value of [prior, current, "private payload"]) {
        expect(text).not.toContain(value);
        expect(JSON.stringify(log)).not.toContain(value);
      }
    }
  );

  test.each(["composer", "remote_android"])(
    "requires a matching turn context and a message for %s",
    async (trigger) => {
      const start = event(started, current, trigger);
      const context = JSON.stringify({ type: "turn_context", payload: { turn_id: current } });
      const message = response();
      const show = (...rows: string[]) =>
        textOf(
          fake({ readTranscript: readCurrent(start, ...rows) }).compacted({ transcript_path: FILE })
        );

      expect(await show(context, message)).toContain(advice);
      expect(await show(context)).not.toContain(advice);
      expect(await show(message)).not.toContain(advice);
      expect(await show(message, context)).not.toContain(advice);
      const unrelated = response(prior);
      expect(await show(context, unrelated)).not.toContain(advice);
      expect(await show(unrelated, context, message)).not.toContain(advice);
      expect(await show(context, message, event(userEvent, prior))).not.toContain(advice);
      expect(await show(context, event(userEvent, prior))).not.toContain(advice);
    }
  );

  test.each(
    [
      [event(started, current, scheduled), event(userEvent, current, contactTrigger)],
      [contact, event("task_complete", current)],
      [contact, event("turn_aborted", current)],
      [contact, event(started, "another", "queue")],
      [contact, JSON.stringify({ type: "turn_context", payload: { turn_id: prior } })],
      [contact, event(userEvent, prior)],
      [contact, response(prior)],
      [contact, "{broken"],
      [contact, contact],
      [event(started, prior, contactTrigger)],
    ].map((rows) => ({ rows }))
  )("avoids a false attribution for %p", async ({ rows }) => {
    const { compacted } = fake({ readTranscript: readCurrent(...rows) });
    const text = await textOf(compacted({ transcript_path: FILE }));
    expect(text).not.toContain(advice);
    expect(text).toContain(NO_RED);
  });
});

describe("after a compaction", () => {
  test("a chat with a note is handed its limits and the note's path, as start context", async () => {
    const output = await fake().compacted();

    expect(output?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(output?.hookSpecificOutput?.additionalContext).toContain(`Note: ${PATH}`);
    expect(output?.hookSpecificOutput?.additionalContext).toContain(`## Limits\n${NO_RED}`);
  });

  test("a chat without a note is handed what the person typed", async () => {
    const { compacted, log } = fake({ findNote: () => ({ kind: "none", path: PATH }) });

    expect(await textOf(compacted())).toContain(`| typed | ${PAINT}`);
    expect(log[0]?.kind).toBe("no-note");
  });

  test("the chat's file is read where the hook's input says it is", async () => {
    const { compacted, asked } = fake();

    await compacted({ transcript_path: FILE });

    expect(asked).toEqual([FILE]);
  });

  test("a chat's file that cannot be read is said so, and the note is shown all the same", async () => {
    const { compacted, log } = fake({
      readTranscript: () => {
        throw new Error("no such file");
      },
    });

    const text = await textOf(compacted());

    expect(text).toContain("could not be read: no such file");
    expect(text).toContain(NO_RED);
    expect(log[0]?.reason).toContain("no such file");
  });

  test("the main goal set for the chat is named", async () => {
    const goal: ChatMainGoal = {
      kind: "task",
      id: "mt#1",
      title: "Shed",
      status: "READY",
      lines: [],
      more: 0,
    };
    const { compacted, log } = fake({ mainGoal: () => Promise.resolve(goal) });

    expect(await textOf(compacted())).toContain('mt#1 "Shed" (READY)');
    expect(log[0]?.mainGoal).toBe("task");
  });

  test("a main goal that was not looked up leaves its reason in the log", async () => {
    const { compacted, log } = fake({
      mainGoal: () => Promise.resolve({ kind: "not-looked-up", reason: "no answer in time" }),
    });

    await compacted();

    expect(log[0]).toMatchObject({ mainGoal: "not-looked-up", reason: "no answer in time" });
  });
});

describe("the log of compactions", () => {
  test("gets one line: which chat, what kind, how large, how long, and none of the words", async () => {
    const { compacted, log } = fake();

    const text = await textOf(compacted());

    expect(log).toEqual([
      {
        at: FIRST.toISOString(),
        chat: CHAT,
        kind: "note",
        bytes: Buffer.byteLength(text, "utf8"),
        leftOut: [],
        ms: 40,
        mainGoal: "none",
        goal: expect.stringMatching(/^[0-9a-f]{16}$/),
        limits: expect.stringMatching(/^[0-9a-f]{16}$/),
      },
    ]);
    expect(JSON.stringify(log)).not.toContain("shed");
    expect(JSON.stringify(log)).not.toContain("red");
  });

  test("a second compaction says since when goal and limits stand unchanged", async () => {
    const { compacted } = fake();
    const first = await textOf(compacted());

    const second = await textOf(compacted());

    expect(first).toContain('"Limits" is not seen in this form at an earlier compaction');
    expect(second).toMatch(/"Limits" is unchanged since at least 2026-12-0\d \d\d:\d\d\./);
  });

  test("a log that cannot be read costs only the line about since when, which says so", async () => {
    const { compacted, log } = fake({
      readLog: () => {
        throw new Error("locked");
      },
    });

    const shown = await textOf(compacted());

    expect(shown).toContain(NO_RED);
    expect(shown).toContain("The log of earlier compactions could not be read");
    expect(shown).not.toContain("not seen in this form");
    expect(log[0]?.reason).toContain("the log: locked");
  });
});

describe("what a lookup opened", () => {
  test("is closed when the lookup is over, once", () => {
    const closed: string[] = [];
    const closing = closeWhenOver();

    closing.opened(() => void closed.push("database"));
    expect(closed).toEqual([]);
    closing.finish();
    closing.finish();

    expect(closed).toEqual(["database"]);
  });

  test("is closed at once when it opens only after the lookup is over", () => {
    const closed: string[] = [];
    const closing = closeWhenOver();

    closing.finish();
    closing.opened(() => void closed.push("late database"));

    expect(closed).toEqual(["late database"]);
  });
});

describe("a failure", () => {
  const broken = (): never => {
    throw new Error("disk gone");
  };

  test("hands the chat nothing, and leaves a line with the reason", async () => {
    const { compacted, log } = fake({ findNote: broken });

    expect(await compacted()).toBeNull();
    expect(log).toEqual([
      {
        at: FIRST.toISOString(),
        chat: CHAT,
        kind: "failed",
        bytes: 0,
        leftOut: [],
        ms: 40,
        reason: "disk gone",
      },
    ]);
  });

  test("of the log itself does not take the text from the chat", async () => {
    expect(await textOf(fake({ appendLog: broken }).compacted())).toContain(NO_RED);
  });

  test("of everything at once never throws", async () => {
    expect(await fake({ findNote: broken, appendLog: broken }).compacted()).toBeNull();
  });
});

describe("the text of a chat's file", () => {
  // Updating test expectations: a file counts as a chat's only when one of its lines can be
  // read, so the made-up files hold such a line, where they held the letter "a" before.
  const A = JSON.stringify({ type: "assistant", uuid: "a" });
  const B = JSON.stringify({ type: "assistant", uuid: "b" });

  test("is the file the hook's input names", () => {
    expect(chatFileText(CHAT, FILE, files({ [FILE]: A })).all).toBe(A);
  });

  test("with every other copy of the chat below the projects folder, each once", () => {
    const copy = `${PROJECTS}/-shed/${CHAT}.jsonl`;
    const other = `${PROJECTS}/-shed/chat-2.jsonl`;

    expect(chatFileText(CHAT, FILE, files({ [FILE]: A, [copy]: B, [other]: A })).all).toBe(
      `${A}\n${B}`
    );
  });

  test("is found without a name from the hook", () => {
    expect(chatFileText(CHAT, undefined, files({ [FILE]: A })).all).toBe(A);
  });

  test("a named file outside the projects folder is read as well", () => {
    expect(chatFileText(CHAT, "/elsewhere/c.jsonl", files({ "/elsewhere/c.jsonl": A })).all).toBe(
      A
    );
  });

  test("no readable file is an error that says where it looked", () => {
    expect(() => chatFileText(CHAT, undefined, files({}))).toThrow(
      `no file of chat ${CHAT} below ${PROJECTS}`
    );
  });

  test.each([
    ["an empty file", ""],
    ["a file cut off in its first line", '{"type":"user","mess'],
    ["a file that is no chat's", "not a chat\nat all\n"],
  ])("%s is an error, never a chat in which nothing was typed", (_name, content) => {
    expect(() => chatFileText(CHAT, FILE, files({ [FILE]: content }))).toThrow(
      `${FILE} holds no line of a chat`
    );
  });

  test("a broken copy is passed over while another one is good", () => {
    const copy = `${PROJECTS}/-shed/${CHAT}.jsonl`;

    expect(chatFileText(CHAT, FILE, files({ [FILE]: "", [copy]: B })).all).toBe(B);
  });

  test("a chat whose file is empty is told that it could not be read, and the log says why", async () => {
    const { compacted, log } = fake({
      findNote: () => ({ kind: "none", path: PATH }),
      readTranscript: (chat, named) => chatFileText(chat, named, files({ [FILE]: "" })),
    });

    const shown = await textOf(compacted({ transcript_path: FILE }));

    expect(shown).toContain("What the person typed here could not be read");
    expect(shown).not.toContain("typed nothing");
    expect(log[0]?.reason).toContain("holds no line of a chat");
  });
});
