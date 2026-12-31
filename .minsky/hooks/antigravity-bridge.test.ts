/* eslint-disable custom/no-real-fs-in-tests -- the last group starts real programs, as Antigravity does; each test has a temporary folder of its own. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checksFor,
  claudePayload,
  handleEvent,
  readVerdict,
  type AntigravityEvent,
  type BridgeDeps,
  type Check,
  type CheckList,
  type Ending,
  type NoteStore,
} from "./antigravity-bridge";
import { claudeTool } from "../../packages/domain/src/transcripts/antigravity-tools";

const PROJECT = "/work/project";
const PRE = "PreToolUse";
const POST = "PostToolUse";
const PROMPT = "UserPromptSubmit";
const CHECK_LIST = ".agents/minsky-hooks.json";
const GUARD = "guard";
const HOOKS = ".claude/hooks";
const BRIDGE = `${HOOKS}/antigravity-bridge.ts`;
const OK: Ending = { code: 0, stdout: "", stderr: "" };

const check = (over: Partial<Check> = {}): Check => ({
  event: PRE,
  script: GUARD,
  timeout: 10,
  ...over,
});
const list = (...checks: Check[]): CheckList => ({ scripts: `../${HOOKS}`, checks });

const command = (line: string, over: Partial<AntigravityEvent> = {}): AntigravityEvent => ({
  hookEventName: PRE,
  conversationId: "main",
  rootConversationId: "main",
  cwd: PROJECT,
  toolCall: { id: "call_1", name: "run_command", args: { CommandLine: line } },
  ...over,
});

/** What each model call begins with. The text is the person's last message. */
const beforeModel = (over: Partial<AntigravityEvent> = {}): AntigravityEvent => ({
  hookEventName: "PreInvocation",
  conversationId: "main",
  rootConversationId: "main",
  cwd: PROJECT,
  lastUserInput: "Fix the test.",
  ...over,
});

const says = (output: object): Ending => ({ ...OK, stdout: JSON.stringify(output) });
const denies = (reason: string) =>
  says({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: reason } });
const notes = (additionalContext: string) => says({ hookSpecificOutput: { additionalContext } });

function memoryNotes(): NoteStore {
  const kept = new Map<string, string>();
  const id = (event: AntigravityEvent) => event.toolCall?.id ?? "";
  return {
    put: (event, text) => void kept.set(id(event), text),
    take(event) {
      const text = kept.get(id(event));
      kept.delete(id(event));
      return text;
    },
  };
}

/** Answers the event with one check that ends as given. Returns the answer and what it was sent. */
async function answer(
  event: AntigravityEvent,
  ending: Ending,
  over: Partial<Check> = {},
  store = memoryNotes(),
  openChat: BridgeDeps["openChat"] = () => {
    throw new Error("no check asked for the chat");
  },
  isNewMessage = true
) {
  const sent: Record<string, unknown>[] = [];
  const reports: string[] = [];
  const result = await handleEvent(event, list(check(over)), PROJECT, {
    run: async (_check, payload) => {
      sent.push(JSON.parse(payload));
      return ending;
    },
    notes: store,
    openChat,
    report: (line) => reports.push(line),
    isNewMessage: async () => isNewMessage,
  });
  return { result, sent, reports };
}

describe("the call in Claude Code's names", () => {
  test.each([
    ["run_command", { CommandLine: "ls" }, "Bash", { command: "ls" }],
    ["read_file", { Path: "file:///a/b.ts" }, "Read", { file_path: "/a/b.ts" }],
    ["read_file", { Path: "src/x.ts" }, "Read", { file_path: `${PROJECT}/src/x.ts` }],
    ["write_file", { Path: "/a", Content: "t" }, "Write", { file_path: "/a", content: "t" }],
    [
      "edit_file",
      { Path: "/a", Target: "x", Replacement: "" },
      "Edit",
      { file_path: "/a", old_string: "x", new_string: "" },
    ],
    [
      "edit_file",
      { Path: "/a", Edits: [{ Target: "x", Replacement: "y" }] },
      "Edit",
      { file_path: "/a", old_string: "", new_string: '[{"Target":"x","Replacement":"y"}]' },
    ],
    [
      "call_mcp_tool",
      { ServerName: "minsky", ToolName: "tasks_get", Arguments: { taskId: "mt#1" } },
      "mcp__minsky__tasks_get",
      { taskId: "mt#1" },
    ],
    [
      "call_mcp_tool",
      { ServerName: "minsky", ToolName: "session.edit-file", Arguments: '{"path":"a"}' },
      "mcp__minsky__session_edit-file",
      { path: "a" },
    ],
    ["mcp_minsky_tasks_get", { taskId: "mt#1" }, "mcp__minsky__tasks_get", { taskId: "mt#1" }],
  ])("%s %j", (name, args, claudeName, input) => {
    expect(claudeTool(name, args, PROJECT)).toEqual({ name: claudeName, input });
  });

  test("an address is decoded as Antigravity decodes it, a plain path is not", () => {
    const read = (Path: string) => claudeTool("read_file", { Path }, PROJECT)?.input.file_path;
    expect(read("file:///a/%2Eenv")).toBe("/a/.env");
    expect(read("FILE:///a/my%20file")).toBe("/a/my file");
    expect(read("file://localhost/a/.env")).toBe("/a/.env");
    expect(read("/a/my%20file")).toBe("/a/my%20file");
    expect(() => read("file://elsewhere/a")).toThrow();
  });

  test("a path from the home folder is judged as the file it names", () => {
    const tool = claudeTool("read_file", { Path: "~/.ssh/id" }, PROJECT);
    expect(String(tool?.input.file_path)).toMatch(/^\/.*\/\.ssh\/id$/);
    expect(String(tool?.input.file_path)).not.toContain("~");
  });

  test("a tool without a counterpart is not checked", () => {
    expect(claudeTool("update_steps", {}, PROJECT)).toBeUndefined();
  });
});

describe("the event in Claude Code's form", () => {
  test("a helper agent's call names the main chat and the helper", () => {
    const payload = claudePayload(command("ls", { conversationId: "helper" }), PROJECT);
    expect(payload).toMatchObject({ session_id: "main", agent_id: "helper" });
    expect(claudePayload(command("ls"), PROJECT)).not.toHaveProperty("agent_id");
  });

  test("the end of a helper's turn is the end of a subagent", () => {
    const stop = { hookEventName: "Stop", rootConversationId: "main" };
    expect(claudePayload({ ...stop, conversationId: "helper" }, PROJECT)).toMatchObject({
      hook_event_name: "SubagentStop",
    });
    expect(claudePayload({ ...stop, conversationId: "main" }, PROJECT)).toMatchObject({
      hook_event_name: "Stop",
      stop_hook_active: false,
    });
  });

  test("a chat the person cancelled, or that broke off, runs no check at its end", () => {
    for (const terminationReason of ["USER_CANCELED", "ERROR", "MAX_INVOCATIONS"]) {
      expect(claudePayload({ hookEventName: "Stop", terminationReason }, PROJECT)).toBeUndefined();
    }
    const ended = { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" };
    expect(claudePayload(ended, PROJECT)).toBeDefined();
  });

  test("a helper's start is not a chat start", () => {
    const start = { hookEventName: "SessionStart", rootConversationId: "main" };
    expect(claudePayload({ ...start, conversationId: "helper" }, PROJECT)).toBeUndefined();
    expect(claudePayload({ ...start, conversationId: "main" }, PROJECT)).toMatchObject({
      source: "startup",
    });
  });
});

describe("a message of the person", () => {
  const asked = { event: PROMPT };

  test("reaches the checks as Claude Code would send it", async () => {
    const { sent } = await answer(beforeModel(), OK, asked);
    expect(sent).toEqual([
      {
        session_id: "main",
        cwd: PROJECT,
        hook_event_name: PROMPT,
        prompt: "Fix the test.",
      },
    ]);
  });

  test("what a check adds becomes a system message, and nothing else is in the answer", async () => {
    const { result } = await answer(beforeModel(), notes("A memory."), asked);
    expect(result).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "A memory." } }] });
  });

  test("a model call without a new message, and any of a helper, runs no check", async () => {
    const again = await answer(beforeModel(), notes("N"), asked, undefined, undefined, false);
    const helper = await answer(beforeModel({ conversationId: "helper" }), notes("N"), asked);
    for (const { result, sent } of [again, helper]) {
      expect(result).toEqual({});
      expect(sent).toEqual([]);
    }
  });

  test("a helper's model call does not use up the message", async () => {
    let asks = 0;
    await handleEvent(beforeModel({ conversationId: "helper" }), list(check(asked)), PROJECT, {
      run: async () => OK,
      notes: memoryNotes(),
      report: () => {},
      isNewMessage: async () => Boolean(++asks),
      openChat: async () => undefined,
    });
    expect(asks).toBe(0);
  });

  test.each([
    ["crashes", { ...OK, code: 1 }],
    ["runs out of time", { ...OK, code: null, timedOut: true }],
    ["says nonsense", { ...OK, stdout: "oops" }],
  ])("a check that %s adds nothing", async (_what, ending) => {
    expect((await answer(beforeModel(), ending, asked)).result).toEqual({});
  });
});

describe("which checks run", () => {
  const shell = check({ matcher: "^(?:Bash|mcp__.+__session_exec)$", script: "shell" });
  const any = check({ matcher: "mcp__.*", script: "any-mcp" });
  const plain = check({ matcher: "Edit|Write", script: "edits" });

  test("a matcher has to fit the whole name", () => {
    const names = (tool: string) =>
      checksFor(list(shell, any, plain), PRE, tool).map((c) => c.script);
    expect(names("Bash")).toEqual(["shell"]);
    expect(names("mcp__minsky__session_exec")).toEqual(["shell", "any-mcp"]);
    expect(names("Edit")).toEqual(["edits"]);
    expect(names("NotebookEdit")).toEqual([]);
  });

  test("a script listed twice runs once, with its longer limit", () => {
    const twice = list(check({ timeout: 5 }), check({ timeout: 30 }));
    expect(checksFor(twice, PRE, "Bash")).toEqual([check({ timeout: 30 })]);
  });

  test("checks of other events stay out", () => {
    expect(checksFor(list(check({ event: POST })), PRE, "Bash")).toEqual([]);
  });
});

describe("before a call", () => {
  test("a refusal reaches the model with the check's own words", async () => {
    const { result, sent } = await answer(command("git status"), denies("Use git_status."));
    expect(result).toEqual({ decision: "deny", reason: "Use git_status." });
    expect(sent[0]).toMatchObject({
      tool_name: "Bash",
      tool_input: { command: "git status" },
      tool_use_id: "call_1",
    });
  });

  test("exit code 2 refuses with what the script wrote to stderr", async () => {
    const { result } = await answer(command("x"), { code: 2, stdout: "", stderr: "No.\n" });
    expect(result).toEqual({ decision: "deny", reason: "No." });
  });

  test.each([
    ["crashes", { code: 1, stdout: "", stderr: "trace\nCannot find module 'x'" }, "Cannot find"],
    ["runs out of time", { code: null, stdout: "", stderr: "", timedOut: true }, "10 seconds"],
    ["cannot start", { code: null, stdout: "", stderr: "ENOENT" }, "ENOENT"],
  ])("a check that %s refuses this call and is named", async (_what, ending, detail) => {
    const { result, reports } = await answer(command("ls"), ending);
    expect(result.decision).toBe("deny");
    expect(String(result.reason)).toContain(`"${GUARD}" could not run`);
    expect(String(result.reason)).toContain(detail);
    expect(reports).toHaveLength(1);
  });

  test("the repair commands pass a check that cannot run, but not a refusal", async () => {
    const broken: Ending = { code: 1, stdout: "", stderr: "" };
    expect((await answer(command("bun install"), broken)).result).toEqual({});
    expect((await answer(command("bun install && rm -rf /"), broken)).result.decision).toBe("deny");
    expect((await answer(command("bun install"), denies("No."))).result.decision).toBe("deny");
  });

  test("a check that wants the person to decide asks", async () => {
    const asks = says({
      hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "Sure?" },
    });
    expect((await answer(command("x"), asks)).result).toEqual({ decision: "ask", reason: "Sure?" });
  });

  test("a silent check lets the call through", async () => {
    expect((await answer(command("ls"), OK)).result).toEqual({});
  });

  test("text that is not an answer changes nothing", () => {
    expect(readVerdict(check(), { ...OK, stdout: "logged" })).toEqual({ script: GUARD });
  });
});

describe("after a call", () => {
  const done = (over: Partial<AntigravityEvent> = {}) =>
    command("x", { hookEventName: POST, result: "the result", error: "", ...over });
  const post = { event: POST };

  test("a note is added below the result", async () => {
    const { result } = await answer(done(), notes("Type error in a.ts"), post);
    expect(result).toEqual({ overwriteResult: "the result\n\nType error in a.ts" });
  });

  test("a note given before the call arrives with its result, once", async () => {
    const store = memoryNotes();
    expect((await answer(command("x"), notes("Behind main."), {}, store)).result).toEqual({});
    const first = await answer(done(), OK, post, store);
    expect(first.result).toEqual({ overwriteResult: "the result\n\nBehind main." });
    expect((await answer(done(), OK, post, store)).result).toEqual({});
  });

  test("only a check's text that is marked for it stays uncut, below the others", async () => {
    const long = "r".repeat(20_000);
    const list_ = list(
      check({ event: POST, script: "rules", uncut: true }),
      check({ event: POST, script: "other" })
    );
    const { overwriteResult } = await handleEvent(done(), list_, PROJECT, {
      run: async ({ script }) => notes(script === "rules" ? long : "o".repeat(20_000)),
      notes: memoryNotes(),
      report: () => {},
      isNewMessage: async () => false,
      openChat: async () => undefined,
    });
    expect(overwriteResult).toBe(`the result\n\n${"o".repeat(8_000)}\n\n${long}`);
  });

  test("the checks learn where the chat keeps its record and its scratch files", async () => {
    const chat = { artifactDirectoryPath: "/chat", transcriptPath: "/chat/log.jsonl" };
    const { sent } = await answer(done(chat), OK, post);
    expect(sent[0]?.antigravity).toEqual({ scratch: "/chat/scratch", record: "/chat/log.jsonl" });
  });

  test("a failed call keeps its error", async () => {
    const { result } = await answer(done({ result: "", error: "exit 1" }), notes("N"), post);
    expect(result).toEqual({ overwriteResult: "exit 1\n\nN" });
  });

  test.each([
    [done({ result: "Command exited with code 1.\n\nCommand output:\nx" }), true],
    [done({ result: "Command exited with code 0.\n\nCommand output:\nx" }), false],
    [done({ result: "", error: "no such file" }), true],
  ])("a command's outcome reaches the checks (%#)", async (event, failed) => {
    const { sent } = await answer(event, OK, post);
    expect(sent[0]?.tool_response).toMatchObject({ is_error: failed });
  });

  test("a server's answer reaches the checks as it is", async () => {
    const toolCall = { id: "c", name: "call_mcp_tool", args: { ServerName: "s", ToolName: "t" } };
    const { sent } = await answer(done({ toolCall, result: '{"a":1}' }), OK, post);
    expect(sent[0]?.tool_response).toBe('{"a":1}');
  });

  test("a result that was not sent is never replaced", async () => {
    const { result } = await answer(done({ result: undefined }), notes("N"), post);
    expect(result).toEqual({});
  });

  test("what a check says to the person is logged, because Antigravity shows it nowhere", async () => {
    const said = { systemMessage: "main was not updated", ...JSON.parse(notes("N").stdout) };
    const { result, reports } = await answer(done(), says(said), post);
    expect(result).toEqual({ overwriteResult: "the result\n\nN" });
    expect(reports).toEqual([`${GUARD}: main was not updated`]);
  });

  test("a check that fails here changes nothing", async () => {
    const { result, reports } = await answer(done(), { code: 1, stdout: "", stderr: "" }, post);
    expect(result).toEqual({});
    expect(reports).toHaveLength(1);
  });
});

describe("start and end of a turn", () => {
  test("text for the chat start becomes a system message", async () => {
    const start = { hookEventName: "SessionStart", conversationId: "main" };
    const { result } = await answer(start, notes("Hello"), { event: "SessionStart" });
    expect(result).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Hello" } }] });
  });

  test("a blocked end sends the model back to work, unless a check ends the turn", async () => {
    const stop = { hookEventName: "Stop", conversationId: "main" };
    const blocks = { decision: "block", reason: "Two type errors" };
    expect((await answer(stop, says(blocks), { event: "Stop" })).result).toEqual({
      decision: "continue",
      reason: "Two type errors",
    });
    const ends = says({ ...blocks, continue: false });
    expect((await answer(stop, ends, { event: "Stop" })).result).toEqual({});
  });
});

describe("the chat's own record", () => {
  const READS = { chat: true };
  const PATH = "/copy/main.jsonl";
  /** A copy that notes when it is removed. */
  function copy(closing?: string) {
    const removed: string[] = [];
    const open = async () => ({ path: PATH, closing, remove: () => void removed.push(PATH) });
    return { open, removed };
  }
  const stop: AntigravityEvent = {
    hookEventName: "Stop",
    conversationId: "main",
    terminationReason: "NO_TOOL_CALL",
  };

  test("goes to a check that reads it, and to no other", async () => {
    const { open, removed } = copy();
    const asked = await answer(command("ls"), OK, READS, memoryNotes(), open);
    expect(asked.sent).toEqual([expect.objectContaining({ transcript_path: PATH })]);
    expect(removed).toEqual([PATH]);
    // The default of `answer` throws when the chat is opened.
    const other = await answer(command("ls"), OK);
    expect(other.sent[0]).not.toHaveProperty("transcript_path");
  });

  test("is removed when a check cannot be started", async () => {
    const { open, removed } = copy();
    const failing = handleEvent(command("ls"), list(check(READS)), PROJECT, {
      run: () => Promise.reject(new Error("cannot start")),
      notes: memoryNotes(),
      openChat: open,
      report: () => undefined,
      isNewMessage: async () => false,
    });
    await expect(failing).rejects.toThrow("cannot start");
    expect(removed).toEqual([PATH]);
  });

  test("when it cannot be read, the check runs without it and the call goes on", async () => {
    const none = async () => undefined;
    const { result, sent } = await answer(command("ls"), OK, READS, memoryNotes(), none);
    expect(result).toEqual({});
    expect(sent[0]).not.toHaveProperty("transcript_path");
  });

  test("the end of a turn comes with the closing text", async () => {
    const { open } = copy("All done.");
    const over = { ...READS, event: "Stop" };
    const { sent } = await answer(stop, OK, over, memoryNotes(), open);
    expect(sent[0]).toMatchObject({ last_assistant_message: "All done.", transcript_path: PATH });
  });

  test("a note at the end of a turn sends the chat on once", async () => {
    const over = { event: "Stop" };
    expect((await answer(stop, notes("Link the task."), over)).result).toEqual({
      decision: "continue",
      reason: "Link the task.",
    });
    const again = { ...stop, continuationActive: true };
    expect((await answer(again, notes("Link the task."), over)).result).toEqual({});
  });
});

describe("the programs Antigravity starts", () => {
  let root: string;
  const HERE = import.meta.dir;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "antigravity-"));
    mkdirSync(join(root, ".agents"));
    mkdirSync(join(root, HOOKS), { recursive: true });
    cpSync(join(HERE, "antigravity-hook.sh"), join(root, ".agents/minsky-hook.sh"));
    for (const name of ["antigravity-bridge.ts", "antigravity-new-message.ts"]) {
      cpSync(join(HERE, name), join(root, HOOKS, name));
    }
    installSource("antigravity-tools.ts");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function installSource(...names: string[]): void {
    const folder = "packages/domain/src/transcripts";
    mkdirSync(join(root, folder), { recursive: true });
    for (const name of names) cpSync(join(HERE, "../..", folder, name), join(root, folder, name));
  }

  function script(source: string, timeout = 10): void {
    writeFileSync(join(root, HOOKS, "guard.ts"), source);
    const checks = [check({ timeout }), check({ timeout, event: POST })];
    writeFileSync(join(root, CHECK_LIST), JSON.stringify(list(...checks)));
  }

  /** As in hooks.json: `sh`, from the folder of the list. */
  const REPAIRS = ["bun install", "bun run src/cli.ts compile"];

  function start(event: string, input: string, { seconds = 20, path = process.env.PATH } = {}) {
    const run = Bun.spawnSync(["sh", "./minsky-hook.sh", event, String(seconds)], {
      cwd: join(root, ".agents"),
      stdin: new TextEncoder().encode(input) as unknown as "ignore",
      env: { ...process.env, PATH: path, HOME: root, BUN_INSTALL: "" },
      timeout: 20_000,
    });
    return {
      code: run.exitCode,
      answer: JSON.parse(run.stdout.toString()) as Record<string, unknown>,
    };
  }
  const event = (line = "ls") => JSON.stringify(command(line, { cwd: root }));

  test("a script's refusal comes back", () => {
    script(`console.error("Not this."); process.exit(2);`);
    expect(start(PRE, event())).toEqual({
      code: 0,
      answer: { decision: "deny", reason: "Not this." },
    });
  });

  test("the script gets the project folder and the translated call", () => {
    script(
      `const i = await Bun.stdin.json(); console.error(process.env.CLAUDE_PROJECT_DIR + " " + i.tool_input.command); process.exit(2);`
    );
    expect(String(start(PRE, event()).answer.reason)).toMatch(/antigravity-\w+ ls$/);
  });

  describe("with a check that reads the chat", () => {
    const LOGS = "brain/main/.system_generated/logs";
    const PROMPT = { step_index: 0, type: "USER_INPUT", content: "the question", status: "DONE" };
    /** Says how many lines it got and where they are. */
    const TELLS = `const { transcript_path: path } = await Bun.stdin.json();
      console.error(path ? (await Bun.file(path).text()).split("\\n").length - 1 + " " + path : "none");
      process.exit(2);`;

    function chatEvent(): string {
      mkdirSync(join(root, LOGS), { recursive: true });
      writeFileSync(join(root, LOGS, "transcript_full.jsonl"), `${JSON.stringify(PROMPT)}\n`);
      const transcriptPath = join(root, LOGS, "transcript.jsonl");
      return JSON.stringify(command("ls", { cwd: root, transcriptPath }));
    }
    function reads(source: string, timeout = 10): void {
      script(source);
      const checks = [check({ timeout, chat: true })];
      writeFileSync(join(root, CHECK_LIST), JSON.stringify(list(...checks)));
    }
    function installReader(): void {
      cpSync(
        join(HERE, "antigravity-transcript.ts"),
        join(root, HOOKS, "antigravity-transcript.ts")
      );
      installSource("antigravity-steps.ts", "transcript-line-fields.ts");
    }

    test("it gets the record, and no copy is left, without installed packages", () => {
      installReader();
      reads(TELLS);
      const [lines, path = ""] = String(start(PRE, chatEvent()).answer.reason).split(" ");
      expect(lines).toBe("1");
      expect(path).toEndWith("main.jsonl");
      expect(existsSync(dirname(path))).toBe(false);
    });

    test("no copy is left when the starter stops the translator", () => {
      installReader();
      const told = join(root, "told");
      reads(
        `const i = await Bun.stdin.json(); await Bun.write(${JSON.stringify(told)}, i.transcript_path); await Bun.sleep(5_000);`,
        30
      );
      expect(start(PRE, chatEvent(), { seconds: 2 }).answer.decision).toBe("deny");
      const path = readFileSync(told, "utf-8").toString();
      expect(path).toEndWith("main.jsonl");
      expect(existsSync(dirname(path))).toBe(false);
    });

    test("without the reader it runs as before", () => {
      reads(TELLS);
      expect(start(PRE, chatEvent()).answer.reason).toBe("none");
    });
  });

  test("a script that hangs is stopped with what it started, and the call is refused", () => {
    const started = join(root, "started");
    script(
      `const child = Bun.spawn(["sleep", "30"]); await Bun.write(${JSON.stringify(started)}, String(child.pid)); await child.exited;`,
      1
    );
    const { code, answer: said } = start(PRE, event());
    expect(code).toBe(0);
    const pid = Number(readFileSync(started, "utf-8"));
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    expect(String(said.reason)).toContain("within 1 seconds");
  });

  test.each([
    ["the input is not JSON", () => script(""), "{"],
    ["the list is missing", () => undefined, undefined],
    [
      "the bridge is missing",
      () => {
        script("");
        rmSync(join(root, ".claude"), { recursive: true });
      },
      undefined,
    ],
    [
      "the bridge does not load",
      () => {
        script("");
        writeFileSync(join(root, BRIDGE), "syntax error here");
      },
      undefined,
    ],
    [
      "the bridge says nothing",
      () => {
        script("");
        writeFileSync(join(root, BRIDGE), "");
      },
      undefined,
    ],
  ])("when %s, a call is refused and other events go on", (_what, prepare, input) => {
    prepare();
    const before = start(PRE, input ?? event());
    expect(before.code).toBe(0);
    expect(before.answer.decision).toBe("deny");
    expect(String(before.answer.reason)).toContain("could not check this call");
    expect(start("Stop", input ?? event())).toEqual({ code: 0, answer: {} });
    if (input !== undefined) return;
    for (const repair of REPAIRS) {
      expect(start(PRE, event(repair))).toEqual({ code: 0, answer: {} });
      expect(start(PRE, event(`${repair}; ls`)).answer.decision).toBe("deny");
    }
    // The text of a file that quotes such a call is not the call.
    const quoted = JSON.stringify({ name: "run_command", args: { CommandLine: REPAIRS[0] } });
    const write = { id: "c", name: "write_file", args: { Path: "/a", Content: quoted } };
    const wrote = JSON.stringify(command("", { cwd: root, toolCall: write }));
    expect(start(PRE, wrote).answer.decision).toBe("deny");
  });

  test("a bridge that hangs is stopped before Antigravity's own limit", () => {
    script("");
    writeFileSync(join(root, BRIDGE), "await Bun.sleep(30_000);");
    expect(start(PRE, event(), { seconds: 1 }).answer.decision).toBe("deny");
  });

  test("a check on a message runs once for it, also when it hangs", () => {
    const ran = join(root, "ran");
    writeFileSync(
      join(root, HOOKS, "guard.ts"),
      `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x"); await Bun.sleep(30_000);`
    );
    const checks = [check({ event: PROMPT, timeout: 1 })];
    writeFileSync(join(root, CHECK_LIST), JSON.stringify(list(...checks)));
    const input = JSON.stringify(beforeModel({ cwd: root, artifactDirectoryPath: root }));
    for (const _call of [1, 2]) {
      expect(start("PreInvocation", input)).toEqual({ code: 0, answer: {} });
    }
    expect(String(readFileSync(ran, "utf-8"))).toBe("x");
  });

  test("without the module that notices a message, calls are still checked", () => {
    script(`console.error("Not this."); process.exit(2);`);
    rmSync(join(root, HOOKS, "antigravity-new-message.ts"));
    expect(start(PRE, event()).answer.reason).toBe("Not this.");
    const input = JSON.stringify(beforeModel({ cwd: root, artifactDirectoryPath: root }));
    expect(start("PreInvocation", input)).toEqual({ code: 0, answer: {} });
  });

  test("Bun is found in the home folder when the path lacks it", () => {
    script(`console.error("found"); process.exit(2);`);
    mkdirSync(join(root, ".bun/bin"), { recursive: true });
    writeFileSync(join(root, ".bun/bin/bun"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(root, ".bun/bin/bun"), 0o755);
    expect(start(PRE, event(), { path: "/usr/bin:/bin" }).answer.reason).toBe("found");
  });
});
