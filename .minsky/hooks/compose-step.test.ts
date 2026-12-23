import { describe, expect, test } from "bun:test";
import {
  MIN_CALLS,
  classifyClosing,
  composeResultsOfLastTurn,
  extractComposedMessage,
  formatNote,
  isComposeCall,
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
const REQUEST = "Please fix the export.";
const COMPOSE_TOOL = "mcp__minsky__principal_compose";
const COMPOSED_TEXT = "The export works again.\n\nNothing is needed from you.";

interface Fake extends ComposeStepDeps {
  turns: Map<string, string>;
  noted: Set<string>;
  logs: Array<Record<string, unknown>>;
  transcript: string | Error;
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
    env,
    now: () => Date.UTC(2026, 0, 5, 12),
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
      readTranscript() {
        if (self.transcript instanceof Error) throw self.transcript;
        return self.transcript;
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

/** A stored chat: one typed message, then a compose call with `result`, if given. */
function transcriptWith(result?: string): string {
  const lines: unknown[] = [
    { type: "user", origin: { kind: "human" }, message: { content: REQUEST } },
  ];
  if (result !== undefined) {
    lines.push(
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: COMPOSE_TOOL, input: {} }] },
      },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: result }] },
          ],
        },
      }
    );
  }
  return lines.map((l) => JSON.stringify(l)).join("\n");
}

const composedResult = JSON.stringify({ success: true, composed: true, message: COMPOSED_TEXT });

describe("isComposeDue", () => {
  const due: DueInput = {
    worker: false,
    headless: false,
    starter: "eugene",
    calls: MIN_CALLS,
    composeCalls: 0,
    closed: false,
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
    expect(parseTurnState('{"starter":"eugene"}\nc\nc\nk\n')).toEqual({
      starter: "eugene",
      calls: 3,
      composeCalls: 1,
      closed: false,
    });
    expect(parseTurnState('{"starter":"machine"}\nc\ns\n')?.closed).toBe(true);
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
    expect(isComposeCall("Bash", { command: "minsky principal compose --json --asked=x" })).toBe(
      true
    );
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
      { timestamp: "2026-01-05T12:00:00.000Z", event: "note", conversationId: CHAT, calls: 15 },
    ]);
  });

  test("says what to do, the way without the tool, and when not to", () => {
    const note = formatNote(15);
    expect(note.startsWith("[compose-step] ")).toBe(true);
    expect(note).toContain("`principal_compose`");
    expect(note).toContain("unchanged, as your only closing message");
    expect(note).toContain("minsky principal compose --json");
    expect(note).toContain("a direct question that needs a direct answer");
    expect(note).toContain("not finished");
    expect(note.length).toBeLessThan(700);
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
    const deps = dueTurn("Not composed (timeout: no answer in time). Post your own message.");
    run(stop("All done."), deps);
    expect(outcome(deps)).toEqual([["closing", "failed"]]);
  });

  test("the log holds no message text", () => {
    const deps = dueTurn(composedResult);
    run(stop(COMPOSED_TEXT), deps);
    expect(JSON.stringify(deps.logs)).not.toContain("export");
  });

  test("does nothing when the check itself was the reason for the turn", () => {
    const deps = dueTurn();
    expect(run(stop("All done.", { stop_hook_active: true }), deps)).toBeNull();
    expect(deps.logs).toEqual([]);
    expect(parseTurnState(deps.turns.get(CHAT) ?? null)?.closed).toBe(false);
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

  test("only looks at compose calls after the last message to the agent", () => {
    const earlier = transcriptWith(composedResult);
    expect(composeResultsOfLastTurn(earlier)).toEqual([composedResult]);
    expect(composeResultsOfLastTurn(`${earlier}\n${transcriptWith()}`)).toEqual([]);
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

  test("its result is numbers only, without any chat text", () => {
    const counts = emptyCounts();
    tallyTranscript(chat(typed(REQUEST), closing("m1", 1)), FROM, TO, counts);
    expect(Object.values(counts).every((v) => typeof v === "number")).toBe(true);
    expect(JSON.stringify(counts)).not.toContain("export");
  });
});
