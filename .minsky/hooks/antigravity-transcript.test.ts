/* eslint-disable custom/no-real-fs-in-tests -- the last group is about the files the checks open; each test has a temporary folder of its own. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeTool, exitCode } from "./antigravity-bridge";
import { claudeChat, copyChat, type Translation } from "./antigravity-transcript";
import { runGuardCanary, type CanaryResult } from "./canary-runner";
import { specReadStatus } from "./check-task-spec-read";
import { run as adviseOnTimerWait } from "./pr-wait-by-timer";
import { GUARD_REGISTRY, type GuardRegistration } from "./registry";
import {
  extractAssistantText,
  extractLastUserMessage,
  extractToolResultText,
  findCreatedResourceIds,
  findRealPromptIndices,
  findToolCallsWithResults,
  parseTranscriptRecords,
  readTranscriptSnapshot,
  type TranscriptLine,
} from "./transcript";

const MAIN = "11111111-0000-4000-8000-000000000001";
const HELPER = "22222222-0000-4000-8000-000000000002";
const TIMES = "Created At: 2026-12-31T10:00:00-05:00\nCompleted At: 2026-12-31T10:00:01-05:00\n";
const SPEC_GET = "tasks_spec_get";
const TASK = "mt#1";
const TARGET = "mt1";
/** The file a hook event names. The full record stands beside it. */
const SHORT_FORM = "transcript.jsonl";

type Step = Record<string, unknown>;

const translation: Translation = {
  call: (name, args) => claudeTool(name, args, "/work"),
  exitCode,
};
const minsky = (ToolName: string, Arguments: object) => ({
  name: "call_mcp_tool",
  args: { ServerName: "minsky", ToolName, Arguments },
});
const shell = (CommandLine: string) => ({ name: "run_command", args: { CommandLine } });
const prompt = (text: string): Step => ({
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>`,
});
const answer = (content?: string, ...tool_calls: object[]): Step => ({
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  model: "gemini-4-neon-medium",
  input_tokens: 10,
  cache_read_tokens: 80,
  output_tokens: 7,
  ...(content === undefined ? {} : { content }),
  ...(tool_calls.length > 0 ? { tool_calls } : {}),
});
const result = (content: string, over: Step = {}): Step => ({
  type: "GENERIC",
  source: "MODEL",
  content: TIMES + content,
  ...over,
});

/** The record as Antigravity writes it: one step per line, numbered through. */
const record = (...steps: Step[]) =>
  steps
    .map((step, step_index) =>
      JSON.stringify({ step_index, created_at: "2026-12-31T15:00:00Z", status: "DONE", ...step })
    )
    .map((line) => `${line}\n`)
    .join("");

/** What a check sees of the record. */
const seen = (text: string) =>
  parseTranscriptRecords(claudeChat(MAIN, text, translation).text).lines;

describe("an Antigravity chat in Claude Code's lines", () => {
  const chat = record(
    prompt("Fix it"),
    answer("Looking.", minsky(SPEC_GET, { taskId: TASK }), shell("ls nowhere")),
    result('{"success":true,"content":"## Summary"}'),
    result("Command exited with code 1.\n\nCommand output:\nno such file"),
    answer("Done."),
    prompt("And now?")
  );

  test("prompts, answers and calls with their results come through", () => {
    const lines = seen(chat);
    expect(findRealPromptIndices(lines)).toEqual([0, 5]);
    expect(extractLastUserMessage(lines)).toBe("And now?");
    expect(extractAssistantText(lines)).toContain("Looking.");
    expect(
      findToolCallsWithResults(lines).map(({ toolName, input, resultText }) => ({
        toolName,
        input,
        resultText,
      }))
    ).toEqual([
      {
        toolName: "mcp__minsky__tasks_spec_get",
        input: { taskId: TASK },
        resultText: '{"success":true,"content":"## Summary"}',
      },
      {
        toolName: "Bash",
        input: { command: "ls nowhere" },
        resultText: "Command exited with code 1.\n\nCommand output:\nno such file",
      },
    ]);
  });

  test("a failed call is marked, a good one is not", () => {
    const failed = record(
      answer(undefined, shell("a"), shell("b"), minsky("tasks_get", {})),
      result("Command exited with code 0.\n\nCommand output:\nok"),
      result("Command exited with code 2.\n\nCommand output:\nbad"),
      result("Encountered error in step execution: refused", { status: "ERROR" })
    );
    const marks = seen(failed)
      .flatMap((line) => (line.message?.content as { type: string; is_error?: boolean }[]) ?? [])
      .filter((block) => block.type === "tool_result")
      .map((block) => block.is_error === true);
    expect(marks).toEqual([false, true, true]);
  });

  test("the id of a created task is found in its result", () => {
    const created = record(
      answer(undefined, minsky("tasks_create", { title: "t", spec: "s" })),
      result('{"success":true,"taskId":"mt#9"}')
    );
    const [found] = findCreatedResourceIds(seen(created), "mcp__minsky__tasks_create", "taskId");
    expect(found?.createdId).toBe("mt#9");
  });

  test("nobody is named as the author of a prompt", () => {
    expect(seen(chat)[0]).toMatchObject({ type: "user", origin: { kind: "unknown" } });
  });

  test("the summary of a condensed chat and a system message start no turn", () => {
    const lines = seen(
      record(
        prompt("Go"),
        { type: "CHECKPOINT", content: "summary" },
        { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "a background task ended" }
      )
    );
    expect(findRealPromptIndices(lines)).toEqual([0]);
  });

  test("model and token counts stand where Claude Code has them", () => {
    expect(seen(record(answer("Hi")))[0]?.message).toMatchObject({
      model: "gemini-4-neon-medium",
      usage: { input_tokens: 10, cache_read_input_tokens: 80, output_tokens: 7 },
    });
  });

  test("a call that cannot be translated keeps its own name", () => {
    const odd = record(
      answer(
        undefined,
        { name: "update_focus", args: { focus: "x" } },
        { name: "read_file", args: { Path: "file://elsewhere/a" } }
      )
    );
    expect(findToolCallsWithResults(seen(odd)).map((call) => call.toolName)).toEqual([
      "update_focus",
      "read_file",
    ]);
  });

  test("opening a skill's file counts as using the skill", () => {
    const read = (Path: string) => ({ name: "read_file", args: { Path } });
    const calls = seen(
      record(
        answer(undefined, read("file:///work/.agents/skills/retrospective/SKILL.md"), read("/a.md"))
      )
    );
    expect(findToolCallsWithResults(calls).map(({ toolName, input }) => [toolName, input])).toEqual(
      [
        ["Skill", { skill: "retrospective" }],
        ["Read", { file_path: "/a.md" }],
      ]
    );
  });

  test("the closing text is the last answer without a call", () => {
    const closing = (...steps: Step[]) => claudeChat(MAIN, record(...steps), translation).closing;
    expect(closing(prompt("Go"), answer("Done."))).toBe("Done.");
    expect(closing(prompt("Go"), answer("Working", shell("ls")))).toBeUndefined();
    expect(closing(prompt("Go"), answer("Done."), prompt("And now?"))).toBeUndefined();
  });

  test.each([
    ["a last line that is still being written", '{"step_index":9,"type":"GEN'],
    ["a step of a type nobody knows", '{"step_index":9,"type":"NEW_KIND","content":"?"}\n'],
    ["a call without a name", '{"step_index":9,"type":"PLANNER_RESPONSE","tool_calls":[{}]}\n'],
  ])("%s makes the record incomplete and keeps the rest", (_what, more) => {
    const copy = claudeChat(MAIN, chat + more, translation);
    const { lines, complete } = parseTranscriptRecords(copy.text);
    expect(copy.unread).toBe(1);
    expect(complete).toBe(false);
    expect(extractLastUserMessage(lines)).toBe("And now?");
    expect(parseTranscriptRecords(claudeChat(MAIN, chat, translation).text).complete).toBe(true);
  });
});

describe("the checks that read the chat, on an Antigravity record", () => {
  type Block = { type: string; text?: string; id?: string; name?: string; input?: Step };

  /** The call as Antigravity records it. Tools it does not have keep their name. */
  function antigravityCall({ name = "", input = {} }: Block): object {
    const server = /^mcp__(.+?)__(.+)$/.exec(name);
    if (server) {
      const [, ServerName, ToolName] = server;
      return { name: "call_mcp_tool", args: { ServerName, ToolName, Arguments: input } };
    }
    if (name === "Bash") return shell(String(input.command));
    if (name === "Edit") {
      const { file_path: Path, old_string: Target, new_string: Replacement } = input;
      return { name: "edit_file", args: { Path, Target, Replacement } };
    }
    if (name === "Skill") {
      return { name: "read_file", args: { Path: `/work/.agents/skills/${input.skill}/SKILL.md` } };
    }
    return { name, args: input };
  }

  /** A sample chat of a check, written as an Antigravity record and read back. */
  function throughAntigravity(lines: readonly TranscriptLine[]): TranscriptLine[] {
    const steps = lines.flatMap(({ type, message, timestamp }): Step[] => {
      const content = message?.content;
      const blocks: Block[] =
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : ((content as Block[]) ?? []);
      const text = blocks.flatMap((block) => block.text ?? []).join("\n");
      const at = timestamp ? { created_at: timestamp } : {};
      if (type === "assistant") {
        const calls = blocks.filter((block) => block.type === "tool_use").map(antigravityCall);
        return [{ ...answer(text || undefined, ...calls), ...at }];
      }
      const results = blocks.filter((block) => block.type === "tool_result");
      if (results.length === 0) return [{ ...prompt(text), ...at }];
      return results.map((block) => ({
        ...result(extractToolResultText((block as { content?: unknown }).content)),
        ...((block as { is_error?: boolean }).is_error ? { status: "ERROR" } : {}),
        ...at,
      }));
    });
    return seen(record(...steps));
  }

  /** Antigravity has no event for the others. */
  const EVENTS = ["PreToolUse", "Stop"];
  /** It speaks only in a turn that a person verifiably started. */
  const NEED_A_PERSON = ["handed-back-work-check"];

  const readers = GUARD_REGISTRY.filter(
    (guard) => guard.needsTranscript && EVENTS.includes(guard.event)
  );
  const hasChat = (guard: GuardRegistration) => guard.canary?.transcriptLines !== undefined;
  const withChat = (guard: GuardRegistration, transcriptLines: TranscriptLine[]) =>
    guard.canary ? { ...guard, canary: { ...guard.canary, transcriptLines } } : guard;
  const named = (guards: GuardRegistration[]) =>
    guards.map((guard) => [guard.name, guard] as const);

  /** For the checks whose sample has no chat: a search, a failed call, a test run and an edit. */
  const use = (id: string, name: string, input: Step): TranscriptLine => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  });
  const came = (tool_use_id: string, content: string, is_error = false): TranscriptLine => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id, content, is_error }] },
  });
  const WORK: TranscriptLine[] = [
    { type: "user", message: { role: "user", content: "Fix it" } },
    use("a", "mcp__minsky__tasks_search", { query: "parser" }),
    came("a", '{"success":true,"results":[{"id":"mt#1"}]}'),
    use("b", "mcp__minsky__tasks_get", { taskId: TASK }),
    came("b", "Encountered error in step execution: server closed", true),
    use("c", "Bash", { command: "bun test src/parser.test.ts" }),
    came("c", "Command exited with code 1.\n\nCommand output:\n 3 pass\n 1 fail", true),
    use("d", "Edit", { file_path: "/work/src/parser.ts", old_string: "a", new_string: "b" }),
    came("d", "ok"),
    use("e", "Skill", { skill: "cockpit-design" }),
    came("e", "# Cockpit design"),
  ];

  /** Without the moment it was written. */
  const verdict = ({ outcome }: CanaryResult): unknown =>
    JSON.parse(JSON.stringify(outcome, (key, value) => (key === "timestamp" ? undefined : value)));

  test.each(named(readers.filter((guard) => !hasChat(guard) && guard.canary)))(
    "%s judges the same work the same",
    async (_name, guard) => {
      const claude = await runGuardCanary(withChat(guard, WORK));
      const here = await runGuardCanary(withChat(guard, throughAntigravity(WORK)));
      expect(claude.error).toBeUndefined();
      expect(verdict(here)).toEqual(verdict(claude));
    }
  );

  test.each(named(readers.filter(hasChat)))(
    "%s says the same on its own sample",
    async (name, guard) => {
      const claude = await runGuardCanary(guard);
      const sample = throughAntigravity(guard.canary?.transcriptLines ?? []);
      const here = await runGuardCanary(withChat(guard, sample));
      expect(claude.passed).toBe(true);
      expect(here.error).toBeUndefined();
      expect(here.passed).toBe(!NEED_A_PERSON.includes(name));
    }
  );

  test("the timer check sees the pull request step before a sleep", () => {
    const lines = seen(
      record(
        prompt("Go"),
        answer(undefined, minsky("session_pr_create", { title: "t" })),
        result('{"success":true}')
      )
    );
    const advice = adviseOnTimerWait(
      {
        session_id: MAIN,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "sleep 300" },
        transcript_path: "/copy/main.jsonl",
        cwd: "/work",
      },
      { env: {}, candidatesFn: (path) => [path], parseTranscriptFn: () => lines }
    );
    expect(advice).toContain("sleep 300");
  });
});

describe("the files the checks open", () => {
  let root: string;
  let reports: string[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "antigravity-store-"));
    reports = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const logs = (id: string) => join(root, "brain", id, ".system_generated/logs");
  function store(id: string, text: string, name = "transcript_full.jsonl"): void {
    mkdirSync(logs(id), { recursive: true });
    writeFileSync(join(logs(id), name), text);
  }
  const copy = (conversationId = MAIN) =>
    copyChat(
      {
        conversationId,
        rootConversationId: MAIN,
        transcriptPath: join(logs(conversationId), SHORT_FORM),
      },
      translation,
      (line) => reports.push(line)
    );

  /** What the spec-read check finds in the copy. */
  function status(conversationId = MAIN) {
    const chat = copy(conversationId);
    if (!chat) return undefined;
    try {
      return specReadStatus(
        chat.path,
        conversationId === MAIN ? undefined : conversationId,
        TARGET
      );
    } finally {
      chat.remove();
    }
  }

  const reads = (taskId: string) =>
    record(prompt("Go"), answer(undefined, minsky(SPEC_GET, { taskId })), result("{}"));
  const starts = (id: string) =>
    record(
      prompt("Go"),
      answer(undefined, { name: "invoke_subagent", args: { Prompt: "p", Role: "r" } }),
      result(`Created the following subagent:\n{\n  "conversationId":  "${id}"\n}`)
    );

  test("the check knows a read spec from an unread one", () => {
    store(MAIN, reads(TASK));
    expect(status()).toBe("verified");
    store(MAIN, reads("mt#2"));
    expect(status()).toBe("missing");
    store(MAIN, `${reads("mt#2")}{"step_index`);
    expect(status()).toBe("unknown");
  });

  test("a helper is judged by its own record and the main chat's", () => {
    store(MAIN, reads("mt#2"));
    store(HELPER, reads(TASK));
    expect(status(HELPER)).toBe("verified");
    store(MAIN, reads(TASK));
    store(HELPER, reads("mt#2"));
    expect(status(HELPER)).toBe("verified");
    store(MAIN, reads("mt#2"));
    expect(status(HELPER)).toBe("missing");
  });

  test("what a helper read counts for the main chat that started it", () => {
    store(MAIN, starts(HELPER));
    store(HELPER, reads(TASK));
    expect(status()).toBe("verified");
  });

  test("a helper of another chat does not count", () => {
    store(MAIN, reads("mt#2"));
    store(HELPER, reads(TASK));
    expect(status()).toBe("missing");
  });

  test("the copy is for the person only and is gone afterwards", () => {
    store(MAIN, reads(TASK));
    const chat = copy();
    if (!chat) throw new Error("no copy");
    expect(statSync(dirname(chat.path)).mode & 0o777).toBe(0o700);
    expect(statSync(chat.path).mode & 0o777).toBe(0o600);
    expect(readTranscriptSnapshot(chat.path).lines.length).toBeGreaterThan(0);
    chat.remove();
    expect(existsSync(dirname(chat.path))).toBe(false);
  });

  test.each([
    ["there is no record", () => undefined],
    ["only the short form is there", () => store(MAIN, reads(TASK), SHORT_FORM)],
    ["no line can be read", () => store(MAIN, "new format\n")],
    ["no step is of a known type", () => store(MAIN, record({ type: "ASK" }, { type: "ACT" }))],
  ])("when %s, there is no copy and the reason is reported", (_what, prepare) => {
    prepare();
    expect(copy()).toBeUndefined();
    expect(reports).toHaveLength(1);
  });

  test("a helper's call is judged as unknown when the main chat cannot be read, and it is said", () => {
    store(HELPER, reads("mt#2"));
    expect(status(HELPER)).toBe("unknown");
    expect(reports).toEqual([expect.stringContaining(MAIN)]);
    store(HELPER, reads(TASK));
    expect(status(HELPER)).toBe("verified");
  });

  test("a path that does not belong to the chat is not opened", () => {
    store(HELPER, reads(TASK));
    const event = {
      conversationId: MAIN,
      transcriptPath: join(logs(HELPER), SHORT_FORM),
    };
    expect(copyChat(event, translation, (line) => reports.push(line))).toBeUndefined();
    const outside = { conversationId: "../x", transcriptPath: "/brain/../x/a/b/short.jsonl" };
    expect(copyChat(outside, translation, (line) => reports.push(line))).toBeUndefined();
    expect(reports).toHaveLength(2);
  });
});
