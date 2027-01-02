/**
 * Tests for the writer behind `principal.compose` (mt#6125).
 *
 * No test starts the CLI or reaches a model: the run is an injected fake. The sheets and messages
 * here are made up.
 */
import { describe, expect, test } from "bun:test";
import {
  buildComposeArgv,
  buildComposeInput,
  COMPOSE_LAST_MESSAGES_LIMIT,
  COMPOSE_MODEL,
  COMPOSE_WRITER_SYSTEM_PROMPT,
  type ComposeSheet,
} from "./compose-instructions";
import {
  buildComposeChildEnv,
  COMPOSE_TIMEOUT_MS,
  composeMessage,
  createComposeRunner,
  parseComposeOutput,
  type ComposeChild,
  type ComposeDeps,
  type ComposeLogFields,
  type ComposeRunRequest,
  type ComposeRunResult,
} from "./compose-message";

/**
 * SHA-256 of the writer's system prompt as it was compared in mt#6120, taken from the test's own
 * file of instructions. It is here so that an edit to the text fails a test. If the text is
 * changed on purpose, the new writer has not been compared with anything: say so in the pull
 * request, then update this value.
 */
const TESTED_SYSTEM_PROMPT_SHA256 =
  "371f1ddd84395eccff4a0d1694f6413036cc30d74ed1e5b91ca755c6cebcb351";

const SHEET: ComposeSheet = {
  asked: "Why does the nightly export take two hours?",
  trueNow: "The export now takes 9 minutes. Measured on three runs.",
  decisions: "Kept the old file format, because the importer reads nothing else.",
  needed: "Nothing.",
  problems: "Not checked on the largest account.",
  words: "Index: a lookup table the database keeps beside the data.",
};
const LAST_MESSAGES = "Person: Why does the nightly export take two hours?";
const COMPOSED =
  "The export took two hours because it read every row twice. It now takes 9 minutes.";
const WORK_DIR = "/work/compose-1";
const CHAT = "chat-1";
const API_KEY_NAME = "ANTHROPIC_API_KEY";
const START_MS = 1_800_000_000_000;
const RUN_MS = 12_340;
const MODEL_RUN = "model-the-cli-ran";

function cliJson(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: "result", is_error: false, ...fields });
}

const GOOD_OUTPUT = cliJson({
  result: COMPOSED,
  usage: {
    input_tokens: 700,
    cache_creation_input_tokens: 20,
    cache_read_input_tokens: 3,
    output_tokens: 110,
  },
  modelUsage: { [MODEL_RUN]: { outputTokens: 110 } },
});

function finished(stdout: string, exitCode = 0, stderr = ""): ComposeRunResult {
  return { exitCode, stdout, stderr, stopped: null };
}

interface Harness {
  deps: ComposeDeps;
  requests: ComposeRunRequest[];
  logged: ComposeLogFields[];
  removed: string[];
}

function harness(
  run: (request: ComposeRunRequest) => Promise<ComposeRunResult>,
  env: Record<string, string | undefined> = { PATH: "/bin", HOME: "/home/someone" }
): Harness {
  const requests: ComposeRunRequest[] = [];
  const logged: ComposeLogFields[] = [];
  const removed: string[] = [];
  const times = [START_MS, START_MS + RUN_MS];
  return {
    requests,
    logged,
    removed,
    deps: {
      run: async (request) => {
        requests.push(request);
        return run(request);
      },
      env,
      makeWorkDir: async () => WORK_DIR,
      removeWorkDir: async (dir) => {
        removed.push(dir);
      },
      now: () => times.shift() ?? START_MS + RUN_MS,
      logEvent: (fields) => {
        logged.push(fields);
      },
    },
  };
}

function compose(h: Harness) {
  return composeMessage(
    { sheet: SHEET, lastMessages: LAST_MESSAGES, conversationId: CHAT },
    h.deps
  );
}

describe("the writer's instructions and arguments are the tested ones", () => {
  test("the system prompt is the compared text, byte for byte", () => {
    const digest = new Bun.CryptoHasher("sha256")
      .update(COMPOSE_WRITER_SYSTEM_PROMPT)
      .digest("hex");
    expect(digest).toBe(TESTED_SYSTEM_PROMPT_SHA256);
  });

  test("the arguments are those of the compared call", () => {
    expect(COMPOSE_MODEL).toBe("claude-opus-5-6");
    expect(buildComposeArgv()).toEqual([
      "-p",
      "--model",
      "claude-opus-5-6",
      "--system-prompt",
      COMPOSE_WRITER_SYSTEM_PROMPT,
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--setting-sources",
      "",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
  });

  test("the writer reads the last messages, then the six parts in order", () => {
    const input = buildComposeInput(SHEET, LAST_MESSAGES);
    expect(
      input.startsWith(`--- the last messages ---\n${LAST_MESSAGES}\n\n--- the sheet ---\n`)
    ).toBe(true);
    const positions = [
      `1. What Eugene last asked or wanted, in their words.\n${SHEET.asked}`,
      `2. What is true now (facts, with numbers and links that matter).\n${SHEET.trueNow}`,
      `3. Decisions made for Eugene, each with its reason, and what else was possible.\n${SHEET.decisions}`,
      `4. What is needed from Eugene, with choices.\n${SHEET.needed}`,
      `5. What went wrong, what is not checked, what is still open.\n${SHEET.problems}`,
      `6. Words Eugene may not know, each with a plain explanation.\n${SHEET.words}`,
    ].map((part) => input.indexOf(part));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("only the end of long last messages is passed on", () => {
    const long = `${"a".repeat(COMPOSE_LAST_MESSAGES_LIMIT)}THE-END`;
    const input = buildComposeInput(SHEET, long);
    const passed = input.slice(input.indexOf("\n") + 1, input.indexOf("\n\n--- the sheet ---"));
    expect(passed.length).toBe(COMPOSE_LAST_MESSAGES_LIMIT);
    expect(passed.endsWith("THE-END")).toBe(true);
  });
});

describe("the child's environment", () => {
  test("carries no API key and no other secret of the server", () => {
    const child = buildComposeChildEnv({
      PATH: "/bin",
      HOME: "/home/someone",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-sign-in",
      [API_KEY_NAME]: "metered",
      ANTHROPIC_AUTH_TOKEN: "metered-too",
      ANTHROPIC_BASE_URL: "https://elsewhere.invalid",
      OPENAI_API_KEY: "other",
      DATABASE_URL: "db",
    });
    expect(Object.keys(child).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
  });

  test("is what the run is started with, in an empty directory, with the 45 second limit", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT), {
      PATH: "/bin",
      [API_KEY_NAME]: "metered",
    });
    await compose(h);
    expect(h.requests).toHaveLength(1);
    const request = h.requests[0];
    expect(request?.env).toEqual({ PATH: "/bin" });
    expect(request?.cwd).toBe(WORK_DIR);
    expect(request?.timeoutMs).toBe(45_000);
    expect(COMPOSE_TIMEOUT_MS).toBe(45_000);
    expect(request?.argv).toEqual(buildComposeArgv());
    expect(request?.stdin).toBe(buildComposeInput(SHEET, LAST_MESSAGES));
  });
});

describe("composeMessage", () => {
  test("returns the message with seconds and tokens, and removes the directory", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    const result = await compose(h);
    expect(result).toEqual({
      composed: true,
      message: COMPOSED,
      seconds: 12.3,
      inputTokens: 723,
      outputTokens: 110,
      model: MODEL_RUN,
    });
    expect(h.removed).toEqual([WORK_DIR]);
  });

  test("logs time, chat, result, seconds and tokens, and none of the text", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    await compose(h);
    expect(h.logged).toEqual([
      {
        event: "principal.compose",
        at: new Date(START_MS).toISOString(),
        chat: CHAT,
        result: "composed",
        seconds: 12.3,
        inputTokens: 723,
        outputTokens: 110,
        model: MODEL_RUN,
      },
    ]);
    const line = JSON.stringify(h.logged);
    for (const text of [COMPOSED, LAST_MESSAGES, ...Object.values(SHEET)]) {
      expect(line.includes(text)).toBe(false);
    }
  });

  test("a run that passes the limit is not composed, and is logged", async () => {
    const h = harness(async () => ({ exitCode: null, stdout: "", stderr: "", stopped: "timeout" }));
    const result = await compose(h);
    expect(result).toMatchObject({ composed: false, reason: "timeout" });
    expect(h.logged).toHaveLength(1);
    expect(h.logged[0]).toMatchObject({
      result: "timeout",
      chat: CHAT,
      inputTokens: null,
      outputTokens: null,
    });
    expect(h.removed).toEqual([WORK_DIR]);
  });

  test("a CLI that cannot be started is not composed, and nothing is thrown", async () => {
    const h = harness(async () => {
      throw new Error("ENOENT: no such file");
    });
    const result = await compose(h);
    expect(result).toMatchObject({ composed: false, reason: "could-not-start" });
    expect(h.logged[0]?.result).toBe("could-not-start");
    expect(h.removed).toEqual([WORK_DIR]);
  });

  test("an error the CLI reports is passed on as the reason's detail", async () => {
    const h = harness(async () =>
      finished(cliJson({ is_error: true, result: "Usage limit reached" }), 1)
    );
    const result = await compose(h);
    expect(result).toMatchObject({
      composed: false,
      reason: "cli-failed",
      detail: "Usage limit reached",
    });
  });

  test("tokens and model of a failed run are kept and logged when the CLI reported them", async () => {
    const reported = {
      usage: { input_tokens: 900, cache_read_input_tokens: 50, output_tokens: 4 },
      modelUsage: { [MODEL_RUN]: {} },
    };
    const used = { inputTokens: 950, outputTokens: 4, model: MODEL_RUN };
    const outputs: [string, number, string][] = [
      [cliJson({ ...reported, is_error: true, result: "Overloaded" }), 1, "cli-failed"],
      [cliJson({ ...reported, result: " " }), 0, "empty-message"],
      [cliJson({ ...reported, result: COMPOSED }), 2, "cli-failed"],
    ];
    for (const [stdout, exitCode, reason] of outputs) {
      const h = harness(async () => finished(stdout, exitCode));
      expect(await compose(h)).toMatchObject({ composed: false, reason, ...used });
      expect(h.logged[0]).toMatchObject({ result: reason, ...used });
    }
  });

  test("a failed run that reported nothing has no tokens and no model", async () => {
    const h = harness(async () => finished("", 1, "Not signed in"));
    const nothing = { inputTokens: null, outputTokens: null, model: null };
    expect(await compose(h)).toMatchObject({ composed: false, ...nothing });
    expect(h.logged[0]).toMatchObject(nothing);
  });

  test("a non-zero exit without JSON reports what the CLI wrote to stderr", async () => {
    const h = harness(async () => finished("", 1, "Not signed in\n"));
    const result = await compose(h);
    expect(result).toMatchObject({
      composed: false,
      reason: "cli-failed",
      detail: "Not signed in",
    });
  });

  test("output that is not the expected JSON is not composed", async () => {
    const h = harness(async () => finished("plain text"));
    expect(await compose(h)).toMatchObject({ composed: false, reason: "bad-output" });
  });

  test("an empty answer is not composed", async () => {
    const h = harness(async () => finished(cliJson({ result: "  \n" })));
    expect(await compose(h)).toMatchObject({ composed: false, reason: "empty-message" });
  });

  test("a cancelled call is reported as cancelled", async () => {
    const h = harness(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      stopped: "cancelled",
    }));
    expect(await compose(h)).toMatchObject({ composed: false, reason: "cancelled" });
  });
});

describe("parseComposeOutput", () => {
  test("takes the last entry when the CLI prints a list", () => {
    const stdout = JSON.stringify([
      { type: "system" },
      { type: "result", result: COMPOSED, usage: { input_tokens: 5, output_tokens: 7 } },
    ]);
    expect(parseComposeOutput(stdout)).toEqual({
      isError: false,
      text: COMPOSED,
      inputTokens: 5,
      outputTokens: 7,
      model: null,
    });
  });

  test("counts missing usage as zero and rejects a non-object", () => {
    expect(parseComposeOutput(cliJson({ result: COMPOSED }))).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(parseComposeOutput("[]")).toBeNull();
    expect(parseComposeOutput("3")).toBeNull();
  });
});

/**
 * The run itself, with a made-up process in place of the CLI. The limits are a few milliseconds
 * of real time; nothing is started.
 */
describe("createComposeRunner", () => {
  const REQUEST: ComposeRunRequest = {
    argv: ["-p"],
    stdin: "input",
    env: {},
    cwd: WORK_DIR,
    timeoutMs: 1000,
  };

  function textStream(text: string): ReadableStream<Uint8Array> {
    return new Response(text).body ?? new ReadableStream<Uint8Array>();
  }

  /** A process that never exits and never closes its output, as a hung CLI would. */
  function hangingChild() {
    const kills: string[] = [];
    const child: ComposeChild = {
      exited: new Promise<number>(() => undefined),
      stdout: new ReadableStream<Uint8Array>(),
      stderr: new ReadableStream<Uint8Array>(),
      kill: (signal) => {
        kills.push(signal);
      },
    };
    return { child, kills };
  }

  test("returns exit code and output of a process that ends by itself", async () => {
    const kills: string[] = [];
    const run = createComposeRunner(() => ({
      exited: Promise.resolve(3),
      stdout: textStream("out"),
      stderr: textStream("err"),
      kill: (signal) => {
        kills.push(signal);
      },
    }));
    expect(await run(REQUEST)).toEqual({
      exitCode: 3,
      stdout: "out",
      stderr: "err",
      stopped: null,
    });
    expect(kills).toEqual([]);
  });

  test("passes the request to the spawn", async () => {
    const seen: ComposeRunRequest[] = [];
    const run = createComposeRunner((request) => {
      seen.push(request);
      return {
        exited: Promise.resolve(0),
        stdout: textStream(""),
        stderr: textStream(""),
        kill() {},
      };
    });
    await run(REQUEST);
    expect(seen).toEqual([REQUEST]);
  });

  test("kills a process that never ends at the limit and answers then", async () => {
    const { child, kills } = hangingChild();
    const run = createComposeRunner(() => child);
    const result = await run({ ...REQUEST, timeoutMs: 5 });
    expect(result).toEqual({ exitCode: null, stdout: "", stderr: "", stopped: "timeout" });
    expect(kills).toEqual(["SIGKILL"]);
  });

  test("kills the process when the caller gives up midway, and stops listening", async () => {
    const { child, kills } = hangingChild();
    const controller = new AbortController();
    const run = createComposeRunner(() => {
      // Give up once the process is running.
      queueMicrotask(() => controller.abort());
      return child;
    });
    const result = await run({ ...REQUEST, signal: controller.signal });
    expect(result).toEqual({ exitCode: null, stdout: "", stderr: "", stopped: "cancelled" });
    expect(kills).toEqual(["SIGKILL"]);
  });

  test("a later abort does not kill a process that already ended", async () => {
    const kills: string[] = [];
    const controller = new AbortController();
    const run = createComposeRunner(() => ({
      exited: Promise.resolve(0),
      stdout: textStream("done"),
      stderr: textStream(""),
      kill: (signal) => {
        kills.push(signal);
      },
    }));
    await run({ ...REQUEST, signal: controller.signal });
    controller.abort();
    expect(kills).toEqual([]);
  });

  test("starts nothing when the caller gave up before the start", async () => {
    let spawned = 0;
    const run = createComposeRunner(() => {
      spawned += 1;
      return hangingChild().child;
    });
    const controller = new AbortController();
    controller.abort();
    const result = await run({ ...REQUEST, signal: controller.signal });
    expect(result).toEqual({ exitCode: null, stdout: "", stderr: "", stopped: "cancelled" });
    expect(spawned).toBe(0);
  });
});

describe("lastMessages are checked against visible assistant text (mt#7031)", () => {
  const INVENTED = "Invented answer that never reached the chat.";
  const VISIBLE = "The five downsides, written out in full.";

  test("an invented assistant line is withheld from the writer and named by position", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    h.deps.readVisibleChat = async () => ({ status: "checked", texts: [VISIBLE] });
    const result = await composeMessage(
      {
        sheet: SHEET,
        lastMessages: `Person: Are there any downsides?\nAssistant: ${INVENTED}`,
        conversationId: CHAT,
      },
      h.deps
    );
    expect(result).toMatchObject({
      composed: true,
      lastMessagesCheck: { evidence: "checked", withheldAssistantPositions: [2] },
    });
    expect(h.requests[0]?.stdin).not.toContain(INVENTED);
    expect(JSON.stringify(result)).not.toContain(INVENTED);
    expect(JSON.stringify(h.logged)).not.toContain(INVENTED);
  });

  test("a verified assistant line reaches the writer", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    h.deps.readVisibleChat = async () => ({ status: "checked", texts: [VISIBLE] });
    const result = await composeMessage(
      {
        sheet: SHEET,
        lastMessages: `Assistant: ${VISIBLE}`,
        conversationId: CHAT,
      },
      h.deps
    );
    expect(result).toMatchObject({
      composed: true,
      lastMessagesCheck: { evidence: "checked", withheldAssistantPositions: [] },
    });
    expect(h.requests[0]?.stdin).toContain(VISIBLE);
  });

  test("unavailable evidence withholds assistant lines and is reported separately", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    const result = await composeMessage(
      {
        sheet: SHEET,
        lastMessages: `Assistant: ${VISIBLE}`,
        conversationId: CHAT,
      },
      h.deps
    );
    expect(result).toMatchObject({
      composed: true,
      lastMessagesCheck: { evidence: "unavailable", withheldAssistantPositions: [1] },
    });
    expect(h.requests[0]?.stdin).not.toContain(VISIBLE);
  });

  test("a call with no assistant entry keeps working without a reader", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    const result = await compose(h);
    expect(result).toEqual({
      composed: true,
      message: COMPOSED,
      seconds: 12.3,
      inputTokens: 723,
      outputTokens: 110,
      model: MODEL_RUN,
    });
    expect(h.requests[0]?.stdin).toBe(buildComposeInput(SHEET, LAST_MESSAGES));
  });

  test("an invented Claude-labelled line is withheld from the writer", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    h.deps.readVisibleChat = async () => ({ status: "checked", texts: [VISIBLE] });
    const result = await composeMessage(
      {
        sheet: SHEET,
        lastMessages: `Claude: ${INVENTED}`,
        conversationId: CHAT,
      },
      h.deps
    );
    expect(result).toMatchObject({
      composed: true,
      lastMessagesCheck: { evidence: "checked", withheldAssistantPositions: [1] },
    });
    expect(h.requests[0]?.stdin).not.toContain(INVENTED);
  });

  test("unlabelled lastMessages are withheld from the writer", async () => {
    const h = harness(async () => finished(GOOD_OUTPUT));
    h.deps.readVisibleChat = async () => ({ status: "checked", texts: [VISIBLE] });
    const result = await composeMessage(
      {
        sheet: SHEET,
        lastMessages: INVENTED,
        conversationId: CHAT,
      },
      h.deps
    );
    expect(result.lastMessagesCheck).toEqual({
      evidence: "checked",
      withheldAssistantPositions: [1],
    });
    expect(h.requests[0]?.stdin).not.toContain(INVENTED);
  });
});
