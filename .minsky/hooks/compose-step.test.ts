import { describe, expect, test } from "bun:test";
import {
  MIN_CALLS,
  classifyClosing,
  composeResultsSince,
  extractComposedMessage,
  formatNote,
  isComposeCall,
  isComposeCommand,
  isComposeDue,
  parseTurnState,
  run,
  type ComposeStepDeps,
  type ComposeStepInput,
  type DueInput,
} from "./compose-step";
import { emptyCounts, tallyTranscript } from "../../scripts/replay-compose-step";

// All examples are made up. No text of a real chat belongs in this file.

const CHAT = "chat-1";
const UNREADABLE = "transcript-unreadable";
// Names of two result shapes, used by several tables.
const KEY_VALUE = "key and value lines";
const ALONE = "the message alone";
const HELP_COMMAND = "minsky principal compose --help";
const REQUEST = "Please fix the export.";
const COMPOSE_TOOL = "mcp__minsky__principal_compose";
const NOW = Date.UTC(2026, 0, 5, 12);
/** A time stamp `seconds` after the start of the turn. */
const after = (seconds: number): string => new Date(NOW + seconds * 1000).toISOString();
const COMPOSED_TEXT = "The export works again.\n\nNothing is needed from you.";

interface Fake extends ComposeStepDeps {
  turns: Map<string, string>;
  noted: Set<string>;
  logs: Array<Record<string, unknown>>;
  transcript: string | Error;
  /** The byte each read of the chat started at. */
  reads: number[];
}

function fake(env: NodeJS.ProcessEnv = {}): Fake {
  const turns = new Map<string, string>();
  const noted = new Set<string>();
  const logs: Array<Record<string, unknown>> = [];
  const self: Fake = {
    turns,
    noted,
    logs,
    transcript: "",
    reads: [],
    env,
    now: () => NOW,
    io: {
      readTurn: (id) => turns.get(id) ?? null,
      startTurn(id, head) {
        turns.set(id, `${head}\n`);
        noted.delete(id);
      },
      appendMark: (id, mark) => void turns.set(id, `${turns.get(id) ?? ""}${mark}\n`),
      claimNote(id) {
        if (noted.has(id)) return false;
        noted.add(id);
        return true;
      },
      readTranscript(_path, fromByte = 0) {
        if (self.transcript instanceof Error) throw self.transcript;
        self.reads.push(fromByte);
        return Buffer.from(self.transcript).subarray(fromByte).toString("utf8");
      },
      appendLog: (record) => void logs.push(record),
    },
  };
  return self;
}

const prompt = (text: string, extra: ComposeStepInput = {}): ComposeStepInput => ({
  hook_event_name: "UserPromptSubmit",
  session_id: CHAT,
  prompt: text,
  ...extra,
});

const call = (tool = "Read", extra: ComposeStepInput = {}): ComposeStepInput => ({
  hook_event_name: "PreToolUse",
  session_id: CHAT,
  tool_name: tool,
  tool_input: {},
  ...extra,
});

const stop = (closing: string, extra: ComposeStepInput = {}): ComposeStepInput => ({
  hook_event_name: "Stop",
  session_id: CHAT,
  transcript_path: "/made-up/chat-1.jsonl",
  last_assistant_message: closing,
  ...extra,
});

/** Make `n` tool calls and return the notes that came back. */
function calls(deps: Fake, n: number, extra: ComposeStepInput = {}): string[] {
  const notes: string[] = [];
  for (let i = 0; i < n; i++) {
    const note = run(call("Read", extra), deps);
    if (note !== null) notes.push(note);
  }
  return notes;
}

const composeCall = (id: string, seconds: number) => ({
  type: "assistant",
  timestamp: after(seconds),
  message: { content: [{ type: "tool_use", id, name: COMPOSE_TOOL, input: {} }] },
});
const composeAnswer = (id: string, seconds: number, result: string) => ({
  type: "user",
  timestamp: after(seconds),
  message: {
    content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: result }] }],
  },
});
/** A message that arrives while the agent works: stored as a queued command. */
const queued = (seconds: number, kind: string, text: string) => ({
  type: "attachment",
  timestamp: after(seconds),
  attachment: { type: "queued_command", origin: { kind }, prompt: text },
});
const typedAt = (seconds: number, text: string) => ({
  type: "user",
  timestamp: after(seconds),
  origin: { kind: "human" },
  message: { content: text },
});
const stored = (...lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join("\n");

/** A stored chat: one typed message, then a compose call with `result`, if given. */
function transcriptWith(result?: string): string {
  const lines: unknown[] = [typedAt(0, REQUEST)];
  if (result !== undefined) lines.push(composeCall("t1", 60), composeAnswer("t1", 70, result));
  return stored(...lines);
}

const composedResult = JSON.stringify({ success: true, composed: true, message: COMPOSED_TEXT });
// The server writes a result as indented JSON into one text block. These are the two shapes of
// `principal.compose`, with made-up values.
const wireComposed = JSON.stringify(
  {
    success: true,
    composed: true,
    message: COMPOSED_TEXT,
    seconds: 8.9,
    inputTokens: 2700,
    outputTokens: 763,
    model: "claude-opus-5-6",
  },
  null,
  2
);
const NOT_COMPOSED = "Not composed (timeout: no answer in time). Post your own message.";
const wireNotComposed = JSON.stringify(
  {
    success: false,
    composed: false,
    reason: "timeout",
    detail: "no answer in time",
    seconds: 45,
    inputTokens: null,
    outputTokens: null,
    model: null,
    error: NOT_COMPOSED,
  },
  null,
  2
);

describe("isComposeDue", () => {
  const due: DueInput = {
    worker: false,
    headless: false,
    starter: "eugene",
    startedAt: NOW,
    calls: MIN_CALLS,
    composeCalls: 0,
    closed: false,
    withheldTo: null,
    noted: false,
  };

  test("a turn of Eugene's with 15 calls is due", () => {
    expect(MIN_CALLS).toBe(15);
    expect(isComposeDue(due)).toBe(true);
    expect(isComposeDue({ ...due, calls: 104 })).toBe(true);
  });

  test.each([
    ["4 calls", { calls: 4 }],
    ["14 calls", { calls: 14 }],
    ["a worker", { worker: true }],
    ["a headless run", { headless: true }],
    ["a turn started by another chat", { starter: "machine" }],
    ["a turn that cannot be placed", { starter: "unknown" }],
    ["a second closing message", { closed: true }],
    ["a turn that composed already", { composeCalls: 1 }],
  ] as Array<[string, Partial<DueInput>]>)("%s is not due", (_name, change) => {
    expect(isComposeDue({ ...due, ...change })).toBe(false);
  });
});

describe("the state file", () => {
  test("counts the marks after the first line", () => {
    expect(parseTurnState('{"starter":"eugene","at":5}\nc\nc\nk\n')).toEqual({
      starter: "eugene",
      startedAt: 5,
      calls: 3,
      composeCalls: 1,
      closed: false,
      withheldTo: null,
      noted: false,
    });
    expect(parseTurnState('{"starter":"eugene"}\nc\nw120\nc\nw300\nn\n')).toMatchObject({
      calls: 2,
      withheldTo: 300,
      noted: true,
    });
    expect(parseTurnState('{"starter":"machine"}\nc\ns\n')).toMatchObject({
      startedAt: null,
      closed: true,
    });
  });

  test("an empty, broken or foreign file is no state", () => {
    expect(parseTurnState(null)).toBeNull();
    expect(parseTurnState("not json\nc\n")).toBeNull();
    expect(parseTurnState('{"starter":"somebody"}\n')).toBeNull();
  });
});

describe("isComposeCall", () => {
  test("the tool under any server name, and the command in a shell", () => {
    expect(isComposeCall(COMPOSE_TOOL)).toBe(true);
    expect(isComposeCall("mcp__0a1b-2c3d__principal_compose")).toBe(true);
    expect(isComposeCall("Bash", { command: 'minsky principal compose --json -- "x"' })).toBe(true);
  });

  test.each([
    'minsky principal compose --json --true-now="Done; all | fine" -- "Is it done?"',
    "cd /tmp && MINSKY_LOG=off /usr/local/bin/minsky principal compose --json -- asked",
    'echo start\nminsky principal compose --json -- "--help"',
  ])("a run of the command is one: %s", (command) => {
    expect(isComposeCommand(command)).toBe(true);
  });

  test.each([
    HELP_COMMAND,
    "minsky principal compose -h",
    "minsky principal compose --json --help",
    'grep -rn "minsky principal compose" docs',
    'git commit -m "fix: minsky principal compose --json timeout"',
    "echo 'run minsky principal compose --json'",
    "minsky principal notify --json -- compose",
    "which minsky; echo principal compose",
  ])("the words without a run are not: %s", (command) => {
    expect(isComposeCommand(command)).toBe(false);
    expect(isComposeCall("Bash", { command })).toBe(false);
  });

  test("other tools and commands are not", () => {
    expect(isComposeCall("mcp__minsky__principal_notify")).toBe(false);
    expect(isComposeCall("Bash", { command: "docker compose up" })).toBe(false);
    expect(isComposeCall("Read", {})).toBe(false);
  });
});

describe("the note", () => {
  test("comes once, at the 15th call of a turn Eugene started", () => {
    const deps = fake();
    run(prompt(REQUEST), deps);
    expect(calls(deps, 14)).toEqual([]);
    expect(calls(deps, 1)).toEqual([formatNote(15)]);
    expect(calls(deps, 30)).toEqual([]);
    expect(deps.logs).toEqual([
      { timestamp: after(0), event: "note", conversationId: CHAT, calls: 15 },
    ]);
  });

  test("says what to do, the way without the tool, and when not to", () => {
    const note = formatNote(15);
    expect(note.startsWith("[compose-step] ")).toBe(true);
    expect(note).toContain("`principal_compose`");
    expect(note).toContain("unchanged, as your only closing message");
    // The option form in full, so that no `--help` call is needed.
    expect(note).toContain(
      "minsky principal compose --json --true-now=… --decisions=… --needed=… --problems=… " +
        '--words=… --last-messages=… -- "<asked>"'
    );
    expect(note).toContain("a direct question that needs a direct answer");
    // Was "the work is not finished": a supervisor's work is almost always running.
    expect(note).not.toContain("not finished");
    expect(note).toContain("you go on working in this same turn");
    expect(note).toContain("workers or background jobs still run");
    // Was 700: the option names and the sentence about running workers were added.
    expect(note.length).toBeLessThan(800);
  });

  test("comes again in the next turn", () => {
    const deps = fake();
    run(prompt(REQUEST), deps);
    expect(calls(deps, 15)).toHaveLength(1);
    run(prompt("And now the import."), deps);
    expect(calls(deps, 15)).toHaveLength(1);
  });

  test.each([
    ["a turn started by another chat", prompt("<agent-message from='x'>done</agent-message>"), {}],
    ["a worker's prompt", prompt("Do the task.", { agent_id: "a1" }), {}],
    ["a headless run", prompt("Do the task."), { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ["the off switch", prompt("Do the task."), { MINSKY_HOOK_OVERRIDE: "other, Compose-Step" }],
    ["all hooks off", prompt("Do the task."), { MINSKY_HOOK_OVERRIDE: "all" }],
    ["a chat id that is no file name", prompt("Do the task.", { session_id: "../x" }), {}],
  ] as Array<[string, ComposeStepInput, NodeJS.ProcessEnv]>)(
    "does not come for %s",
    (_name, first, env) => {
      const deps = fake(env);
      run(first, deps);
      expect(calls(deps, 20, { session_id: first.session_id })).toEqual([]);
      expect(deps.logs).toEqual([]);
    }
  );

  test("does not count a worker's calls", () => {
    const deps = fake();
    run(prompt(REQUEST), deps);
    expect(calls(deps, 40, { agent_id: "a1" })).toEqual([]);
    expect(parseTurnState(deps.turns.get(CHAT) ?? null)?.calls).toBe(0);
  });

  test("does not come when the turn's start was not seen", () => {
    const deps = fake();
    expect(calls(deps, 20)).toEqual([]);
    expect(deps.turns.size).toBe(0);
  });

  test("does not come once the tool was called", () => {
    const deps = fake();
    run(prompt(REQUEST), deps);
    calls(deps, 5);
    run(call(COMPOSE_TOOL), deps);
    expect(calls(deps, 20)).toEqual([]);
  });

  test("still comes after a look at the help text or a search for the words", () => {
    const deps = fake();
    run(prompt(REQUEST), deps);
    run(call("Bash", { tool_input: { command: HELP_COMMAND } }), deps);
    run(call("Bash", { tool_input: { command: 'grep -rn "principal compose" docs' } }), deps);
    expect(calls(deps, 13)).toEqual([formatNote(15)]);
  });
});

describe("the check at the end of the turn", () => {
  function dueTurn(result?: string): Fake {
    const deps = fake();
    run(prompt(REQUEST), deps);
    calls(deps, 15);
    if (result !== undefined) run(call(COMPOSE_TOOL), deps);
    deps.transcript = transcriptWith(result);
    deps.logs.length = 0;
    return deps;
  }

  const outcome = (deps: Fake): unknown => deps.logs.map((l) => [l["event"], l["outcome"]]);

  test("unchanged: the closing message is the composed one", () => {
    const deps = dueTurn(composedResult);
    expect(run(stop(`${COMPOSED_TEXT}\n`), deps)).toBeNull();
    expect(outcome(deps)).toEqual([["closing", "composed"]]);
  });

  test("changed: the agent posted something else", () => {
    const deps = dueTurn(composedResult);
    run(stop("The export works again. Also I renamed two files."), deps);
    expect(outcome(deps)).toEqual([["closing", "changed"]]);
  });

  test("missed: due, and the tool was not called", () => {
    const deps = dueTurn();
    run(stop("All done."), deps);
    expect(outcome(deps)).toEqual([["closing", "missed"]]);
    expect(deps.logs[0]).toMatchObject({ calls: 15, composeCalls: 0, reached: true });
  });

  test("failed: the tool answered that it was not composed", () => {
    const deps = dueTurn(NOT_COMPOSED);
    run(stop("All done."), deps);
    expect(outcome(deps)).toEqual([["closing", "failed"]]);
  });

  test("the log holds no message text", () => {
    const deps = dueTurn(composedResult);
    run(stop(COMPOSED_TEXT), deps);
    expect(JSON.stringify(deps.logs)).not.toContain("export");
  });

  test("a composed turn is not a miss when a message arrived after the compose call", () => {
    for (const late of [
      queued(80, "task-notification", "<task-notification>made-up</task-notification>"),
      queued(80, "human", "One more thing."),
      typedAt(80, "One more thing."),
    ]) {
      const deps = dueTurn(composedResult);
      deps.transcript = stored(
        typedAt(0, REQUEST),
        composeCall("t1", 60),
        composeAnswer("t1", 70, composedResult),
        late
      );
      run(stop(COMPOSED_TEXT), deps);
      expect(deps.logs).toMatchObject([{ outcome: "composed", composeCalls: 1, resultsRead: 1 }]);
    }
  });

  test("a message that arrived before the compose call changes nothing either", () => {
    const deps = dueTurn(composedResult);
    deps.transcript = stored(
      typedAt(0, REQUEST),
      queued(30, "human", "One more thing."),
      composeCall("t1", 60),
      composeAnswer("t1", 70, composedResult)
    );
    run(stop(COMPOSED_TEXT), deps);
    expect(outcome(deps)).toEqual([["closing", "composed"]]);
  });

  test("a compose call of an earlier turn does not count for this one", () => {
    const deps = dueTurn();
    deps.transcript = stored(
      typedAt(-600, "An earlier request."),
      composeCall("t0", -500),
      composeAnswer("t0", -490, composedResult),
      typedAt(0, REQUEST)
    );
    run(stop(COMPOSED_TEXT), deps);
    expect(outcome(deps)).toEqual([["closing", "missed"]]);
  });

  test("a turn that called the tool is never a miss, also when the chat does not show it", () => {
    const deps = dueTurn(composedResult);
    deps.transcript = stored(typedAt(0, REQUEST));
    run(stop("All done."), deps);
    expect(deps.logs).toMatchObject([{ outcome: "failed", composeCalls: 1, resultsRead: 0 }]);
  });

  test("a look at the help text is a miss, not a failed call", () => {
    const deps = dueTurn();
    const help = { command: HELP_COMMAND };
    deps.transcript = stored(typedAt(0, REQUEST), {
      type: "assistant",
      timestamp: after(60),
      message: { content: [{ type: "tool_use", id: "h1", name: "Bash", input: help }] },
    });
    run(stop("All done."), deps);
    expect(outcome(deps)).toEqual([["closing", "missed"]]);
  });

  test("reads both answers of the tool as the server writes them", () => {
    expect(extractComposedMessage(wireComposed)).toBe(COMPOSED_TEXT);
    expect(extractComposedMessage(wireNotComposed)).toBeNull();
    const composed = dueTurn(wireComposed);
    run(stop(COMPOSED_TEXT), composed);
    expect(outcome(composed)).toEqual([["closing", "composed"]]);
    const failed = dueTurn(wireNotComposed);
    run(stop("All done."), failed);
    expect(outcome(failed)).toEqual([["closing", "failed"]]);
  });

  test("never writes a note, whatever it finds", () => {
    const deps = dueTurn(composedResult);
    expect(run(stop("Something else."), deps)).toBeNull();
    expect(run(stop("Again.", { stop_hook_active: true }), deps)).toBeNull();
  });

  test("a stop after another hook sent the agent back is a new closing message", () => {
    // This hook never sends the agent back, so `stop_hook_active` is never its own doing.
    const deps = dueTurn();
    run(stop("All done."), deps);
    run(call(COMPOSE_TOOL), deps);
    deps.transcript = transcriptWith(composedResult);
    run(stop(COMPOSED_TEXT, { stop_hook_active: true }), deps);
    expect(deps.logs.map((l) => [l["outcome"], l["afterSendBack"]])).toEqual([
      ["missed", undefined],
      ["composed", true],
    ]);
  });

  test("logs a turn once: a second closing message is not checked again", () => {
    const deps = dueTurn();
    run(stop("All done."), deps);
    run(stop("One more thing."), deps);
    expect(deps.logs).toHaveLength(1);
    expect(calls(deps, 20)).toEqual([]);
  });

  test("logs nothing for a short turn", () => {
    const deps = fake();
    run(prompt("What time is it?"), deps);
    calls(deps, 4);
    run(stop("Noon."), deps);
    expect(deps.logs).toEqual([]);
  });

  test("an unreadable chat is logged as that, not as a miss", () => {
    const deps = dueTurn();
    deps.transcript = new Error("no such file");
    expect(run(stop("All done."), deps)).toBeNull();
    expect(deps.logs).toMatchObject([{ event: "transcript-unreadable", error: "no such file" }]);
  });

  test("reads the composed message out of a wrapped or prefixed answer", () => {
    expect(extractComposedMessage(composedResult)).toBe(COMPOSED_TEXT);
    expect(extractComposedMessage(`ok\n{"result":${composedResult}}\n`)).toBe(COMPOSED_TEXT);
    expect(extractComposedMessage('{"composed":false,"error":"x"}')).toBeNull();
    expect(extractComposedMessage("Not composed")).toBeNull();
    expect(classifyClosing("x", ["Not composed", composedResult])).toBe("changed");
  });

  test("looks at the stored chat from the start of the turn on", () => {
    const chat = transcriptWith(composedResult);
    expect(composeResultsSince(chat, NOW)).toEqual([composedResult]);
    expect(composeResultsSince(chat, NOW + 65_000)).toEqual([]);
    expect(composeResultsSince(chat, NOW + 3_600_000)).toEqual([]);
    expect(composeResultsSince(chat, Number.POSITIVE_INFINITY)).toEqual([]);
  });
});

describe("a compose run in the shell", () => {
  const message =
    "The export works again, and the two old files are renamed.\n\n" +
    "Nothing is needed from you now. One check is still open and runs tonight.";
  const edited = `${message.split("\n\n")[0]}\n\nI added a line of my own.`;
  // Three ways an agent printed the answer of `--json`, none of them plain JSON.
  const keyValue = `composed: true\ninputTokens: 10\nmessage: ${message}\nmodel: m\nsuccess: true`;
  const filtered = `exit 0\ncomposed,message,success\ntrue\n${message}`;
  const cut = JSON.stringify({ composed: true, message }, null, 2)
    .split("\n")
    .slice(0, 3)
    .join("\n");

  test.each([
    [KEY_VALUE, keyValue],
    ["filtered output", filtered],
    ["JSON with its end cut off", cut],
    [ALONE, message],
  ])("posted as returned, printed as %s, is composed", (_name, result) => {
    expect(classifyClosing(message, [result])).toBe("composed");
  });

  test.each([
    [KEY_VALUE, keyValue],
    [ALONE, message],
  ])("posted edited, printed as %s, is changed", (_name, result) => {
    expect(classifyClosing(edited, [result])).toBe("changed");
  });

  const short = "Done. Nothing is needed.";
  test.each([
    [KEY_VALUE, `composed: true\nmessage: ${short}\nmodel: m\nsuccess: true`],
    [ALONE, `${short}\n`],
    ["JSON with its end cut off", `{\n  "composed": true,\n  "message": "${short}",\n  "seco`],
  ])("a short message posted as returned, printed as %s, is composed", (_name, result) => {
    expect(classifyClosing(short, [result])).toBe("composed");
  });

  test("a short line that only occurs inside the printed text is not the message", () => {
    expect(classifyClosing("Done.", ["composed: true\nmessage: Done. And more."])).toBe("changed");
  });

  test.each([
    ["a refusal as JSON", wireNotComposed],
    ["a refusal as key and value lines", `composed: false\nerror: ${NOT_COMPOSED}`],
    ["a shell error", "Exit code 1\nerror: unknown option '--true'"],
    ["only an exit status", "exit 0"],
    ["nothing", ""],
  ])("%s is failed", (_name, result) => {
    expect(classifyClosing(message, [result])).toBe("failed");
  });
});

describe("a turn no person started", () => {
  /** A stored prompt line, as the harness writes it: who started the turn is `turnOrigin`. */
  const startedBy = (turnOrigin: string, seconds: number, text: string) => ({
    type: "user",
    timestamp: after(seconds),
    turnOrigin,
    isMeta: true,
    message: { content: text },
  });
  // No envelope and no leading tag, so the text alone reads like a typed message.
  const TIMER = "Daily check, set by this chat. Read the list and report.";
  const atCall = (deps: Fake): string[] => calls(deps, 15, { transcript_path: "/made-up/c.jsonl" });

  test.each(["scheduled", "peer", "task_notification"])(
    "gets no note and no missed line when the chat stores it as %s",
    (turnOrigin) => {
      const deps = fake();
      deps.transcript = stored(startedBy(turnOrigin, 0, TIMER));
      run(prompt(TIMER), deps);
      expect(atCall(deps)).toEqual([]);
      run(stop("All checked."), deps);
      expect(deps.logs).toEqual([
        { timestamp: after(0), event: "no-note", conversationId: CHAT, calls: 15, turnOrigin },
      ]);
    }
  );

  test("a compaction summary does not decide who started the turn", () => {
    const deps = fake();
    const summary = { ...startedBy("human", 30, "A summary."), isCompactSummary: true };
    deps.transcript = stored(startedBy("scheduled", 0, TIMER), summary);
    run(prompt(TIMER), deps);
    expect(atCall(deps)).toEqual([]);
  });

  test("a typed turn with a compaction in it keeps its note", () => {
    const deps = fake();
    const summary = { ...startedBy("peer", 30, "A summary."), isCompactSummary: true };
    deps.transcript = stored({ ...startedBy("human", 0, REQUEST), isMeta: false }, summary);
    run(prompt(REQUEST), deps);
    expect(atCall(deps)).toEqual([formatNote(15)]);
  });

  test("a message Eugene sent into such a turn brings the note back", () => {
    const deps = fake();
    deps.transcript = stored(startedBy("scheduled", 0, TIMER), queued(30, "human", REQUEST));
    run(prompt(REQUEST), deps);
    expect(atCall(deps)).toEqual([formatNote(15)]);
  });

  const events = (deps: Fake): unknown[] => deps.logs.map((l) => [l["event"], l["outcome"]]);
  const withPath = { transcript_path: "/made-up/c.jsonl" };

  /** A timer turn that reached its 15th call, so the note was withheld. */
  function withheldTurn(): Fake {
    const deps = fake();
    deps.transcript = `${stored(startedBy("scheduled", 0, TIMER))}\n`;
    run(prompt(TIMER), deps);
    expect(atCall(deps)).toEqual([]);
    return deps;
  }

  test("a message Eugene sends after the 15th call still brings the note, once", () => {
    const deps = withheldTurn();
    expect(calls(deps, 3, withPath)).toEqual([]);
    deps.transcript += `${stored(queued(30, "human", REQUEST))}\n`;
    expect(calls(deps, 3, withPath)).toEqual([formatNote(19)]);
    run(stop("All checked."), deps);
    expect(events(deps)).toEqual([
      ["no-note", undefined],
      ["note", undefined],
      ["closing", "missed"],
    ]);
  });

  test("a withheld turn reads only what was added since the last look", () => {
    const deps = withheldTurn();
    const length = Buffer.byteLength(String(deps.transcript));
    calls(deps, 2, withPath);
    expect(deps.reads).toEqual([0, length, length]);
  });

  test("a typed turn reads the chat once, for its note, and not on later calls", () => {
    const deps = fake();
    deps.transcript = stored({ ...startedBy("human", 0, REQUEST), isMeta: false });
    run(prompt(REQUEST), deps);
    expect(calls(deps, 30, withPath)).toEqual([formatNote(15)]);
    expect(deps.reads).toEqual([0]);
  });

  test("a withheld turn reads nothing more once it has had its note", () => {
    const deps = withheldTurn();
    deps.transcript += `${stored(queued(30, "human", REQUEST))}\n`;
    expect(calls(deps, 1, withPath)).toEqual([formatNote(16)]);
    const reads = [...deps.reads];
    deps.transcript += `${stored(startedBy("peer", 60, TIMER))}\n`;
    expect(calls(deps, 10, withPath)).toEqual([]);
    expect(deps.reads).toEqual(reads);
    expect(events(deps).map((e) => (e as unknown[])[0])).toEqual(["no-note", "note"]);
  });

  test("an unreadable chat is logged once when the note is given anyway", () => {
    const deps = fake();
    deps.transcript = new Error("no such file");
    run(prompt(REQUEST), deps);
    calls(deps, 30, withPath);
    expect(deps.logs.map((l) => l["event"])).toEqual([UNREADABLE, "note"]);
  });

  test("a message after the last tool call leaves no missed line: no note was given", () => {
    const deps = withheldTurn();
    deps.transcript += `${stored(queued(30, "human", REQUEST))}\n`;
    run(stop("All checked."), deps);
    expect(events(deps)).toEqual([["no-note", undefined]]);
  });

  test.each([
    ["typed just after it", -30, [typedAt(0, REQUEST)]],
    ["long before this turn", -600, []],
  ] as Array<[string, number, unknown[]]>)(
    "an earlier timer turn does not count for Eugene's next one: %s",
    (_name, seconds, rest) => {
      const deps = fake();
      deps.transcript = stored(startedBy("scheduled", seconds, TIMER), ...rest);
      run(prompt(REQUEST), deps);
      expect(atCall(deps)).toEqual([formatNote(15)]);
    }
  );

  test("a prompt line stored a few seconds before the hook ran still counts", () => {
    const deps = fake();
    deps.transcript = stored(startedBy("scheduled", -5, TIMER));
    run(prompt(TIMER), deps);
    expect(atCall(deps)).toEqual([]);
  });

  test("an unreadable chat leaves the decision to the prompt, and says so", () => {
    const deps = fake();
    deps.transcript = new Error("no such file");
    run(prompt(REQUEST), deps);
    expect(atCall(deps)).toEqual([formatNote(15)]);
    expect(deps.logs.map((l) => l["event"])).toEqual([UNREADABLE, "note"]);
  });

  test("the continuation text after a compaction starts no turn of Eugene's", () => {
    const deps = fake();
    run(prompt("This session is being continued from a previous conversation."), deps);
    expect(calls(deps, 20)).toEqual([]);
  });

  test("the replay counts it as started by a machine", () => {
    const counts = emptyCounts();
    const closing = {
      type: "assistant",
      timestamp: after(60),
      message: { id: "m1", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] },
    };
    const typedFirst = { ...typedAt(-60, REQUEST), entrypoint: "cli" };
    tallyTranscript(
      stored(typedFirst, startedBy("scheduled", 0, TIMER), closing),
      NOW - 3_600_000,
      NOW + 3_600_000,
      counts
    );
    expect(counts).toMatchObject({ closing: 1, machineStarted: 1, eugeneStarted: 0 });
  });
});

describe("the replay", () => {
  const FROM = Date.UTC(2026, 0, 5);
  const TO = Date.UTC(2026, 0, 6);
  const at = (hour: number): string => new Date(FROM + hour * 3_600_000).toISOString();

  const typed = (text: string, entrypoint = "cli") => ({
    type: "user",
    entrypoint,
    origin: { kind: "human" },
    message: { content: text },
  });
  const toolUses = (prefix: string, n: number) => ({
    type: "assistant",
    message: {
      content: Array.from({ length: n }, (_, i) => ({
        type: "tool_use",
        id: `${prefix}${i}`,
        name: "Read",
        input: {},
      })),
    },
  });
  const closing = (id: string, hour: number) => ({
    type: "assistant",
    timestamp: at(hour),
    message: { id, stop_reason: "end_turn", content: [{ type: "text", text: "Made-up text." }] },
  });
  const chat = (...lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join("\n");

  test("counts closing messages by who started the turn and how many calls it had", () => {
    const counts = emptyCounts();
    tallyTranscript(
      chat(
        typed(REQUEST),
        toolUses("a", 15),
        closing("m1", 1),
        closing("m2", 2),
        typed("What time is it?"),
        toolUses("b", 4),
        closing("m3", 3),
        typed("<task-notification>done</task-notification>"),
        toolUses("c", 20),
        closing("m4", 4),
        typed("Fix the import."),
        toolUses("d", 16),
        closing("m5", 30)
      ),
      FROM,
      TO,
      counts
    );
    tallyTranscript(
      chat(typed("Do the task.", "sdk-cli"), toolUses("e", 20), closing("m6", 5)),
      FROM,
      TO,
      counts
    );
    expect(counts).toEqual({
      closing: 5,
      withPerson: 4,
      eugeneStarted: 3,
      caught: 1,
      eugeneStartedOriginHuman: 3,
      caughtOriginHuman: 1,
      under15: 1,
      laterClosing: 1,
      alreadyComposed: 0,
      machineStarted: 1,
      unplaced: 0,
      originDisagrees: 1,
    });
  });

  test("a line the harness wrote itself starts no turn", () => {
    const counts = emptyCounts();
    const meta = { type: "user", isMeta: true, message: { content: "Made-up harness text." } };
    tallyTranscript(
      chat(typed(REQUEST), toolUses("a", 10), meta, toolUses("b", 6), closing("m1", 1)),
      FROM,
      TO,
      counts
    );
    expect(counts).toMatchObject({ eugeneStarted: 1, caught: 1, under15: 0 });
  });

  test("its result is numbers only, without any chat text", () => {
    const counts = emptyCounts();
    tallyTranscript(chat(typed(REQUEST), closing("m1", 1)), FROM, TO, counts);
    expect(Object.values(counts).every((v) => typeof v === "number")).toBe(true);
    expect(JSON.stringify(counts)).not.toContain("export");
  });
});

describe("a message for the cloud machine", () => {
  const cloud = { CLAUDE_CODE_REMOTE: "true" };
  const keyMessage = "minsky-cloud-join v1\n{}";

  test.each([
    "minsky-cloud-start v1\n\nfor a hook",
    "minsky-cloud-join v1\n{}",
    "minsky-cloud-join v2",
    "minsky-cloud-start",
  ])("starts no turn in a cloud session: %s", (text) => {
    const deps = fake(cloud);
    run(prompt(text), deps);
    expect(deps.turns.size).toBe(0);
  });

  test("leaves the turn before it as it was", () => {
    const deps = fake(cloud);
    run(prompt("Do the task."), deps);
    calls(deps, 3);
    const before = deps.turns.get(CHAT);
    run(prompt(keyMessage), deps);
    expect(before).toBeDefined();
    expect(deps.turns.get(CHAT)).toEqual(before ?? "");
  });

  test.each<[string, NodeJS.ProcessEnv, string]>([
    ["the same text outside a cloud session", {}, keyMessage],
    ["an ordinary message in a cloud session", cloud, "Read about minsky-cloud-join."],
  ])("%s starts a turn", (_name, env, text) => {
    const deps = fake(env);
    run(prompt(text), deps);
    expect(deps.turns.size).toBe(1);
  });
});
