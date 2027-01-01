/* eslint-disable max-lines -- test file covers the full OpenAI tool-loop + forced-pass surface */
import { describe, expect, test, mock } from "bun:test";
import {
  isReasoningModel,
  callOpenAIWithClient,
  buildReadFileEnvelope,
  applyReadFileWindow,
  MAX_READ_FILE_LINES,
  MAX_READ_FILE_CHARS,
  buildListDirectoryEnvelope,
  buildRoundBudgetNotice,
} from "./providers";
import type OpenAI from "openai";
import type { ReviewerToolContext } from "./tools";
import type { ReviewToolCall } from "./output-tools";
import { captureConsoleLogs, findLogEvent } from "./test-helpers/log-capture";
import { createLogger, LogMode, type LogContext } from "./logger";

/**
 * Output-tool literals shared across describe blocks. Module-scoped rather than
 * re-declared per block so custom/no-magic-string-duplication stays quiet and
 * the tool name has one definition to keep in sync with output-tools.ts.
 */
const TOOL_DOC_IMPACT = "submit_documentation_impact";
const TOOL_SPEC_VERIFICATION = "submit_spec_verification";
const EVENT_FORCED_FINDINGS_PASS = "reviewer.forced_findings_pass";
const DOC_IMPACT_KIND_NO_UPDATE = "no-update-needed";

describe("isReasoningModel", () => {
  describe("o-series reasoning models", () => {
    test("accepts o1 variants", () => {
      expect(isReasoningModel("o1")).toBe(true);
      expect(isReasoningModel("o1-mini")).toBe(true);
      expect(isReasoningModel("o1-preview")).toBe(true);
    });

    test("accepts o3 variants", () => {
      expect(isReasoningModel("o3")).toBe(true);
      expect(isReasoningModel("o3-mini")).toBe(true);
    });

    test("accepts o4 variants", () => {
      expect(isReasoningModel("o4")).toBe(true);
      expect(isReasoningModel("o4-mini")).toBe(true);
    });
  });

  describe("gpt-5 family", () => {
    test("accepts plain gpt-5", () => {
      expect(isReasoningModel("gpt-5")).toBe(true);
    });

    test("accepts gpt-5 variants", () => {
      expect(isReasoningModel("gpt-5-turbo")).toBe(true);
      expect(isReasoningModel("gpt-5-mini")).toBe(true);
    });
  });

  describe("non-reasoning models (must return false)", () => {
    test("rejects gpt-4o family", () => {
      expect(isReasoningModel("gpt-4o")).toBe(false);
      expect(isReasoningModel("gpt-4o-mini")).toBe(false);
    });

    test("rejects gpt-4 family", () => {
      expect(isReasoningModel("gpt-4")).toBe(false);
      expect(isReasoningModel("gpt-4-turbo")).toBe(false);
    });

    test("rejects gpt-3.5 family", () => {
      expect(isReasoningModel("gpt-3.5-turbo")).toBe(false);
    });

    test("rejects non-OpenAI-prefixed names", () => {
      expect(isReasoningModel("claude-opus-4")).toBe(false);
      expect(isReasoningModel("gemini-2.5-pro")).toBe(false);
    });
  });

  describe("edge cases", () => {
    test("rejects empty string", () => {
      expect(isReasoningModel("")).toBe(false);
    });

    test("rejects names that start with a letter but not the o-series pattern", () => {
      // "open-mistral" or similar — starts with "o" but not "o<digit>"
      expect(isReasoningModel("open-mistral-7b")).toBe(false);
      expect(isReasoningModel("other-model")).toBe(false);
    });

    test("does not match gpt-5 as a substring of a longer name (boundary check)", () => {
      // "gpt-50-turbo" is hypothetical but a boundary concern
      expect(isReasoningModel("gpt-50")).toBe(false);
      expect(isReasoningModel("gpt-55-turbo")).toBe(false);
    });
  });
});

// ----- Tool result envelopes (mt#1216) -----

describe("buildReadFileEnvelope", () => {
  test("text result becomes ok:true with content + truncated:false", () => {
    expect(buildReadFileEnvelope({ kind: "text", content: "hello\n", truncated: false })).toEqual({
      ok: true,
      content: "hello\n",
      truncated: false,
    });
  });

  test("truncated text result rides as truncated:true, no string-prefix", () => {
    const envelope = buildReadFileEnvelope({
      kind: "text",
      content: "{ partial json",
      truncated: true,
    });
    expect(envelope).toEqual({ ok: true, content: "{ partial json", truncated: true });
    // Regression guard: ensure the content field is not decorated.
    if (envelope.ok) expect(envelope.content).not.toContain("[TRUNCATED]");
  });

  test("binary result surfaces size and a placeholder content string", () => {
    const envelope = buildReadFileEnvelope({ kind: "binary", size: 4096, truncated: false });
    expect(envelope).toEqual({
      ok: true,
      content: "[BINARY FILE: 4096 bytes, not decoded]",
      truncated: false,
      binary: true,
      size: 4096,
    });
  });

  test("binary + truncated: envelope propagates truncated:true and annotates placeholder", () => {
    // Regression guard: a prior revision hardcoded truncated:false on the
    // binary branch. For large binaries GitHub sets truncated:true and the
    // model needs to know the snippet isn't authoritative.
    const envelope = buildReadFileEnvelope({
      kind: "binary",
      size: 2_500_000,
      truncated: true,
    });
    expect(envelope).toEqual({
      ok: true,
      content: "[BINARY FILE: 2500000 bytes, truncated snippet, not decoded]",
      truncated: true,
      binary: true,
      size: 2_500_000,
    });
  });

  test("null (404) becomes ok:false with error:'not_found'", () => {
    // Structural disambiguation — a missing file no longer collides with a
    // file whose content is the literal string "null".
    expect(buildReadFileEnvelope(null)).toEqual({ ok: false, error: "not_found" });
  });
});

describe("read_file windowing (mt#3544)", () => {
  const bigFile = (lines: number): string =>
    Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");

  test("a file under the cap is returned verbatim, with no window and no notice", () => {
    // SC3: the common case must be byte-identical to pre-cap behavior. If this
    // regresses, every ordinary source read silently changes shape.
    const content = bigFile(50);
    const envelope = buildReadFileEnvelope({ kind: "text", content, truncated: false });

    expect(envelope).toEqual({ ok: true, content, truncated: false });
    if (envelope.ok) expect(envelope.content).not.toContain("Showing lines");
  });

  test("a file over the line cap is windowed and says so, with a usable nextOffset", () => {
    const envelope = buildReadFileEnvelope({
      kind: "text",
      content: bigFile(MAX_READ_FILE_LINES + 500),
      truncated: false,
    });

    expect(envelope.ok).toBe(true);
    if (!envelope.ok || !("window" in envelope) || envelope.window === undefined) {
      throw new Error("expected a windowed envelope");
    }
    expect(envelope.window.startLine).toBe(1);
    expect(envelope.window.endLine).toBe(MAX_READ_FILE_LINES);
    expect(envelope.window.totalLines).toBe(MAX_READ_FILE_LINES + 500);
    expect(envelope.window.nextOffset).toBe(MAX_READ_FILE_LINES + 1);
    // The in-band notice is the load-bearing half: a silent truncation lets the
    // model answer confidently from a partial file.
    expect(envelope.content).toContain(`Showing lines 1-${MAX_READ_FILE_LINES}`);
    expect(envelope.content).toContain(`offset=${MAX_READ_FILE_LINES + 1}`);
  });

  test("successive windows reconstruct the file exactly", () => {
    const total = MAX_READ_FILE_LINES + 250;
    const content = bigFile(total);

    const first = applyReadFileWindow(content, 1);
    expect(first.window?.nextOffset).toBe(MAX_READ_FILE_LINES + 1);
    const second = applyReadFileWindow(content, first.window?.nextOffset ?? 1);

    expect(`${first.content}\n${second.content}`).toBe(content);
    expect(second.window?.nextOffset).toBeUndefined();
  });

  test("the char cap fires before the line cap on dense content, without splitting a line", () => {
    // One long line per row: the line count is far under the cap but the byte
    // mass is not — the single-huge-line gap mt#2243 closed for chunked patches.
    const dense = Array.from({ length: 100 }, () => "x".repeat(2000)).join("\n");
    const result = applyReadFileWindow(dense, 1);

    expect(result.window).toBeDefined();
    expect(result.content.length).toBeLessThanOrEqual(MAX_READ_FILE_CHARS);
    // No partial line: every line kept is a whole 2000-char row.
    for (const line of result.content.split("\n")) {
      expect(line.length).toBe(2000);
    }
  });

  test("a single line longer than the char cap is kept rather than dropped", () => {
    // Losing the only line entirely would be worse than showing a prefix of it.
    const oneHugeLine = "y".repeat(MAX_READ_FILE_CHARS + 5000);
    const result = applyReadFileWindow(oneHugeLine, 1);

    expect(result.content.length).toBe(MAX_READ_FILE_CHARS);
    expect(result.window).toBeDefined();
  });

  test("an offset past EOF returns empty content rather than throwing", () => {
    const result = applyReadFileWindow(bigFile(10), 999);

    expect(result.content).toBe("");
    expect(result.window?.totalLines).toBe(10);
    expect(result.window?.nextOffset).toBeUndefined();
  });

  test("a nonsensical offset degrades to reading from the top", () => {
    // The offset is model-supplied; an off-by-one or a zero should read the file,
    // not error out mid-review.
    const content = bigFile(10);
    expect(applyReadFileWindow(content, 0).content).toBe(content);
    expect(applyReadFileWindow(content, -5).content).toBe(content);
  });

  test("the window field is absent, not undefined, when a file fits (PR #2530 R1)", () => {
    // The `window` addition to ReadFileEnvelope must be strictly additive: an
    // under-cap read serializes to exactly the pre-change key set, so anything
    // consuming the envelope's shape sees no difference. Asserting the KEY LIST
    // (not just toEqual) is what pins this — `window: undefined` would serialize
    // away in JSON but still change the object's shape for a Object.keys consumer.
    const envelope = buildReadFileEnvelope({
      kind: "text",
      content: "small file\n",
      truncated: false,
    });

    expect(Object.keys(envelope).sort()).toEqual(["content", "ok", "truncated"]);
    expect("window" in envelope).toBe(false);
  });

  test("a windowed read adds the window key and nothing else", () => {
    const envelope = buildReadFileEnvelope({
      kind: "text",
      content: bigFile(MAX_READ_FILE_LINES + 10),
      truncated: false,
    });

    expect(Object.keys(envelope).sort()).toEqual(["content", "ok", "truncated", "window"]);
  });

  test("binary results are unaffected by windowing", () => {
    const envelope = buildReadFileEnvelope({ kind: "binary", size: 4096, truncated: false });

    expect(envelope).toEqual({
      ok: true,
      content: "[BINARY FILE: 4096 bytes, not decoded]",
      truncated: false,
      binary: true,
      size: 4096,
    });
  });
});

describe("buildListDirectoryEnvelope", () => {
  test("entries become ok:true with the entries array", () => {
    const entries = [
      { name: "index.ts", type: "file" as const },
      { name: "lib", type: "dir" as const },
    ];
    expect(buildListDirectoryEnvelope(entries)).toEqual({ ok: true, entries });
  });

  test("passes through symlink and submodule entry types (mt#1216)", () => {
    const entries = [
      { name: "link", type: "symlink" as const },
      { name: "vendor", type: "submodule" as const },
    ];
    expect(buildListDirectoryEnvelope(entries)).toEqual({ ok: true, entries });
  });

  test("null (404) becomes ok:false with error:'not_found'", () => {
    expect(buildListDirectoryEnvelope(null)).toEqual({ ok: false, error: "not_found" });
  });
});

// ----- callOpenAIWithClient tool-use loop -----
//
// Tests use callOpenAIWithClient (DI-friendly) so we can inject a fake
// OpenAI client without module mocking (no-global-module-mocks rule).

describe("callOpenAIWithClient tool-use loop", () => {
  const MODEL = "gpt-4o";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  /**
   * Extract the tool-message content string from a captured OpenAI request
   * round. Throws on missing or non-string content so test failures surface
   * at the helper boundary rather than as cryptic NPEs downstream.
   */
  function extractToolMessageContent(round: unknown[] | undefined): string {
    if (!round)
      throw new Error("captured round is undefined (fake client returned too few responses?)");
    const toolMsg = (round as Array<{ role: string; content?: unknown }>).find(
      (m) => m.role === "tool"
    );
    if (!toolMsg) throw new Error("no tool message found in captured round");
    if (typeof toolMsg.content !== "string") {
      throw new Error("tool message content is not a string");
    }
    return toolMsg.content;
  }

  /**
   * Build a fake OpenAI client that cycles through the given responses and
   * captures each request's messages so tests can assert on the tool-result
   * content the model would see.
   */
  function makeFakeClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI; capturedMessages: Array<unknown[]> } {
    let callCount = 0;
    const capturedMessages: Array<unknown[]> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: { messages: unknown[] }) => {
            capturedMessages.push([...params.messages]);
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client, capturedMessages };
  }

  test("single-turn: returns text immediately when no tool calls", async () => {
    const { client } = makeFakeClient([
      { choices: [{ message: { content: "review text" } }], usage: makeUsage() },
    ]);
    const result = await callOpenAIWithClient(client, MODEL, "system", "user");
    expect(result.text).toBe("review text");
    expect(result.provider).toBe("openai");
    expect(result.model).toBe(MODEL);
  });

  test("with tools: read_file result is wrapped in a JSON envelope the model sees", async () => {
    const { client, capturedMessages } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_abc",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: "src/foo.ts" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeUsage(200, 30),
      },
      {
        choices: [{ message: { content: "final review" } }],
        usage: makeUsage(300, 60),
      },
    ]);

    const readFileMock = mock(async (_path: string) => ({
      kind: "text" as const,
      content: "file contents here",
      truncated: false,
    }));
    const tools: ReviewerToolContext = {
      readFile: readFileMock,
      listDirectory: mock(async () => null),
    };

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", tools);
    expect(result.text).toBe("final review");
    // mt#1086: tool calls now receive (path, signal?) — assert the path
    // arg only; signal is an internal cancellation plumbing detail.
    expect(readFileMock.mock.calls[0]?.[0]).toBe("src/foo.ts");

    // On the second round the conversation carries the tool result message;
    // parse its content and assert the envelope shape.
    expect(JSON.parse(extractToolMessageContent(capturedMessages[1]))).toEqual({
      ok: true,
      content: "file contents here",
      truncated: false,
    });

    // Tokens are accumulated across rounds.
    expect(result.usage?.promptTokens).toBe(500); // 200 + 300
    expect(result.usage?.completionTokens).toBe(90); // 30 + 60
  });

  test("with tools: list_directory result envelope carries entries array", async () => {
    const { client, capturedMessages } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_dir",
                  type: "function",
                  function: {
                    name: "list_directory",
                    arguments: JSON.stringify({ path: "src" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeUsage(100, 20),
      },
      {
        choices: [{ message: { content: "dir review" } }],
        usage: makeUsage(150, 40),
      },
    ]);

    const entries = [
      { name: "index.ts", type: "file" as const },
      { name: "link", type: "symlink" as const },
    ];
    const listDirectoryMock = mock(async (_path: string) => entries);
    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: listDirectoryMock,
    };

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", tools);
    expect(result.text).toBe("dir review");
    // mt#1086: tool calls now receive (path, signal?) — assert path only.
    expect(listDirectoryMock.mock.calls[0]?.[0]).toBe("src");

    expect(JSON.parse(extractToolMessageContent(capturedMessages[1]))).toEqual({
      ok: true,
      entries,
    });
  });

  test("with tools: not-found envelope for null readFile result", async () => {
    const { client, capturedMessages } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_missing",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: "missing/file.ts" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [{ message: { content: "followup" } }],
        usage: makeUsage(),
      },
    ]);

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    await callOpenAIWithClient(client, MODEL, "system", "user", tools);

    expect(JSON.parse(extractToolMessageContent(capturedMessages[1]))).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  test("with tools: readFile throws → error envelope (not raw string, not thrown)", async () => {
    const { client, capturedMessages } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_fail",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "boom.ts" }) },
                },
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [{ message: { content: "recovered" } }],
        usage: makeUsage(),
      },
    ]);

    const tools: ReviewerToolContext = {
      readFile: mock(async () => {
        throw new Error("network error");
      }),
      listDirectory: mock(async () => null),
    };

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", tools);
    // The loop recovers and continues; final text is from the second round.
    expect(result.text).toBe("recovered");

    // The tool-call result carries an envelope, not a raw `Error: …` string.
    expect(JSON.parse(extractToolMessageContent(capturedMessages[1]))).toEqual({
      ok: false,
      error: "network error",
    });
  });

  test("with tools: unknown tool name → unknown_tool error envelope", async () => {
    const { client, capturedMessages } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_bogus",
                  type: "function",
                  function: { name: "bogus_tool", arguments: JSON.stringify({ path: "x" }) },
                },
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [{ message: { content: "carried on" } }],
        usage: makeUsage(),
      },
    ]);

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    await callOpenAIWithClient(client, MODEL, "system", "user", tools);

    expect(JSON.parse(extractToolMessageContent(capturedMessages[1]))).toEqual({
      ok: false,
      error: "unknown_tool: bogus_tool",
    });
  });

  test("single-turn without tools: uses no tool definitions", async () => {
    let capturedParams: Record<string, unknown> = {};
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            capturedParams = params;
            return {
              choices: [{ message: { content: "plain review" } }],
              usage: makeUsage(),
            };
          },
        },
      },
    } as unknown as OpenAI;

    await callOpenAIWithClient(client, MODEL, "system", "user");
    // No tools parameter should be sent to the API in no-tools mode.
    expect(capturedParams.tools).toBeUndefined();
  });
});

// ----- Token budget and reasoning_effort selection (mt#1232) -----
//
// Verifies that the tools-active path uses a larger token budget and lower
// reasoning effort to prevent reasoning tokens from crowding out tool-call JSON.

describe("callOpenAIWithClient token budget and reasoning_effort (mt#1232)", () => {
  const REASONING_MODEL = "gpt-5";
  const NON_REASONING_MODEL = "gpt-4o";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  function makeSingleCaptureClient(): {
    client: OpenAI;
    capturedParams: () => Record<string, unknown>;
  } {
    let lastParams: Record<string, unknown> = {};
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            lastParams = { ...params };
            return {
              choices: [{ message: { content: "review text", tool_calls: undefined } }],
              usage: makeUsage(),
            };
          },
        },
      },
    } as unknown as OpenAI;
    return { client, capturedParams: () => lastParams };
  }

  test("no-tools path: sends max_completion_tokens:16384 (reasoning model)", async () => {
    const { client, capturedParams } = makeSingleCaptureClient();
    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user");
    expect(capturedParams().max_completion_tokens).toBe(16384);
  });

  test("no-tools path: sends reasoning_effort:'medium' by default (reasoning model)", async () => {
    const { client, capturedParams } = makeSingleCaptureClient();
    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user");
    expect(capturedParams().reasoning_effort).toBe("medium");
  });

  test("no-tools path: does not send reasoning_effort for non-reasoning model", async () => {
    const { client, capturedParams } = makeSingleCaptureClient();
    await callOpenAIWithClient(client, NON_REASONING_MODEL, "system", "user");
    expect(capturedParams().reasoning_effort).toBeUndefined();
  });

  test("no-tools path: max_completion_tokens:16384 even for non-reasoning model", async () => {
    const { client, capturedParams } = makeSingleCaptureClient();
    await callOpenAIWithClient(client, NON_REASONING_MODEL, "system", "user");
    expect(capturedParams().max_completion_tokens).toBe(16384);
  });

  test("tools-active path: sends max_completion_tokens:32768 on first round (reasoning model)", async () => {
    const allCaptured: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            allCaptured.push({ ...params });
            return {
              choices: [{ message: { content: "review text", tool_calls: undefined } }],
              usage: makeUsage(),
            };
          },
        },
      },
    } as unknown as OpenAI;

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user", tools);
    expect(allCaptured[0]?.max_completion_tokens).toBe(32768);
  });

  test("tools-active path: sends reasoning_effort:'low' by default (reasoning model)", async () => {
    const allCaptured: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            allCaptured.push({ ...params });
            return {
              choices: [{ message: { content: "review text", tool_calls: undefined } }],
              usage: makeUsage(),
            };
          },
        },
      },
    } as unknown as OpenAI;

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user", tools);
    expect(allCaptured[0]?.reasoning_effort).toBe("low");
  });

  test("tools-active path: caller-supplied reasoningEffort overrides default 'low'", async () => {
    const allCaptured: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            allCaptured.push({ ...params });
            return {
              choices: [{ message: { content: "review text", tool_calls: undefined } }],
              usage: makeUsage(),
            };
          },
        },
      },
    } as unknown as OpenAI;

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user", tools, {
      reasoningEffort: "high",
    });
    expect(allCaptured[0]?.reasoning_effort).toBe("high");
  });

  test("no-tools path: caller-supplied reasoningEffort overrides default 'medium'", async () => {
    const { client, capturedParams } = makeSingleCaptureClient();
    await callOpenAIWithClient(client, REASONING_MODEL, "system", "user", undefined, {
      reasoningEffort: "low",
    });
    expect(capturedParams().reasoning_effort).toBe("low");
  });
});

// ----- Output tool accumulation (mt#1399) -----
//
// Verifies that output tool calls (submit_finding, conclude_review, etc.) are
// parsed, accumulated, and returned in output.toolCalls — separately from the
// read-only tools (read_file, list_directory) which are executed and NOT added
// to toolCalls.

describe("callOpenAIWithClient output tool accumulation (mt#1399)", () => {
  const MODEL = "gpt-4o";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  const VALID_FINDING_ARGS = JSON.stringify({
    severity: "BLOCKING",
    file: "src/foo.ts",
    line: 42,
    summary: "Missing null check",
    details: "The variable may be null here.",
  });

  const VALID_CONCLUDE_ARGS = JSON.stringify({
    event: "REQUEST_CHANGES",
    summary: "Found blocking issues.",
  });

  function makeOutputToolCall(id: string, name: string, argsJson: string) {
    return {
      id,
      type: "function",
      function: { name, arguments: argsJson },
    };
  }

  function makeFakeClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI } {
    let callCount = 0;
    const client = {
      chat: {
        completions: {
          create: async (_params: { messages: unknown[] }) => {
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client };
  }

  const defaultTools: ReviewerToolContext = {
    readFile: mock(async () => null),
    listDirectory: mock(async () => null),
  };

  test("submit_finding x3 + conclude_review x1 → toolCalls has 4 entries in order", async () => {
    const { client } = makeFakeClient([
      // Round 1: three submit_finding calls
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c2", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c3", "submit_finding", VALID_FINDING_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 2: conclude_review
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c4", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 3: final text response
      {
        choices: [{ message: { content: "review summary" } }],
        usage: makeUsage(),
      },
    ]);

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    expect(result.toolCalls).toHaveLength(4);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[1]?.name).toBe("submit_finding");
    expect(result.toolCalls[2]?.name).toBe("submit_finding");
    expect(result.toolCalls[3]?.name).toBe("conclude_review");
  });

  test("no output tools emitted → toolCalls is empty array (never undefined)", async () => {
    const { client } = makeFakeClient([
      {
        choices: [{ message: { content: "plain text review" } }],
        usage: makeUsage(),
      },
    ]);

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    expect(result.toolCalls).toBeDefined();
    expect(Array.isArray(result.toolCalls)).toBe(true);
    expect(result.toolCalls).toHaveLength(0);
  });

  test("read_file interleaved with submit_finding → toolCalls contains only submit_finding entries", async () => {
    const { client } = makeFakeClient([
      // Round 1: read_file + submit_finding + conclude_review interleaved.
      // conclude_review is included so the post-loop forced pass does not fire
      // (a well-behaved model emits conclude_review as its terminator).
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "rf1",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) },
                },
                makeOutputToolCall("sf1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("cr1", "conclude_review", VALID_CONCLUDE_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 2: final text
      {
        choices: [{ message: { content: "done" } }],
        usage: makeUsage(),
      },
    ]);

    const toolsWithReadFile: ReviewerToolContext = {
      readFile: mock(async () => ({
        kind: "text" as const,
        content: "contents",
        truncated: false,
      })),
      listDirectory: mock(async () => null),
    };

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", toolsWithReadFile);

    // Only submit_finding and conclude_review should be in toolCalls — not read_file.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[1]?.name).toBe("conclude_review");
  });

  test("malformed output tool args → parse error logged, call not added, subsequent valid calls recorded", async () => {
    const MALFORMED_ARGS = JSON.stringify({ severity: "URGENT", file: "src/b.ts", line: 1 });

    const { client } = makeFakeClient([
      // Round 1: malformed submit_finding, then a valid one, then conclude_review.
      // conclude_review is included so the post-loop forced pass does not fire
      // (a well-behaved model emits conclude_review as its terminator).
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("bad1", "submit_finding", MALFORMED_ARGS),
                makeOutputToolCall("good1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("cr1", "conclude_review", VALID_CONCLUDE_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 2: final text
      {
        choices: [{ message: { content: "recovered" } }],
        usage: makeUsage(),
      },
    ]);

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    // Malformed call is NOT in toolCalls; the valid finding and conclude_review are.
    expect(result.toolCalls).toHaveLength(2);
    expect((result.toolCalls[0] as ReviewToolCall).name).toBe("submit_finding");
    expect((result.toolCalls[1] as ReviewToolCall).name).toBe("conclude_review");

    // Loop continues; final text is returned.
    expect(result.text).toBe("recovered");
  });

  test("no-tools path: toolCalls is empty array (never undefined)", async () => {
    const { client } = makeFakeClient([
      {
        choices: [{ message: { content: "no tools" } }],
        usage: makeUsage(),
      },
    ]);

    // Call without tools context — no tool use loop at all.
    const result = await callOpenAIWithClient(client, MODEL, "system", "user");

    expect(result.toolCalls).toBeDefined();
    expect(Array.isArray(result.toolCalls)).toBe(true);
    expect(result.toolCalls).toHaveLength(0);
  });
});

// ----- conclude_review forcing function (mt#2828) -----
//
// Integration coverage for the service-layer forcing function wired into the
// tool-use loop (conclude-review-guard.ts's evaluateConcludeReviewCall). Unit
// coverage for the pure decision function itself lives in
// conclude-review-guard.test.ts; these tests verify the actual in-loop
// behavior: a rejected call returns a corrective tool-result error instead of
// being accumulated, the model can self-correct within the SAME review, and
// the bound-exhausted case falls through to let the mt#2685 recovery pass
// backstop it. Model responses here are simulated fixtures run through the
// exact same production code path (`callOpenAIWithClient`) that
// `review-worker.ts` / `review-finalize.ts` call in production — this is the
// mt#2828 spec's "simulated model-response fixture through the finalize path"
// execution evidence.

describe("callOpenAIWithClient conclude_review forcing function (mt#2828)", () => {
  const MODEL = "gpt-5";
  const REJECTED_EVENT = "reviewer.conclude_review_rejected_zero_findings";
  const BOUND_EXHAUSTED_EVENT = "reviewer.conclude_review_zero_findings_bound_exhausted";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  const VALID_FINDING_ARGS = JSON.stringify({
    severity: "BLOCKING",
    file: "src/foo.ts",
    line: 10,
    summary: "Null deref",
    details: "May crash at runtime.",
  });

  const REQUEST_CHANGES_ARGS = JSON.stringify({
    event: "REQUEST_CHANGES",
    summary: "Blocking issues found in this round.",
  });

  const APPROVE_ARGS = JSON.stringify({
    event: "APPROVE",
    summary: "Nothing to flag this round.",
  });

  function makeOutputToolCall(id: string, name: string, argsJson: string) {
    return {
      id,
      type: "function",
      function: { name, arguments: argsJson },
    };
  }

  function makeFakeClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI } {
    let callCount = 0;
    const client = {
      chat: {
        completions: {
          create: async (_params: { messages: unknown[] }) => {
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client };
  }

  const defaultTools: ReviewerToolContext = {
    readFile: mock(async () => null),
    listDirectory: mock(async () => null),
  };

  test("rejects REQUEST_CHANGES with zero findings, model self-corrects on retry, call accepted", async () => {
    const { client } = makeFakeClient([
      // Round 1: an incoherent conclude_review (REQUEST_CHANGES, zero
      // findings so far) — nothing else. The unrelated post-loop forced
      // doc-impact pass also fires here (no submit_documentation_impact call
      // in this fixture); it fails against the fake client's exhausted
      // response queue and is swallowed, same as the sibling "output tool
      // accumulation" tests above that don't stage a doc-impact response.
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("cr1", "conclude_review", REQUEST_CHANGES_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 2: model self-corrects — submits the BLOCKING finding it
      // described in prose, then re-calls conclude_review.
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("sf1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("cr2", "conclude_review", REQUEST_CHANGES_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 3: model exits.
      {
        choices: [{ message: { content: "done" } }],
        usage: makeUsage(),
      },
    ]);

    const { logs, restore } = captureConsoleLogs();
    let result: Awaited<ReturnType<typeof callOpenAIWithClient>>;
    try {
      result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);
    } finally {
      restore();
    }

    // The rejected conclude_review call was NOT accumulated; the retried one was.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[1]?.name).toBe("conclude_review");

    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 1, boundExhausted: false });

    const rejectedEvent = findLogEvent(logs, REJECTED_EVENT);
    expect(rejectedEvent).not.toBeNull();
    expect(rejectedEvent?.["rejectionCount"]).toBe(1);
    expect(findLogEvent(logs, BOUND_EXHAUSTED_EVENT)).toBeNull();
  });

  test("bound exhausted: 3rd incoherent REQUEST_CHANGES call is accepted with zero findings", async () => {
    const requestChangesRound = () => ({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [makeOutputToolCall("cr", "conclude_review", REQUEST_CHANGES_ARGS)],
          },
        },
      ],
      usage: makeUsage(),
    });

    const { client } = makeFakeClient([
      requestChangesRound(), // rejected (rejectionCount 1)
      requestChangesRound(), // rejected (rejectionCount 2, the default bound)
      requestChangesRound(), // bound exhausted — accepted with zero findings
      // The accepted conclude_review call doesn't itself stop the tool-use
      // loop — the model still needs to exit voluntarily (or hit the round
      // cap) on a subsequent round.
      { choices: [{ message: { content: "done" } }], usage: makeUsage() },
    ]);

    const { logs, restore } = captureConsoleLogs();
    let result: Awaited<ReturnType<typeof callOpenAIWithClient>>;
    try {
      result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);
    } finally {
      restore();
    }

    // The 3rd call was accepted (incoherent — zero BLOCKING findings) so the
    // mt#2685 recovery pass is the backstop for it downstream.
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe("conclude_review");
    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 2, boundExhausted: true });

    const rejectionEvents = logs
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e !== null && e["event"] === REJECTED_EVENT);
    expect(rejectionEvents).toHaveLength(2);

    expect(findLogEvent(logs, BOUND_EXHAUSTED_EVENT)).not.toBeNull();
  });

  test("regression: APPROVE with zero findings is never rejected", async () => {
    const { client } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("cr1", "conclude_review", APPROVE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      { choices: [{ message: { content: "done" } }], usage: makeUsage() },
    ]);

    const { logs, restore } = captureConsoleLogs();
    let result: Awaited<ReturnType<typeof callOpenAIWithClient>>;
    try {
      result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);
    } finally {
      restore();
    }

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe("conclude_review");
    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 0, boundExhausted: false });
    expect(findLogEvent(logs, REJECTED_EVENT)).toBeNull();
  });
});

// ----- conclude_review post-loop forced pass (mt#1450 / mt#1471) -----
//
// mt#1450 introduced an in-loop conclude_review reminder gated on
// `!isLastRound`. Live re-verification on 2026-04-30 showed the reminder
// fired only 1/15 times because the dominant production failure mode was
// the loop exhausting its round budget on read_file calls and exiting via
// round 9's forced text-only response — at which point the in-loop trigger
// could not fire.
//
// mt#1471 replaces the in-loop reminder with a single post-loop forced
// conclude_review pass that uses `tool_choice` to constrain the model to
// emit conclude_review. The pass is decoupled from the loop's round budget,
// fires on any exit path that ended with output tool calls but no
// conclude_review, and does not retry. Composition-side severity-derived
// event recovery (mt#1413) remains the safety net if the forced pass fails
// to produce a parseable conclude_review.

describe("callOpenAIWithClient conclude_review post-loop forced pass (mt#1471)", () => {
  const MODEL = "gpt-5";
  const CONCLUDE_REVIEW_REMINDER_EVENT = "reviewer.conclude_review_reminder";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  const VALID_FINDING_ARGS = JSON.stringify({
    severity: "BLOCKING",
    file: "src/foo.ts",
    line: 10,
    summary: "Null deref",
    details: "May crash at runtime.",
  });

  const VALID_CONCLUDE_ARGS = JSON.stringify({
    event: "REQUEST_CHANGES",
    summary: "Found blocking issues.",
  });

  const GATE_BRANCH_NO_CONCLUDE = "emitted_no_conclude";

  const VALID_DOC_IMPACT_ARGS = JSON.stringify({
    kind: DOC_IMPACT_KIND_NO_UPDATE,
    evidence: "Internal refactor, no docs affected.",
  });

  function makeOutputToolCall(id: string, name: string, argsJson: string) {
    return {
      id,
      type: "function",
      function: { name, arguments: argsJson },
    };
  }

  function docImpactForcedResponse() {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [makeOutputToolCall("di1", TOOL_DOC_IMPACT, VALID_DOC_IMPACT_ARGS)],
          },
        },
      ],
      usage: makeUsage(),
    };
  }

  /** Build a fake OpenAI client that cycles responses and captures requests. */
  function makeFakeClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI; capturedParams: Array<Record<string, unknown>> } {
    let callCount = 0;
    const capturedParams: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            capturedParams.push({ ...params });
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client, capturedParams };
  }

  const defaultTools: ReviewerToolContext = {
    readFile: mock(async () => null),
    listDirectory: mock(async () => null),
  };

  /**
   * Capture log lines emitted by the reviewer-local winston logger during
   * `fn`, parse each line as JSON, and pass the resulting events array to the
   * caller. Lines that fail JSON.parse are silently skipped.
   */
  async function withCapturedLogs<T>(
    fn: (events: unknown[]) => Promise<T>
  ): Promise<{ events: unknown[]; result: T }> {
    const events: unknown[] = [];
    const { logs, restore } = captureConsoleLogs();
    try {
      const result = await fn(events);
      for (const line of logs) {
        try {
          events.push(JSON.parse(line));
        } catch {
          // Non-JSON line — skip (consistent with prior behavior).
        }
      }
      return { events, result };
    } finally {
      restore();
    }
  }

  test("emits conclude_review via post-loop forced pass when model exits early without it", async () => {
    const { client } = makeFakeClient([
      // Round 0: 3 submit_finding calls
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c2", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c3", "submit_finding", VALID_FINDING_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: model emits no tool calls — loop exits early without conclude_review
      {
        choices: [{ message: { content: "Done reviewing.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c4", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // All 5 tool calls (3 findings + 1 doc_impact + 1 conclude_review) end up in output.
    expect(result.toolCalls).toHaveLength(5);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[4]?.name).toBe("conclude_review");

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["provider"]).toBe("openai");
    expect(log["reminder_count"]).toBe(1);
    expect(log["finally_emitted"]).toBe(true);
    expect(log["fired_at_turn"]).toBe(2); // fired after 2 main-loop rounds (the forced pass itself is the 3rd API call)
  });

  test("post-loop forced pass uses tool_choice constrained to conclude_review", async () => {
    const { client, capturedParams } = makeFakeClient([
      // Round 0: 1 finding
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // Four API calls: 2 main-loop rounds + 1 doc-impact forced + 1 conclude forced.
    expect(capturedParams).toHaveLength(4);

    const forcedCallParams = capturedParams[3];
    expect(forcedCallParams).toBeDefined();

    // The conclude forced call constrains tool_choice to conclude_review.
    expect(forcedCallParams?.tool_choice).toEqual({
      type: "function",
      function: { name: "conclude_review" },
    });

    // mt#2722: the forced pass now passes the FULL tools array (was a single-
    // tool [conclude_review] substitution) so the cached prefix is preserved;
    // tool_choice above still pins conclude_review regardless of array width.
    const forcedTools = forcedCallParams?.tools as Array<{ function: { name: string } }>;
    expect(Array.isArray(forcedTools)).toBe(true);
    expect(forcedTools.length).toBeGreaterThan(1);
    expect(forcedTools.some((t) => t.function.name === "conclude_review")).toBe(true);

    // The doc-impact forced call (index 2) constrains to submit_documentation_impact.
    const docImpactCallParams = capturedParams[2];
    expect(docImpactCallParams?.tool_choice).toEqual({
      type: "function",
      function: { name: TOOL_DOC_IMPACT },
    });

    // The conclude forced call's messages include the user reminder as the last message.
    const forcedMessages = forcedCallParams?.messages as Array<{
      role: string;
      content: string;
    }>;
    const lastMessage = forcedMessages[forcedMessages.length - 1];
    expect(lastMessage?.role).toBe("user");
    expect(typeof lastMessage?.content).toBe("string");
    expect(lastMessage?.content).toContain("conclude_review");
  });

  test("post-loop forced pass: log finally_emitted:false when model returns no conclude_review", async () => {
    const { client } = makeFakeClient([
      // Round 0: 2 findings
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c2", "submit_finding", VALID_FINDING_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit
      {
        choices: [{ message: { content: "All done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      // Post-loop forced pass: model returns no tool calls (rare under
      // tool_choice constraint, but defensive)
      {
        choices: [{ message: { content: "Refused.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // 2 findings + 1 doc_impact; no conclude_review was emitted.
    expect(result.toolCalls).toHaveLength(3);
    expect(result.toolCalls.filter((tc) => tc.name === "submit_finding")).toHaveLength(2);
    expect(result.toolCalls.filter((tc) => tc.name === TOOL_DOC_IMPACT)).toHaveLength(1);

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    // Single forced-pass log with finally_emitted: false (no retries in new design).
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["reminder_count"]).toBe(1);
    expect(log["finally_emitted"]).toBe(false);
  });

  test("post-loop forced pass: log finally_emitted:false when conclude_review args are malformed", async () => {
    const MALFORMED_CONCLUDE_ARGS = JSON.stringify({ event: "INVALID_EVENT", summary: "x" });

    const { client } = makeFakeClient([
      // Round 0: 1 finding
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      // Post-loop forced pass: returns conclude_review with malformed args
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", MALFORMED_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // 1 finding + 1 doc_impact; malformed conclude_review is NOT appended.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["finally_emitted"]).toBe(false);
  });

  test("no forced pass when model emits conclude_review proactively in main loop", async () => {
    const { client, capturedParams } = makeFakeClient([
      // Round 0: 3 findings + conclude_review all in one turn
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c2", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c3", "submit_finding", VALID_FINDING_ARGS),
                makeOutputToolCall("c4", "conclude_review", VALID_CONCLUDE_ARGS),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: final text after conclude_review
      {
        choices: [{ message: { content: "Review done." } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115 — no doc-impact in main loop
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    expect(result.toolCalls).toHaveLength(5);
    expect(result.toolCalls[3]?.name).toBe("conclude_review");
    expect(result.toolCalls[4]?.name).toBe(TOOL_DOC_IMPACT);

    // 2 main-loop calls + 1 doc-impact forced pass; no conclude forced pass.
    expect(capturedParams).toHaveLength(3);

    // No conclude_review reminder logs (it was emitted proactively).
    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(0);
  });

  test("forced pass fires (emitted_nothing branch) when no main-loop output tools (mt#1639 + mt#2115)", async () => {
    // Main-loop emitted nothing; gate_branch uses mainLoopOutputCount snapshot.
    const { client, capturedParams } = makeFakeClient([
      // Round 0: read_file call (no output tools)
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "rf1",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) },
                },
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit, no output tools were used
      {
        choices: [{ message: { content: "Nothing to review.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall(
                  "cr1",
                  "conclude_review",
                  JSON.stringify({ event: "COMMENT", summary: "No issues found." })
                ),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const tools: ReviewerToolContext = {
      readFile: mock(async () => ({ kind: "text" as const, content: "x", truncated: false })),
      listDirectory: mock(async () => null),
    };

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    // doc_impact + conclude_review emitted by forced passes.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]?.name).toBe(TOOL_DOC_IMPACT);
    expect(result.toolCalls[1]?.name).toBe("conclude_review");

    // 4 API calls total: 2 main-loop + 1 doc-impact forced + 1 conclude forced.
    expect(capturedParams).toHaveLength(4);

    // The conclude forced call constrains tool_choice to conclude_review.
    const forcedCallParams = capturedParams[3];
    expect(forcedCallParams?.tool_choice).toEqual({
      type: "function",
      function: { name: "conclude_review" },
    });

    // mt#2722: forced pass now passes the FULL tools array (was conclude_review-
    // only) to preserve the cached prefix; tool_choice above still pins it.
    const forcedTools = forcedCallParams?.tools as Array<{ function: { name: string } }>;
    expect(Array.isArray(forcedTools)).toBe(true);
    expect(forcedTools.length).toBeGreaterThan(1);
    expect(forcedTools.some((t) => t.function.name === "conclude_review")).toBe(true);

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    // gate_branch uses mainLoopOutputCount snapshot — main loop emitted nothing.
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["finally_emitted"]).toBe(true);
    expect(log["gate_branch"]).toBe("emitted_nothing");
    expect(log["reminder_count"]).toBe(1);
    expect(log["fired_at_turn"]).toBe(2);
  });

  test("post-loop forced pass fires when main loop exhausts MAX_TOOL_ROUNDS without conclude_review (production failure mode)", async () => {
    // Reproduces the dominant production failure mode that mt#1450's in-loop
    // reminder did not handle: the model keeps making tool calls (mostly
    // failing read_file probes) for all 10 main-loop rounds, never exiting
    // voluntarily and never emitting conclude_review. On round 9 the loop
    // forces text-only mode, the model returns text, and the loop ends.
    //
    // The new post-loop forced pass MUST fire here because the gate is
    // (!hasConcludeReview && hasEmittedOutputCalls), independent of how the
    // loop ended.

    // Build 10 main-loop responses: each round emits a read_file call
    // (rounds 1-3, 5-6, 8) or a submit_finding (rounds 0, 4, 7 — to ensure
    // accumulatedToolCalls.length > 0). Round 9 has no tools passed by the
    // implementation, so the model can't emit tool calls — return text-only.
    const mainLoopResponses = [];
    for (let i = 0; i < 9; i++) {
      // Mix in submit_findings on a few rounds so hasEmittedOutputCalls=true.
      if (i === 0 || i === 4 || i === 7) {
        mainLoopResponses.push({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [makeOutputToolCall(`sf${i}`, "submit_finding", VALID_FINDING_ARGS)],
              },
            },
          ],
          usage: makeUsage(),
        });
      } else {
        mainLoopResponses.push({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `rf${i}`,
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: `src/path${i}.ts` }),
                    },
                  },
                ],
              },
            },
          ],
          usage: makeUsage(),
        });
      }
    }

    // Round 9 (the last round): tools NOT passed by the implementation.
    // The fake just returns text; the production loop can't emit tool calls
    // because tool_choice is omitted on the last round.
    mainLoopResponses.push({
      choices: [{ message: { content: "Done.", tool_calls: undefined } }],
      usage: makeUsage(),
    });

    mainLoopResponses.push(docImpactForcedResponse()); // mt#2115
    mainLoopResponses.push({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [makeOutputToolCall("cr", "conclude_review", VALID_CONCLUDE_ARGS)],
          },
        },
      ],
      usage: makeUsage(),
    });

    const { client, capturedParams } = makeFakeClient(mainLoopResponses);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // 12 API calls total: 10 main-loop + 1 doc-impact forced + 1 conclude forced.
    expect(capturedParams).toHaveLength(12);

    // 3 findings + 1 doc_impact + 1 conclude_review.
    expect(result.toolCalls).toHaveLength(5);
    expect(result.toolCalls.filter((tc) => tc.name === "submit_finding")).toHaveLength(3);
    expect(result.toolCalls[4]?.name).toBe("conclude_review");

    // Forced-pass reminder log present and finally_emitted:true.
    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["finally_emitted"]).toBe(true);
    expect(log["fired_at_turn"]).toBe(10); // all 10 main-loop rounds were used

    // Sanity: round 9 was the last main-loop call. Inspect the params: tools
    // should have been omitted on that round (forced text-only mode).
    const round9Params = capturedParams[9];
    expect(round9Params?.tools).toBeUndefined();
    expect(round9Params?.tool_choice).toBeUndefined();
  });

  test("forced-pass conclude_review emits reviewer.output_tool_call log for observability parity", async () => {
    // Regression guard for the PR #915 round-1 blocking finding: the forced
    // path must emit the same `reviewer.output_tool_call` log shape as the
    // main loop so downstream metrics see the conclude_review emission.
    const { client } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(),
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    const outputToolCallLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === "reviewer.output_tool_call"
    );
    // At least one of each expected tool type was logged.
    const byTool = (tool: string) =>
      outputToolCallLogs.filter((e) => (e as Record<string, unknown>)["tool"] === tool);
    expect(byTool("submit_finding").length).toBeGreaterThanOrEqual(1);
    expect(byTool(TOOL_DOC_IMPACT).length).toBeGreaterThanOrEqual(1);
    expect(byTool("conclude_review").length).toBeGreaterThanOrEqual(1);
  });

  test("empty exit content from a non-last round prefers earlier non-empty assistant text (PR #915 R2)", async () => {
    // Regression guard for the PR #915 round-2 blocking finding: when the exit
    // turn has empty content but an earlier round produced narrative text,
    // surface that earlier text instead of the [TOOL CAP REACHED] sentinel
    // (which falsely implies budget exhaustion that didn't happen).
    const { client } = makeFakeClient([
      // Round 0: model emits narrative text alongside tool calls
      {
        choices: [
          {
            message: {
              content: "Reviewing the diff for null-safety issues.",
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit content; not the last round
      {
        choices: [{ message: { content: "", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      // Post-loop forced pass: emits conclude_review.
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // Should surface the earlier round's narrative text — not empty, not
    // [TOOL CAP REACHED] (the cap wasn't actually hit).
    expect(result.text).toBe("Reviewing the diff for null-safety issues.");
    expect(result.text).not.toContain("[TOOL CAP REACHED]");
  });

  test("empty exit on non-last round with no prior assistant text falls back to neutral notice, not TOOL CAP REACHED", async () => {
    // When NO earlier round had non-empty content either, a non-last-round
    // empty exit must use the neutral "[REVIEWER NOTE] No final summary
    // provided." message rather than the [TOOL CAP REACHED] sentinel —
    // saying "tool cap reached" when the cap wasn't hit is a UX lie.
    const { client } = makeFakeClient([
      // Round 0: tool call only, no narrative text
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty content, not last round
      {
        choices: [{ message: { content: "", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      // Post-loop forced pass: emits conclude_review
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    expect(result.text).toBe("[REVIEWER NOTE] No final summary provided.");
    expect(result.text).not.toContain("[TOOL CAP REACHED]");
  });

  test("post-loop forced pass uses shallow-copied messages, does not mutate the caller's array", async () => {
    // Regression guard for the PR #915 round-2 NB: forceConcludeReview should
    // not append the exit turn or the user reminder onto the parent `messages`
    // array, since that's shared with the main loop. We assert by counting
    // messages on the captured forced-call params vs the messages still in
    // the main loop's array (the main loop doesn't reuse `messages` after
    // the forced pass, but the no-mutation invariant prevents future bugs).
    const { client, capturedParams } = makeFakeClient([
      // Round 0: 1 finding
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: empty exit
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(), // mt#2115
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    expect(capturedParams).toHaveLength(4);

    const round1Messages = capturedParams[1]?.messages as unknown[];
    const forcedMessages = capturedParams[3]?.messages as unknown[];

    // The forced call's messages array must be longer than the prior round's
    // (it has the exit turn + the reminder appended), AND the prior round's
    // captured messages must not retroactively include those — the messages
    // were snapshotted (the fake client did `[...params.messages]` at the
    // time of each call) so mutation would only show up if both arrays were
    // the same reference. The forced call appends 2 entries (exitMessage +
    // user reminder).
    expect(forcedMessages.length).toBeGreaterThan(round1Messages.length);
    const lastForcedMessage = forcedMessages[forcedMessages.length - 1] as {
      role: string;
      content: string;
    };
    expect(lastForcedMessage.role).toBe("user");
    expect(lastForcedMessage.content).toContain("conclude_review");
  });

  test("post-loop forced reminder log includes mode:'post_loop_forced' for downstream segmentation", async () => {
    // Regression guard for the PR #915 round-2 NB: include a `mode` field on
    // the reminder log so consumers can distinguish the forced-pass path from
    // any future reminder modes without losing parity with prior multi-
    // reminder tracking.
    const { client } = makeFakeClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      docImpactForcedResponse(),
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    expect((reminderLogs[0] as Record<string, unknown>)["mode"]).toBe("post_loop_forced");
  });

  // ----- mt#1639: gate_branch discriminator tests -----

  test("mt#1639 + mt#2115: gate_branch:'emitted_nothing' preserved when main loop produces zero output calls", async () => {
    // gate_branch uses mainLoopOutputCount snapshot, not post-forced-pass count.
    const { client } = makeFakeClient([
      // Round 0: exits immediately with no tool calls at all
      {
        choices: [{ message: { content: "Looks fine.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      // Post-loop forced doc-impact pass (mt#2115)
      docImpactForcedResponse(),
      // Post-loop forced conclude_review pass
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                makeOutputToolCall(
                  "cr1",
                  "conclude_review",
                  JSON.stringify({ event: "COMMENT", summary: "No issues found." })
                ),
              ],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // doc_impact + conclude_review appended from forced passes.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[1]?.name).toBe("conclude_review");

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["gate_branch"]).toBe("emitted_nothing");
    expect(log["finally_emitted"]).toBe(true);
    expect(log["reminder_count"]).toBe(1);
    expect(log["fired_at_turn"]).toBe(1); // 1 main-loop round
  });

  test("mt#1639: audit log includes gate_branch:'emitted_no_conclude' on partial-output path (no regression)", async () => {
    // Unit test for Acceptance Test #2 + #3: mt#1471's existing path
    // (hasEmittedOutputCalls=true && !hasConcludeReview) still fires AND its
    // audit log now carries gate_branch:GATE_BRANCH_NO_CONCLUDE for segmentation.
    const { client } = makeFakeClient([
      // Round 0: 1 finding, no conclude_review
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      // Round 1: model exits without conclude_review
      {
        choices: [{ message: { content: "Done.", tool_calls: undefined } }],
        usage: makeUsage(),
      },
      // Post-loop forced doc-impact pass (mt#2115)
      docImpactForcedResponse(),
      // Post-loop forced conclude pass: emits conclude_review
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("c2", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ]);

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // submit_finding + doc_impact + conclude_review all in toolCalls.
    expect(result.toolCalls).toHaveLength(3);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[2]?.name).toBe("conclude_review");

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    // Discriminator must be emitted_no_conclude on the partial-output path.
    expect(log["gate_branch"]).toBe(GATE_BRANCH_NO_CONCLUDE);
    expect(log["finally_emitted"]).toBe(true);
    expect(log["reminder_count"]).toBe(1);
  });

  test("post-loop forced pass: API-error path logs reminder with finally_emitted:false and error message (PR #915 R3)", async () => {
    // Regression guard for the PR #915 round-3 NB-3: the forced post-loop
    // call wraps `client.chat.completions.create` in a try/catch and logs
    // a reminder event with `finally_emitted: false` plus the error message
    // when the API throws. This test simulates a transport-level error on
    // the third (forced) call and verifies the catch branch's logging.
    let callCount = 0;
    const client = {
      chat: {
        completions: {
          create: async (_params: { messages: unknown[] }) => {
            callCount++;
            if (callCount === 1) {
              return {
                choices: [
                  {
                    message: {
                      content: null,
                      tool_calls: [makeOutputToolCall("c1", "submit_finding", VALID_FINDING_ARGS)],
                    },
                  },
                ],
                usage: makeUsage(),
              };
            }
            if (callCount === 2) {
              return {
                choices: [{ message: { content: "Done.", tool_calls: undefined } }],
                usage: makeUsage(),
              };
            }
            if (callCount === 3) {
              // Third call: doc-impact forced pass (mt#2115)
              return docImpactForcedResponse();
            }
            // Fourth call (conclude forced pass): throw a transport error
            throw new Error("simulated network error on forced call");
          },
        },
      },
    } as unknown as OpenAI;

    const { events, result } = await withCapturedLogs(async () =>
      callOpenAIWithClient(client, MODEL, "system", "user", defaultTools)
    );

    // doc_impact appended; no conclude_review because the forced call threw.
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]?.name).toBe("submit_finding");
    expect(result.toolCalls[1]?.name).toBe(TOOL_DOC_IMPACT);

    const reminderLogs = events.filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as Record<string, unknown>)["event"] === CONCLUDE_REVIEW_REMINDER_EVENT
    );
    expect(reminderLogs).toHaveLength(1);
    const log = reminderLogs[0] as Record<string, unknown>;
    expect(log["finally_emitted"]).toBe(false);
    expect(log["mode"]).toBe("post_loop_forced");
    expect(log["reminder_count"]).toBe(1);
    expect(log["fired_at_turn"]).toBe(2);
    expect(log["error"]).toBe("simulated network error on forced call");
  });
});

// ----- prompt-cache hygiene (mt#2722) -----
//
// Lever 2 of the reviewer cost-reduction umbrella (mt#2718). Two changes:
//   (a) every OpenAI call carries prompt_cache_key + prompt_cache_retention:"24h"
//   (b) the post-loop forced passes no longer swap the tools array to a single
//       tool — they pass the FULL tools array (same as the main loop) so the
//       cached prefix is preserved, while tool_choice still pins the forced tool.
// AT 1 (cache params present), AT 2 (forced passes use the full array + pin).

describe("callOpenAIWithClient prompt-cache hygiene (mt#2722)", () => {
  const MODEL = "gpt-5";
  const KEY_RE = /^reviewer:[0-9a-f]{16}$/;
  // Field/tool-name literals extracted to satisfy no-magic-string-duplication.
  const KEY_FIELD = "prompt_cache_key";
  const RETENTION_FIELD = "prompt_cache_retention";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
    prompt_tokens_details: { cached_tokens: 0 },
  });

  function makeOutputToolCall(id: string, name: string, argsJson: string) {
    return { id, type: "function", function: { name, arguments: argsJson } };
  }

  /** Fake OpenAI client that captures the FULL params object of each request. */
  function makeCaptureClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI; capturedParams: Array<Record<string, unknown>> } {
    let callCount = 0;
    const capturedParams: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            capturedParams.push({ ...params });
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client, capturedParams };
  }

  const defaultTools: ReviewerToolContext = {
    readFile: mock(async () => null),
    listDirectory: mock(async () => null),
  };

  const VALID_CONCLUDE_ARGS = JSON.stringify({
    event: "APPROVE",
    summary: "No blocking issues.",
  });
  const VALID_DOC_IMPACT_ARGS = JSON.stringify({
    kind: DOC_IMPACT_KIND_NO_UPDATE,
    evidence: "Internal change, no docs affected.",
  });

  // Response sequence: round 0 exits with no tool calls (main loop ends
  // immediately), which fires BOTH post-loop forced passes — doc-impact first
  // (mt#2115), then conclude (mt#1471). Captured order:
  //   [0] main-loop round 0, [1] forced doc-impact, [2] forced conclude.
  function forcedPassSequence() {
    return [
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("di1", TOOL_DOC_IMPACT, VALID_DOC_IMPACT_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeOutputToolCall("cr1", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
    ];
  }

  // AT 1 — cache params present on the no-tools (single-turn) path.
  test("AT1: no-tools call carries prompt_cache_key + prompt_cache_retention", async () => {
    const { client, capturedParams } = makeCaptureClient([
      { choices: [{ message: { content: "review text" } }], usage: makeUsage() },
    ]);
    await callOpenAIWithClient(client, MODEL, "system prompt A", "user");
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]?.[KEY_FIELD]).toMatch(KEY_RE);
    expect(capturedParams[0]?.[RETENTION_FIELD]).toBe("24h");
  });

  // AT 1 — cache params present on EVERY call of a tools-active review,
  // including both forced passes.
  test("AT1: every call in a tools-active review carries the cache params", async () => {
    const { client, capturedParams } = makeCaptureClient(forcedPassSequence());
    await callOpenAIWithClient(client, MODEL, "system prompt B", "user", defaultTools);
    expect(capturedParams).toHaveLength(3);
    for (const params of capturedParams) {
      expect(params[KEY_FIELD]).toMatch(KEY_RE);
      expect(params[RETENTION_FIELD]).toBe("24h");
    }
    // The whole review shares ONE cache key (main loop + both forced passes).
    const keys = new Set(capturedParams.map((p) => p[KEY_FIELD]));
    expect(keys.size).toBe(1);
  });

  // AT 2 — forced passes use the FULL tools array (no substitution) and pin the
  // forced tool via tool_choice.
  test("AT2: forced passes pass the full tools array (same as main loop) + pin tool_choice", async () => {
    const { client, capturedParams } = makeCaptureClient(forcedPassSequence());
    await callOpenAIWithClient(client, MODEL, "system prompt C", "user", defaultTools);
    expect(capturedParams).toHaveLength(3);

    const mainLoopTools = capturedParams[0]?.["tools"] as Array<{ function: { name: string } }>;
    const docImpactParams = capturedParams[1];
    const concludeParams = capturedParams[2];
    const docImpactTools = docImpactParams?.["tools"] as Array<{ function: { name: string } }>;
    const concludeTools = concludeParams?.["tools"] as Array<{ function: { name: string } }>;

    // Main loop offers the full multi-tool array.
    expect(mainLoopTools.length).toBeGreaterThan(1);

    // Forced passes pass the SAME full array (not a single-tool substitution):
    // same length as the main loop, and > 1.
    expect(docImpactTools.length).toBe(mainLoopTools.length);
    expect(concludeTools.length).toBe(mainLoopTools.length);
    expect(docImpactTools.length).toBeGreaterThan(1);

    // The forced tool is present in the widened array...
    expect(docImpactTools.some((t) => t.function.name === TOOL_DOC_IMPACT)).toBe(true);
    expect(concludeTools.some((t) => t.function.name === "conclude_review")).toBe(true);

    // ...and tool_choice still pins exactly that tool.
    expect(docImpactParams?.["tool_choice"]).toEqual({
      type: "function",
      function: { name: TOOL_DOC_IMPACT },
    });
    expect(concludeParams?.["tool_choice"]).toEqual({
      type: "function",
      function: { name: "conclude_review" },
    });
  });

  // Key derivation: stable for identical systemPrompt, distinct for different
  // systemPrompt (the cache-prefix variant discriminator).
  test("cache key is stable per systemPrompt and differs across variants", async () => {
    const run = async (systemPrompt: string) => {
      const { client, capturedParams } = makeCaptureClient([
        { choices: [{ message: { content: "t" } }], usage: makeUsage() },
      ]);
      await callOpenAIWithClient(client, MODEL, systemPrompt, "user");
      return capturedParams[0]?.[KEY_FIELD];
    };
    const a1 = await run("variant one");
    const a2 = await run("variant one");
    const b = await run("variant two — different tier/principles");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });
});

describe("callOpenAIWithClient per-round budget counter (mt#3547)", () => {
  const MODEL = "gpt-5";
  const BUDGET_PREFIX = "[TOOL BUDGET]";

  const makeUsage = (prompt = 100, completion = 50) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    completion_tokens_details: { reasoning_tokens: 0 },
    prompt_tokens_details: { cached_tokens: 0 },
  });

  function makeToolCall(id: string, name: string, argsJson: string) {
    return { id, type: "function", function: { name, arguments: argsJson } };
  }

  const VALID_CONCLUDE_ARGS = JSON.stringify({
    event: "APPROVE",
    summary: "No blocking issues.",
  });
  const VALID_DOC_IMPACT_ARGS = JSON.stringify({
    kind: DOC_IMPACT_KIND_NO_UPDATE,
    evidence: "Internal change, no docs affected.",
  });

  /** Fake client capturing each request's messages array (deep-copied). */
  function makeCaptureClient(
    responses: Array<{
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[] } }>;
      usage?: ReturnType<typeof makeUsage>;
    }>
  ): { client: OpenAI; capturedMessages: Array<Array<Record<string, unknown>>> } {
    let callCount = 0;
    const capturedMessages: Array<Array<Record<string, unknown>>> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>) => {
            // Deep copy: the production loop mutates the same array in place by
            // pushing, so a shallow capture would show every call holding the
            // final state and the append-only assertion below would pass
            // vacuously.
            capturedMessages.push(
              JSON.parse(JSON.stringify(params["messages"])) as Array<Record<string, unknown>>
            );
            return responses[callCount++];
          },
        },
      },
    } as unknown as OpenAI;
    return { client, capturedMessages };
  }

  const defaultTools: ReviewerToolContext = {
    readFile: mock(async () => ({
      kind: "text" as const,
      content: "file contents",
      truncated: false,
    })),
    listDirectory: mock(async () => null),
  };

  /** A main-loop round that calls read_file once. */
  function readFileRound(i: number) {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              makeToolCall(`rf${i}`, "read_file", JSON.stringify({ path: `src/f${i}.ts` })),
            ],
          },
        },
      ],
      usage: makeUsage(),
    };
  }

  function docImpactForced() {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [makeToolCall("di", TOOL_DOC_IMPACT, VALID_DOC_IMPACT_ARGS)],
          },
        },
      ],
      usage: makeUsage(),
    };
  }

  function concludeForced() {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [makeToolCall("cr", "conclude_review", VALID_CONCLUDE_ARGS)],
          },
        },
      ],
      usage: makeUsage(),
    };
  }

  // --- buildRoundBudgetNotice unit coverage -------------------------------

  test("reports remaining TOOL-CAPABLE rounds, which is one fewer than the raw cap", () => {
    // Round index 0 done => 1 of 10 rounds used. Nine rounds remain in raw
    // terms, but the last passes no tools, so only 8 can carry a tool call.
    const notice = buildRoundBudgetNotice(0, 10);
    expect(notice).toContain("Round 1 of 10 complete");
    expect(notice).toContain("8 tool-capable round(s) remain");
  });

  test("switches to wrap-up guidance with two tool-capable rounds left", () => {
    const notice = buildRoundBudgetNotice(6, 10);
    expect(notice).toContain("2 tool-capable round(s) remain");
    expect(notice).toContain("Stop opening new lines of investigation");
    expect(notice).toContain("conclude_review");
  });

  test("warns explicitly on the final tool-capable round that nothing later is captured", () => {
    const notice = buildRoundBudgetNotice(8, 10);
    expect(notice).toContain("0 tool-capable round(s) remain");
    expect(notice).toContain("LAST round that could emit tool calls");
  });

  test("never reports a negative remaining count", () => {
    expect(buildRoundBudgetNotice(20, 10)).toContain("0 tool-capable round(s) remain");
  });

  // --- Loop integration ---------------------------------------------------

  test("appends the budget notice after each round's tool results", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      readFileRound(0),
      readFileRound(1),
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      docImpactForced(),
      concludeForced(),
    ]);

    await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    // Round 1's request must end with the notice emitted after round 0.
    const round1 = capturedMessages[1] ?? [];
    const lastOfRound1 = round1[round1.length - 1];
    expect(lastOfRound1?.["role"]).toBe("user");
    expect(String(lastOfRound1?.["content"])).toContain(`${BUDGET_PREFIX} Round 1 of 10 complete`);

    // ...and it sits AFTER that round's tool result, not before it.
    const toolResultIdx = round1.findIndex((m) => m["role"] === "tool");
    expect(toolResultIdx).toBeGreaterThan(-1);
    expect(round1.length - 1).toBeGreaterThan(toolResultIdx);

    // Round 2's request carries both notices, in order.
    const round2 = capturedMessages[2] ?? [];
    const notices = round2.filter((m) => String(m["content"] ?? "").startsWith(BUDGET_PREFIX));
    expect(notices).toHaveLength(2);
    expect(String(notices[0]?.["content"])).toContain("Round 1 of 10");
    expect(String(notices[1]?.["content"])).toContain("Round 2 of 10");
  });

  test("injection is append-only: every main-loop request extends the previous one byte-identically", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      readFileRound(0),
      readFileRound(1),
      readFileRound(2),
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      docImpactForced(),
      concludeForced(),
    ]);

    await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    // Four main-loop calls (the two forced passes build their own arrays and
    // are deliberately out of scope here — they branch rather than extend).
    const mainLoopCalls = capturedMessages.slice(0, 4);
    expect(mainLoopCalls).toHaveLength(4);

    for (let i = 1; i < mainLoopCalls.length; i++) {
      const prev = mainLoopCalls[i - 1] ?? [];
      const next = mainLoopCalls[i] ?? [];
      // Strictly longer, and the shared prefix is unchanged — this is the
      // property the OpenAI prompt cache requires (mem#806: any in-place edit
      // invalidates the cache from the edit point on).
      expect(next.length).toBeGreaterThan(prev.length);
      expect(next.slice(0, prev.length)).toEqual(prev);
    }
  });

  test("emits no budget notice when the model concludes on the first round", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeToolCall("cr0", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      docImpactForced(),
    ]);

    await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    // Round 0 itself cannot carry a notice (nothing has completed yet).
    const round0 = capturedMessages[0] ?? [];
    expect(round0.some((m) => String(m["content"] ?? "").startsWith(BUDGET_PREFIX))).toBe(false);
  });

  // --- toolLoop diagnostics ----------------------------------------------

  test("reports concludedInLoop true and no gate branch when the model stops on its own", async () => {
    const { client } = makeCaptureClient([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [makeToolCall("cr0", "conclude_review", VALID_CONCLUDE_ARGS)],
            },
          },
        ],
        usage: makeUsage(),
      },
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      docImpactForced(),
    ]);

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    expect(result.toolLoop?.concludedInLoop).toBe(true);
    expect(result.toolLoop?.forcedConcludeGateBranch).toBeNull();
    expect(result.toolLoop?.maxRounds).toBe(10);
    expect(result.toolLoop?.roundsUsed).toBe(2);
  });

  test("reports concludedInLoop false when only the forced pass supplied conclude_review", async () => {
    const { client } = makeCaptureClient([
      readFileRound(0),
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: makeUsage() },
      docImpactForced(),
      concludeForced(),
    ]);

    const result = await callOpenAIWithClient(client, MODEL, "system", "user", defaultTools);

    // conclude_review IS present in toolCalls — supplied by the forced pass.
    // That is exactly why concludedInLoop cannot be derived from toolCalls.
    expect(result.toolCalls.some((tc) => tc.name === "conclude_review")).toBe(true);
    expect(result.toolLoop?.concludedInLoop).toBe(false);
    expect(result.toolLoop?.forcedConcludeGateBranch).toBe("emitted_nothing");
    expect(result.toolLoop?.roundsUsed).toBe(2);
  });
});

// ----- Post-loop forced FINDINGS pass (mt#2926) -----
//
// The wiring half. `forced-findings-guard.test.ts` covers the predicate in
// isolation; these drive the real `callOpenAIWithClient` path, because a pure
// decision function with green unit tests and no proof that production
// actually invokes it is the mt#1071 / mt#2416 shape this repo has shipped
// twice (`/implement-task` §7 item 8, caller direction).
//
// The shape under test is review 5116536812 on PR #3623 (2026-09-04): ten
// rounds producing only spec verifications, then both forced passes, then a
// REQUEST_CHANGES verdict with an empty structured findings channel.

describe("post-loop forced findings pass (mt#2926)", () => {
  const MODEL = "gpt-4o";

  const usage = () => ({
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  const toolCall = (id: string, name: string, args: unknown) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });

  const withToolCalls = (calls: unknown[]) => ({
    choices: [{ message: { content: null, tool_calls: calls } }],
    usage: usage(),
  });

  const withText = (content: string) => ({
    choices: [{ message: { content, tool_calls: undefined } }],
    usage: usage(),
  });

  const SPEC_VERIFICATION = {
    criterion: "SC1 — the thing is done",
    status: "Met",
    evidence: "src/foo.ts:1-10",
  };

  const DOC_IMPACT = { kind: "no-update-needed", evidence: "No documented behavior changed." };

  const REQUEST_CHANGES = {
    event: "REQUEST_CHANGES",
    summary:
      "Request changes. (1) The pre-commit gate diverges when no harness is recorded. " +
      "(2) Init's merge fallback overwrites an unreadable config with only a log warning.",
  };

  const tools: ReviewerToolContext = {
    readFile: mock(async () => null),
    listDirectory: mock(async () => null),
  };

  /** Fake client that records every request and replays a queued response list. */
  function makeCountingClient(responses: unknown[]): {
    client: OpenAI;
    calls: Array<{ messages: unknown[]; tool_choice?: unknown }>;
  } {
    let i = 0;
    const calls: Array<{ messages: unknown[]; tool_choice?: unknown }> = [];
    const client = {
      chat: {
        completions: {
          create: async (params: { messages: unknown[]; tool_choice?: unknown }) => {
            calls.push({ messages: [...params.messages], tool_choice: params.tool_choice });
            const next = responses[i++];
            if (next === undefined) {
              // Explicit, rather than letting `undefined.usage` throw into the
              // caller's catch: an unplanned extra API call is a test-design
              // error and must not be absorbed as a graceful degradation.
              throw new Error(
                `fake client: unexpected API call #${i} (only ${responses.length} queued)`
              );
            }
            return next;
          },
        },
      },
    } as unknown as OpenAI;
    return { client, calls };
  }

  async function capturing<T>(fn: () => Promise<T>): Promise<{ events: string[]; result: T }> {
    const { logs, restore } = captureConsoleLogs();
    try {
      const result = await fn();
      return { events: [...logs], result };
    } finally {
      restore();
    }
  }

  test("keeps the supplied review logger through forced findings and output tools", async () => {
    const rows: LogContext[] = [];
    const logger = createLogger(LogMode.STRUCTURED, "info", (_level, _message, fields) => {
      rows.push(fields ?? {});
    }).child({ review_attempt: "first", pr_number: 17, delivery_id: "fixture" });
    const { client } = makeCountingClient([
      withToolCalls([toolCall("s1", TOOL_SPEC_VERIFICATION, SPEC_VERIFICATION)]),
      withText("Done reviewing."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
      withToolCalls([toolCall("c1", "conclude_review", REQUEST_CHANGES)]),
      withToolCalls([
        toolCall("f1", "submit_findings", {
          findings: [
            {
              severity: "BLOCKING",
              file: "src/example.ts",
              line: 8,
              summary: "Missing input",
              details: "Fail closed.",
            },
          ],
        }),
      ]),
    ]);
    await callOpenAIWithClient(client, MODEL, "system", "user", tools, { logger });
    expect(rows.find((row) => row.event === EVENT_FORCED_FINDINGS_PASS)).toMatchObject({
      fired: true,
      review_attempt: "first",
      pr_number: 17,
      delivery_id: "fixture",
    });
    expect(rows.find((row) => row.event === "reviewer.output_tool_call")).toMatchObject({
      review_attempt: "first",
    });
  });

  test("fires on the incident shape and lands the model's own findings in the structured channel", async () => {
    const { client, calls } = makeCountingClient([
      withToolCalls([toolCall("s1", TOOL_SPEC_VERIFICATION, SPEC_VERIFICATION)]),
      withText("Done reviewing."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
      withToolCalls([toolCall("c1", "conclude_review", REQUEST_CHANGES)]),
      // The forced findings pass. mt#4979 pins the BATCHED tool, so ONE call
      // carries both issues the conclusion named — which is the whole point:
      // a pinned tool_choice returns exactly one call, so the singular form
      // capped recovery at one finding.
      withToolCalls([
        toolCall("f1", "submit_findings", {
          findings: [
            {
              severity: "BLOCKING",
              file: "src/hooks/pre-commit.ts",
              line: 2403,
              summary: "Gate diverges silently when no harness is recorded",
              details: "Add an explicit warning so teams are not told to refresh outputs.",
            },
            {
              severity: "BLOCKING",
              file: "packages/domain/src/init.ts",
              line: 165,
              summary: "Unreadable config is overwritten with only a log warning",
              details: "Fail closed or require a flag; silent data loss in CI otherwise.",
            },
          ],
        }),
      ]),
    ]);

    const { events, result } = await capturing(() =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    const findings = result.toolCalls.filter((tc) => tc.name === "submit_finding");
    expect(findings).toHaveLength(2);
    // The whole point: real locations, not the "(review summary):1" sentinel
    // the mt#2685 synthesis would otherwise have supplied.
    expect(findings.map((f) => f.args.file)).toEqual([
      "src/hooks/pre-commit.ts",
      "packages/domain/src/init.ts",
    ]);
    expect(findings.every((f) => f.args.severity === "BLOCKING")).toBe(true);

    const fired = findLogEvent(events, EVENT_FORCED_FINDINGS_PASS);
    expect(fired).not.toBeNull();
    expect(fired?.["fired"]).toBe(true);
    expect(fired?.["emitted_count"]).toBe(2);
    expect(fired?.["fell_back_to_recovery_synth"]).toBe(false);

    // Five API calls: two loop rounds, forced doc-impact, forced conclude,
    // forced findings. The last one is pinned to submit_finding.
    expect(calls).toHaveLength(5);
    expect(calls[4]?.tool_choice).toEqual({
      type: "function",
      function: { name: "submit_findings" },
    });
  });

  test("does not fire when the review already carries a BLOCKING finding — no extra API call", async () => {
    const { client, calls } = makeCountingClient([
      withToolCalls([
        toolCall("f1", "submit_finding", {
          severity: "BLOCKING",
          file: "src/foo.ts",
          line: 42,
          summary: "Missing null check",
          details: "May be null here.",
        }),
        toolCall("c1", "conclude_review", REQUEST_CHANGES),
      ]),
      withText("Done."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
    ]);

    const { events, result } = await capturing(() =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    expect(result.toolCalls.filter((tc) => tc.name === "submit_finding")).toHaveLength(1);
    // The counting client throws on an unqueued call, so this length assertion
    // is what proves no extra model spend on the common path.
    expect(calls).toHaveLength(3);

    const skipped = findLogEvent(events, EVENT_FORCED_FINDINGS_PASS);
    expect(skipped?.["fired"]).toBe(false);
    expect(skipped?.["skip_reason"]).toBe("blocking-finding-present");
  });

  test("does not fire on an APPROVE conclusion with zero findings", async () => {
    const { client, calls } = makeCountingClient([
      withToolCalls([toolCall("c1", "conclude_review", { event: "APPROVE", summary: "Clean." })]),
      withText("Done."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
    ]);

    const { events } = await capturing(() =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    expect(calls).toHaveLength(3);
    const skipped = findLogEvent(events, EVENT_FORCED_FINDINGS_PASS);
    expect(skipped?.["fired"]).toBe(false);
    expect(skipped?.["skip_reason"]).toBe("not-request-changes");
  });

  test("shallow-copies messages and ends the forced call with a submit_finding instruction", async () => {
    const { client, calls } = makeCountingClient([
      withToolCalls([toolCall("s1", TOOL_SPEC_VERIFICATION, SPEC_VERIFICATION)]),
      withText("Done."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
      withToolCalls([toolCall("c1", "conclude_review", REQUEST_CHANGES)]),
      withToolCalls([
        toolCall("f1", "submit_findings", {
          findings: [
            { severity: "BLOCKING", file: "src/foo.ts", line: 1, summary: "s", details: "d" },
          ],
        }),
      ]),
    ]);

    await capturing(() => callOpenAIWithClient(client, MODEL, "system", "user", tools));

    const lastLoopMessages = calls[1]?.messages as unknown[];
    const concludeCallMessages = calls[3]?.messages as unknown[];
    const findingsCallMessages = calls[4]?.messages as unknown[];

    // The non-mutation invariant, stated as the equality it actually implies.
    // Each forced pass appends (exit turn + its own reminder) to a COPY of the
    // shared `messages` array, so both land at the same length. If either pass
    // mutated the shared array instead, the later call would be strictly
    // longer — which is precisely what this catches, and what a naive
    // "findings > conclude" assertion would have asserted backwards.
    expect(findingsCallMessages.length).toBe(concludeCallMessages.length);
    expect(findingsCallMessages.length).toBeGreaterThan(lastLoopMessages.length);

    const last = findingsCallMessages[findingsCallMessages.length - 1] as {
      role: string;
      content: string;
    };
    expect(last.role).toBe("user");
    expect(last.content).toContain("submit_finding");
    // The conclusion summary is carried back so the model structures what it
    // already said rather than re-deriving it.
    expect(last.content).toContain("Init's merge fallback overwrites an unreadable config");
  });

  test("records the fall-back when the pass returns no findings, leaving the mt#2685 synthesis to cover it", async () => {
    const { client } = makeCountingClient([
      withToolCalls([toolCall("s1", TOOL_SPEC_VERIFICATION, SPEC_VERIFICATION)]),
      withText("Done."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
      withToolCalls([toolCall("c1", "conclude_review", REQUEST_CHANGES)]),
      // Model returns prose instead of a tool call on the forced pass.
      withText("I have nothing further to add."),
    ]);

    const { events, result } = await capturing(() =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    expect(result.toolCalls.filter((tc) => tc.name === "submit_finding")).toHaveLength(0);

    const fired = findLogEvent(events, EVENT_FORCED_FINDINGS_PASS);
    expect(fired?.["fired"]).toBe(true);
    expect(fired?.["emitted_count"]).toBe(0);
    // Distinguishes "did not need to fire" from "fired and did not help" — the
    // two produce the same downstream artifact (mt#2685's synthesized finding)
    // and must be separable on a dashboard.
    expect(fired?.["fell_back_to_recovery_synth"]).toBe(true);
  });

  test("applies the mt#2863 resolution-note guard on this path too", async () => {
    // The forced pass must not become a second submit_finding emission route
    // that bypasses an emission guard — that is the class of gap this whole
    // task exists to close.
    const { client } = makeCountingClient([
      withToolCalls([toolCall("s1", TOOL_SPEC_VERIFICATION, SPEC_VERIFICATION)]),
      withText("Done."),
      withToolCalls([toolCall("d1", TOOL_DOC_IMPACT, DOC_IMPACT)]),
      withToolCalls([toolCall("c1", "conclude_review", REQUEST_CHANGES)]),
      withToolCalls([
        toolCall("f1", "submit_findings", {
          findings: [
            {
              severity: "BLOCKING",
              file: "src/foo.ts",
              line: 42,
              summary: "Follow-up to the R1 block",
              details: "No action required — resolved in the current diff.",
            },
          ],
        }),
      ]),
    ]);

    const { result } = await capturing(() =>
      callOpenAIWithClient(client, MODEL, "system", "user", tools)
    );

    const findings = result.toolCalls.filter((tc) => tc.name === "submit_finding");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.args.severity).toBe("NON-BLOCKING");
  });
});

// ---------------------------------------------------------------------------
// mt#4979 — the resolution-note guard must run on the BATCH path too
// ---------------------------------------------------------------------------

describe("batched submit_findings applies the resolution-note guard (mt#4979)", () => {
  const MODEL_ID = "gpt-4o";

  const usage = () => ({
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    completion_tokens_details: { reasoning_tokens: 0 },
  });

  const call = (id: string, name: string, args: unknown) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });

  test("a resolution note inside a batch is reclassified, exactly as on the singular path", () => {
    // mt#3545's batch branch deliberately bypassed the singular path's guards,
    // on the reasoning that none applied to spec verifications. That reasoning
    // does NOT carry to findings — without the per-entry guard, `submit_findings`
    // would be a third emission route around mt#2863, which is precisely the gap
    // class mt#2926 exists to close.
    const responses = [
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                call("b1", "submit_findings", {
                  findings: [
                    {
                      severity: "BLOCKING",
                      file: "src/foo.ts",
                      line: 1,
                      summary: "Follow-up to the R1 block",
                      details: "No action required — resolved in the current diff.",
                    },
                    {
                      severity: "BLOCKING",
                      file: "src/bar.ts",
                      line: 2,
                      summary: "Genuine defect",
                      details: "This must be fixed before merge.",
                    },
                  ],
                }),
                call("c1", "conclude_review", { event: "REQUEST_CHANGES", summary: "Issues." }),
              ],
            },
          },
        ],
        usage: usage(),
      },
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: usage() },
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                call("d1", TOOL_DOC_IMPACT, {
                  kind: DOC_IMPACT_KIND_NO_UPDATE,
                  evidence: "none",
                }),
              ],
            },
          },
        ],
        usage: usage(),
      },
    ];

    let i = 0;
    const client = {
      chat: { completions: { create: async () => responses[i++] } },
    } as unknown as OpenAI;

    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    return callOpenAIWithClient(client, MODEL_ID, "system", "user", tools).then((result) => {
      const findings = result.toolCalls.filter((tc) => tc.name === "submit_finding");
      expect(findings).toHaveLength(2);
      // Entry 1 reads as a completed resolution note -> downgraded.
      expect(findings[0]?.args.severity).toBe("NON-BLOCKING");
      // Entry 2 is a genuine defect -> untouched. Without this the test would
      // pass just as well if the guard downgraded everything.
      expect(findings[1]?.args.severity).toBe("BLOCKING");
    });
  });
});

// ---------------------------------------------------------------------------
// PR #3640 R1 — the forced pass dedupes across the batch and singular forms
// ---------------------------------------------------------------------------

describe("forced findings pass dedupes duplicate entries (PR #3640 R1)", () => {
  const MODEL_ID = "gpt-4o";
  const usage = () => ({
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    completion_tokens_details: { reasoning_tokens: 0 },
  });
  const call = (id: string, name: string, args: unknown) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
  const withCalls = (calls: unknown[]) => ({
    choices: [{ message: { content: null, tool_calls: calls } }],
    usage: usage(),
  });
  const DUPE = {
    severity: "BLOCKING" as const,
    file: "src/foo.ts",
    line: 10,
    summary: "Same issue",
    details: "d",
  };

  test("the same finding arriving in BOTH the batch and the singular is recorded once", () => {
    // The pin makes this shape unlikely, not impossible, and the pass accepts
    // both names on purpose (dropping a well-formed finding for arriving under
    // the other name would re-create the lossy channel). So the dedupe is what
    // stops "accept both" from becoming "report twice".
    const responses = [
      withCalls([
        call("s1", TOOL_SPEC_VERIFICATION, {
          criterion: "c",
          status: "Met",
          evidence: "e",
        }),
      ]),
      { choices: [{ message: { content: "Done.", tool_calls: undefined } }], usage: usage() },
      withCalls([
        call("d1", TOOL_DOC_IMPACT, {
          kind: DOC_IMPACT_KIND_NO_UPDATE,
          evidence: "none",
        }),
      ]),
      withCalls([
        call("c1", "conclude_review", {
          event: "REQUEST_CHANGES",
          summary: "Issues remain.",
        }),
      ]),
      // The forced findings pass returns the batch AND a singular duplicate,
      // plus one genuinely distinct finding.
      withCalls([
        call("f1", "submit_findings", {
          findings: [DUPE, { ...DUPE, file: "src/bar.ts", summary: "Different issue" }],
        }),
        call("f2", "submit_finding", DUPE),
      ]),
    ];

    let i = 0;
    const client = {
      chat: { completions: { create: async () => responses[i++] } },
    } as unknown as OpenAI;
    const tools: ReviewerToolContext = {
      readFile: mock(async () => null),
      listDirectory: mock(async () => null),
    };

    return callOpenAIWithClient(client, MODEL_ID, "system", "user", tools).then((result) => {
      const findings = result.toolCalls.filter((tc) => tc.name === "submit_finding");
      // Two distinct findings, not three — and the distinct one survives, which
      // is what separates a dedupe from "kept only the first call".
      expect(findings).toHaveLength(2);
      expect(findings.map((f) => f.args.file)).toEqual(["src/foo.ts", "src/bar.ts"]);
    });
  });
});
