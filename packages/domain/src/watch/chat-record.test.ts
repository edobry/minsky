import { describe, expect, test } from "bun:test";
import {
  ChatRecordReader,
  incomingText,
  isTypedByPrincipal,
  TurnUsageReader,
  type ChatRecord,
} from "./chat-record";

type Line = Record<string, unknown>;

const AT = "2026-12-22T07:00:00.000Z";
const NOW = Date.parse(AT);
const NOTICE_ORIGIN = { kind: "task-notification" };

let calls = 0;

/** A tool call with its result, as two transcript lines. */
function call(name: string, input: Line, text = "{}", toolUseResult: Line = {}): Line[] {
  const id = `toolu_${++calls}`;
  return [
    {
      type: "assistant",
      uuid: `a-${id}`,
      timestamp: AT,
      message: { content: [{ type: "tool_use", id, name, input }] },
    },
    {
      type: "user",
      timestamp: AT,
      toolUseResult,
      message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] },
    },
  ];
}

const said = (text: string, uuid = "a-text"): Line => ({
  type: "assistant",
  uuid,
  timestamp: AT,
  message: { content: [{ type: "text", text }] },
});

const notice = (taskId: string, body: string): Line => ({
  type: "user",
  timestamp: AT,
  origin: NOTICE_ORIGIN,
  message: { content: `<task-notification>\n<task-id>${taskId}</task-id>\n${body}` },
});

const typed = (text: string): Line => ({
  type: "user",
  timestamp: AT,
  origin: { kind: "human" },
  promptSource: "typed",
  message: { content: text },
});

function record(...lines: Line[]): ChatRecord {
  const reader = new ChatRecordReader();
  for (const line of lines) reader.read(line);
  return reader.result();
}

describe("own tasks", () => {
  test("counts filed and taken tasks, latest first, whatever the server is called", () => {
    const { ownTaskIds } = record(
      ...call("mcp__minsky__tasks_create", { title: "x" }, '{"success":true,"taskId":"mt#1"}'),
      ...call("mcp__446a__session_start", { task: "mt#2" }),
      ...call("mcp__minsky__tasks_status_set", { taskId: "3", status: "PLANNING" }),
      ...call("mcp__minsky__session_generate_prompt", { task: "mt#1" })
    );
    expect(ownTaskIds).toEqual(["mt#1", "mt#3", "mt#2"]);
  });

  test("leaves out failed calls, closed tasks and tasks it only read or edited", () => {
    const { ownTaskIds } = record(
      ...call("mcp__minsky__session_start", { task: "mt#1" }, '{"success": false}'),
      ...call("mcp__minsky__tasks_status_set", { taskId: "mt#2", status: "DONE" }),
      ...call("mcp__minsky__tasks_spec_patch", { taskId: "mt#3" }),
      ...call("mcp__minsky__tasks_get", { taskId: "mt#4" })
    );
    expect(ownTaskIds).toEqual([]);
  });
});

describe("background commands", () => {
  const start = (id: string): Line[] =>
    call("Bash", { command: "bun x", run_in_background: true }, "", { backgroundTaskId: id });

  test("run until a notice with a status, which can also be an attachment", () => {
    const attached: Line = {
      type: "attachment",
      attachment: { type: "queued_command", prompt: incomingText(notice("b2", "<status>x")) },
    };
    const lines = [...start("b1"), ...start("b2"), ...start("b3")];
    const { commands } = record(...lines, notice("b1", "<status>completed</status>"), attached);
    expect(commands.map(({ id }) => id)).toEqual(["b3"]);
  });

  test("a notice on the way does not end a command, stopping it does", () => {
    expect(record(...start("b1"), notice("b1", "<event>line</event>")).commands).toHaveLength(1);
    const stop = call("TaskStop", { task_id: "b1" }, "", {
      task_id: "b1",
      message: "Successfully stopped task: b1",
    });
    expect(record(...start("b1"), ...stop).commands).toEqual([]);
  });

  test("marks what the Monitor tool started", () => {
    const monitor = call("Monitor", { command: "bun x" }, "", { taskId: "m1", persistent: false });
    expect(record(...monitor).commands[0]).toMatchObject({ id: "m1", monitor: true });
  });
});

describe("timers", () => {
  const timer = (nextFireAt: number, recurring: boolean): Line[] =>
    call("CronCreate", {}, "", { id: "t1", nextFireAt, recurring });

  test("a single timer is over once it has fired, a recurring one stays", () => {
    expect(record(...timer(NOW + 5, false)).nextTimerMs(NOW)).toBe(NOW + 5);
    expect(record(...timer(NOW - 5, false)).nextTimerMs(NOW)).toBeNull();
    expect(record(...timer(NOW - 5, true)).nextTimerMs(NOW)).not.toBeNull();
  });

  test("a deleted timer is gone", () => {
    const lines = [...timer(NOW + 5, true), ...call("CronDelete", { id: "t1" })];
    expect(record(...lines).nextTimerMs(NOW)).toBeNull();
  });
});

describe("where a chat stopped", () => {
  const compacted: Line = {
    type: "user",
    isCompactSummary: true,
    timestamp: "2026-12-22T08:00:00.000Z",
    message: { content: "This session is being continued" },
  };

  test("a compaction changes neither the stop nor the question", () => {
    const before = record(said("Which layout?", "a-9"));
    const after = record(said("Which layout?", "a-9"), compacted);
    expect(before).toMatchObject({ stopId: "a-9", stoppedMs: NOW, endedWithQuestion: true });
    expect(after).toMatchObject({ stopId: "a-9", stoppedMs: NOW, endedWithQuestion: true });
  });

  test("reads the question from the closing tool or the last paragraph only", () => {
    const wrapUp = call("mcp__ccd_turn__wrap_up", { ask: "Run it?", recap: "Done." });
    expect(record(...wrapUp, said("All done.")).endedWithQuestion).toBe(true);
    expect(record(said("Why so? Because.\n\nAll done.")).endedWithQuestion).toBe(false);
    expect(record(said("See [it](https://x.test/?q=1).")).endedWithQuestion).toBe(false);
    expect(record(said("Which one?"), typed("The first."), said("Ok.")).endedWithQuestion).toBe(
      false
    );
  });
});

describe("a pause", () => {
  const paused = said("Benchmarks are still paused.");

  test("lasts until the chat resumes or the principal writes", () => {
    expect(record(paused, said("Docker is back.")).pausedMs).toBe(NOW);
    expect(record(paused, said("You lifted the pause, so I start.")).pausedMs).toBeNull();
    expect(record(paused, typed("Go on")).pausedMs).toBeNull();
    expect(record(paused, typed("How are you?"), paused).pausedMs).toBe(NOW);
  });

  test("is not any stopped thing", () => {
    expect(record(said("The usage checker is still stopped.")).pausedMs).toBeNull();
    expect(record(said("I paused it for your decision.")).pausedMs).toBeNull();
  });
});

describe("what the chat said a task waits for", () => {
  const filed = call("mcp__minsky__tasks_create", {}, '{"success":true,"taskId":"mt#1"}');
  const explained = (...lines: Line[]): string[] => [...record(...lines).explained.keys()];

  test("counts for the task named in that sentence, also inside a link", () => {
    expect(explained(...filed, said("I'll fix those after the reset (mt#1)."))).toEqual(["mt#1"]);
    expect(explained(...filed, said("It waits: [x](minsky://task/mt%231)."))).toEqual(["mt#1"]);
    expect(explained(...filed, said("I filed mt#1. The merge waits for you."))).toEqual([]);
    expect(explained(...filed, said("mt#2 waits for you."))).toEqual([]);
  });

  test("is over when the chat takes the task on", () => {
    const start = call("mcp__minsky__session_start", { task: "mt#1" });
    expect(explained(...filed, said("mt#1 waits for you."), ...start)).toEqual([]);
  });
});

describe("a message the principal typed", () => {
  test("is a user line or, while the chat was busy, a queued command", () => {
    expect(isTypedByPrincipal(typed("I'm back"))).toBe(true);
    const queued = { type: "queued_command", origin: { kind: "human" }, prompt: "I'm back" };
    expect(isTypedByPrincipal({ type: "attachment", attachment: queued })).toBe(true);
  });

  test("is no notice, no peer message, no tool result, no summary and no unmarked line", () => {
    const queued = { type: "queued_command", origin: NOTICE_ORIGIN, prompt: "x" };
    const others: Line[] = [
      notice("b1", "<status>completed</status>"),
      { ...typed("x"), origin: { kind: "peer" } },
      { ...typed("x"), isMeta: true },
      { type: "user", message: { content: "x" } },
      { type: "user", isCompactSummary: true, message: { content: "x" } },
      { type: "attachment", attachment: queued },
      said("x"),
    ];
    expect(others.filter(isTypedByPrincipal)).toEqual([]);
  });
});

describe("usage of a turn", () => {
  const stop: Line = { type: "system", subtype: "stop_hook_summary" };
  const answer = (id: string, tokens: number): Line => ({
    type: "assistant",
    message: { id, usage: { input_tokens: 1, cache_read_input_tokens: tokens }, content: [] },
  });

  function usage(...lines: Line[]) {
    const reader = new TurnUsageReader((line) =>
      incomingText(line).startsWith("wake") ? incomingText(line) : null
    );
    for (const line of lines) reader.read(line);
    return Object.fromEntries(reader.result());
  }

  test("adds up each model call once, from the message to the end of the turn", () => {
    const lines = [answer("m0", 5), typed("wake 1"), answer("m1", 99), answer("m1", 99)];
    expect(usage(...lines, answer("m2", 9), stop, answer("m3", 5))).toEqual({
      "wake 1": { calls: 2, tokens: 110 },
    });
  });

  test("a message that came while the chat was busy counts the turn that answers it", () => {
    expect(usage(typed("wake 1"), stop, answer("m1", 9), stop)).toEqual({
      "wake 1": { calls: 1, tokens: 10 },
    });
  });
});
