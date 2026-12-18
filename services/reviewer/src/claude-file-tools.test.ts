import { describe, expect, test } from "bun:test";
import { handleMessage, relayCaller } from "./claude-file-tools-mcp";
import {
  buildClaudeArgv,
  buildMcpConfig,
  MCP_FILE_TOOL_NAMES,
  runClaudeCliReview,
  structuredOutputInstructions,
  type ClaudeRunRequest,
  type ClaudeRunner,
  type ClaudeScratch,
} from "./claude-cli-provider";
import { startToolRelay, type FileToolExecutor } from "./claude-tool-relay";
import { executeFileTool } from "./providers";
import { decideToolsActive } from "./review-decisions";
import type { ReviewerToolContext } from "./tools";

const READ = "read_file";
const LIST = "list_directory";
const TIMEOUT_MS = 1000;
const SCRATCH_DIR = "/scratch/minsky-reviewer-claude-test";
const MCP_CONFIG_FLAG = "--mcp-config";
const GITHUB_TOKEN_MARKER = "ghs_FAKE_TOKEN_MARKER";
const FILE_PATH = "src/a.ts";

function toolContext(overrides: Partial<ReviewerToolContext> = {}): ReviewerToolContext {
  return {
    readFile: async () => ({ kind: "text", content: "export const A = 1;\n", truncated: false }),
    listDirectory: async () => [{ name: "a.ts", type: "file" }],
    ...overrides,
  } as ReviewerToolContext;
}

async function post(url: string, secret: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
}

describe("executeFileTool", () => {
  test("read_file returns text", async () => {
    const out = JSON.parse(
      await executeFileTool(toolContext(), READ, { path: FILE_PATH }, TIMEOUT_MS)
    );
    expect(out).toMatchObject({ ok: true, content: "export const A = 1;\n", truncated: false });
  });

  test("read_file reports a binary file without decoding it", async () => {
    const tools = toolContext({
      readFile: async () => ({ kind: "binary", size: 2048, truncated: false }),
    } as Partial<ReviewerToolContext>);
    const out = JSON.parse(await executeFileTool(tools, READ, { path: "logo.png" }, TIMEOUT_MS));
    expect(out).toMatchObject({ ok: true, binary: true, size: 2048 });
    expect(out.content).toContain("BINARY FILE");
  });

  test("read_file carries the truncated flag", async () => {
    const tools = toolContext({
      readFile: async () => ({ kind: "text", content: "x\n", truncated: true }),
    } as Partial<ReviewerToolContext>);
    const out = JSON.parse(await executeFileTool(tools, READ, { path: "big.txt" }, TIMEOUT_MS));
    expect(out.truncated).toBe(true);
  });

  test("read_file windows a long file and says how to continue", async () => {
    const long = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n");
    const tools = toolContext({
      readFile: async () => ({ kind: "text", content: long, truncated: false }),
    } as Partial<ReviewerToolContext>);
    const out = JSON.parse(await executeFileTool(tools, READ, { path: "long.txt" }, TIMEOUT_MS));
    expect(out.window.totalLines).toBe(5000);
    expect(out.window.nextOffset).toBeGreaterThan(1);
    expect(out.content).toContain("Call read_file again with offset=");
  });

  test("a missing file or directory is not_found", async () => {
    const tools = toolContext({ readFile: async () => null, listDirectory: async () => null });
    expect(JSON.parse(await executeFileTool(tools, READ, { path: "nope" }, TIMEOUT_MS))).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(JSON.parse(await executeFileTool(tools, LIST, { path: "nope" }, TIMEOUT_MS))).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  test("list_directory returns entries; an unknown tool is refused", async () => {
    const listed = JSON.parse(
      await executeFileTool(toolContext(), LIST, { path: "src" }, TIMEOUT_MS)
    );
    expect(listed).toEqual({ ok: true, entries: [{ name: "a.ts", type: "file" }] });
    const unknown = JSON.parse(await executeFileTool(toolContext(), "write_file", {}, TIMEOUT_MS));
    expect(unknown).toEqual({ ok: false, error: "unknown_tool: write_file" });
  });

  test("a call that outlives the per-call timeout is aborted", async () => {
    const tools = toolContext({
      readFile: (_path: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    } as Partial<ReviewerToolContext>);
    await expect(executeFileTool(tools, READ, { path: FILE_PATH }, 20)).rejects.toThrow();
  });
});

describe("tool relay", () => {
  test("runs a call for a caller holding the secret", async () => {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const execute: FileToolExecutor = async (name, args) => {
      seen.push([name, args]);
      return JSON.stringify({ ok: true, content: "hello" });
    };
    const relay = startToolRelay(execute);
    try {
      expect(relay.url).toStartWith("http://127.0.0.1:");
      const response = await post(relay.url, relay.secret, {
        name: READ,
        arguments: { path: FILE_PATH },
      });
      expect(await response.json()).toEqual({ ok: true, content: "hello" });
      expect(seen).toEqual([[READ, { path: FILE_PATH }]]);
      expect(relay.callCount()).toBe(1);
    } finally {
      await relay.stop();
    }
  });

  test("refuses a wrong or missing secret without running anything", async () => {
    let ran = 0;
    const relay = startToolRelay(async () => {
      ran += 1;
      return "{}";
    });
    try {
      expect((await post(relay.url, "wrong", { name: READ, arguments: {} })).status).toBe(401);
      expect((await fetch(relay.url, { method: "POST", body: "{}" })).status).toBe(401);
      expect(ran).toBe(0);
      expect(relay.callCount()).toBe(0);
    } finally {
      await relay.stop();
    }
  });

  test("offers only the two read-only tools", async () => {
    let ran = 0;
    const relay = startToolRelay(async () => {
      ran += 1;
      return "{}";
    });
    try {
      const response = await post(relay.url, relay.secret, { name: "bash", arguments: {} });
      expect(await response.json()).toEqual({ ok: false, error: "unknown_tool: bash" });
      expect(ran).toBe(0);
    } finally {
      await relay.stop();
    }
  });

  test("a failing call comes back as an error envelope, not a transport error", async () => {
    const relay = startToolRelay(async () => {
      throw new Error("GitHub 502");
    });
    try {
      const response = await post(relay.url, relay.secret, { name: READ, arguments: {} });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: false, error: "GitHub 502" });
    } finally {
      await relay.stop();
    }
  });

  test("past the budget, calls are refused with an instruction to conclude", async () => {
    let ran = 0;
    const relay = startToolRelay(async () => {
      ran += 1;
      return JSON.stringify({ ok: true });
    }, 2);
    try {
      await post(relay.url, relay.secret, { name: READ, arguments: {} });
      await post(relay.url, relay.secret, { name: LIST, arguments: {} });
      const third = (await (
        await post(relay.url, relay.secret, { name: READ, arguments: {} })
      ).json()) as { ok: boolean; error: string };
      expect(third.ok).toBe(false);
      expect(third.error).toContain("tool_budget_exhausted");
      expect(ran).toBe(2);
      expect(relay.callCount()).toBe(2);
    } finally {
      await relay.stop();
    }
  });

  test("stops listening when stopped", async () => {
    const relay = startToolRelay(async () => "{}");
    await relay.stop();
    await expect(post(relay.url, relay.secret, { name: READ, arguments: {} })).rejects.toThrow();
  });
});

describe("stdio MCP server", () => {
  const noRelay = async () => "{}";

  test("lists exactly read_file and list_directory with their schemas", async () => {
    const reply = await handleMessage({ id: 1, method: "tools/list" }, noRelay);
    const tools = (reply?.["result"] as { tools: Array<{ name: string; inputSchema: unknown }> })
      .tools;
    expect(tools.map((tool) => tool.name)).toEqual([READ, LIST]);
    expect(tools[0]?.inputSchema).toMatchObject({ type: "object", required: ["path"] });
  });

  test("initialize echoes the client's protocol version; notifications get no reply", async () => {
    const reply = await handleMessage(
      { id: 0, method: "initialize", params: { protocolVersion: "2099-01-01" } },
      noRelay
    );
    expect(reply?.["result"]).toMatchObject({ protocolVersion: "2099-01-01" });
    expect(await handleMessage({ method: "notifications/initialized" }, noRelay)).toBeUndefined();
  });

  test("a tool call is forwarded and its envelope returned as text", async () => {
    const calls: unknown[] = [];
    const reply = await handleMessage(
      { id: 2, method: "tools/call", params: { name: READ, arguments: { path: FILE_PATH } } },
      async (name, args) => {
        calls.push([name, args]);
        return '{"ok":true,"content":"x"}';
      }
    );
    expect(calls).toEqual([[READ, { path: FILE_PATH }]]);
    expect(reply?.["result"]).toEqual({
      content: [{ type: "text", text: '{"ok":true,"content":"x"}' }],
    });
  });

  test("an unreachable relay becomes an error envelope; an unknown method is an RPC error", async () => {
    const reply = await handleMessage({ id: 3, method: "tools/call", params: { name: READ } }, () =>
      Promise.reject(new Error("ECONNREFUSED"))
    );
    const text = (reply?.["result"] as { content: Array<{ text: string }> }).content[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ ok: false, error: "relay_unreachable: ECONNREFUSED" });
    const unknown = await handleMessage({ id: 4, method: "server/discover" }, noRelay);
    expect(unknown?.["error"]).toMatchObject({ code: -32601 });
  });

  test("the relay caller sends the secret as a bearer header and reaches a real relay", async () => {
    const relay = startToolRelay(async (name) => JSON.stringify({ ok: true, tool: name }));
    try {
      const call = relayCaller({ url: relay.url, secret: relay.secret });
      expect(JSON.parse(await call(LIST, { path: "" }))).toEqual({ ok: true, tool: LIST });
      const denied = relayCaller({ url: relay.url, secret: "wrong" });
      expect(JSON.parse(await denied(LIST, {}))).toEqual({ ok: false, error: "relay_http_401" });
    } finally {
      await relay.stop();
    }
  });
});

describe("provider wiring", () => {
  function memoryScratch() {
    const files = new Map<string, string>();
    const scratch: ClaudeScratch = {
      makeDir: async () => SCRATCH_DIR,
      writeFile: async (path, content) => {
        files.set(path, content);
      },
      remove: async () => undefined,
    };
    return { scratch, files };
  }

  const APPROVE = {
    findings: [],
    spec_verifications: [],
    documentation_impact: { kind: "no-update-needed", evidence: "None." },
    conclude: { event: "APPROVE", summary: "Fine." },
  };
  const success = {
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({ is_error: false, subtype: "success", structured_output: APPROVE }),
  };

  test("argv grants exactly the two MCP tools and keeps built-in tools off", () => {
    const argv = buildClaudeArgv("m", "/s/system-prompt.md", "{}", "low", "/s/mcp.json");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv[argv.indexOf(MCP_CONFIG_FLAG) + 1]).toBe("/s/mcp.json");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe(
      "mcp__reviewer__read_file,mcp__reviewer__list_directory"
    );
    expect(MCP_FILE_TOOL_NAMES).toHaveLength(2);
    const without = buildClaudeArgv("m", "/s/system-prompt.md", "{}");
    expect(without).not.toContain(MCP_CONFIG_FLAG);
    expect(without).not.toContain("--allowedTools");
  });

  test("the MCP config starts the server with the relay file and carries no secret itself", () => {
    const config = JSON.stringify(buildMcpConfig("/s/relay.json"));
    expect(config).toContain("claude-file-tools-mcp.ts");
    expect(config).toContain("/s/relay.json");
    expect(config).not.toContain("env");
  });

  test("with file tools: the relay runs for the review, the secret stays out of argv and env", async () => {
    const memory = memoryScratch();
    const requests: ClaudeRunRequest[] = [];
    let relayUp = false;
    let toolResult = "";
    const runner: ClaudeRunner = async (request) => {
      requests.push(request);
      const relayFile = JSON.parse(memory.files.get(`${SCRATCH_DIR}/relay.json`) ?? "{}") as {
        url: string;
        secret: string;
      };
      toolResult = await relayCaller(relayFile)(READ, { path: FILE_PATH });
      relayUp = true;
      return success;
    };
    const result = await runClaudeCliReview({
      model: "m",
      systemPrompt: "SYSTEM",
      userPrompt: "USER",
      timeoutMs: 5000,
      env: { PATH: "/usr/bin", GITHUB_TOKEN: GITHUB_TOKEN_MARKER },
      runner,
      scratch: memory.scratch,
      fileTools: async (name, args) => JSON.stringify({ ok: true, name, args }),
    });

    expect(relayUp).toBe(true);
    expect(JSON.parse(toolResult)).toEqual({ ok: true, name: READ, args: { path: FILE_PATH } });
    expect(result.fileToolCalls).toBe(1);

    const request = requests[0];
    const secret = (
      JSON.parse(memory.files.get(`${SCRATCH_DIR}/relay.json`) ?? "{}") as {
        secret: string;
      }
    ).secret;
    expect(secret.length).toBeGreaterThanOrEqual(32);
    const exposed = `${request?.argv.join(" ")} ${JSON.stringify(request?.env)} ${memory.files.get(`${SCRATCH_DIR}/mcp.json`)}`;
    expect(exposed).not.toContain(secret);
    expect(exposed).not.toContain(GITHUB_TOKEN_MARKER);
    expect(request?.argv[(request?.argv.indexOf(MCP_CONFIG_FLAG) ?? 0) + 1]).toBe(
      `${SCRATCH_DIR}/mcp.json`
    );
    expect(memory.files.get(`${SCRATCH_DIR}/system-prompt.md`)).toContain(
      "mcp__reviewer__read_file"
    );

    const relayUrl = (
      JSON.parse(memory.files.get(`${SCRATCH_DIR}/relay.json`) ?? "{}") as {
        url: string;
      }
    ).url;
    await expect(post(relayUrl, secret, { name: READ, arguments: {} })).rejects.toThrow();
  });

  test("without file tools: no relay, no MCP config, and the prompt says files cannot be read", async () => {
    const memory = memoryScratch();
    const requests: ClaudeRunRequest[] = [];
    const result = await runClaudeCliReview({
      model: "m",
      systemPrompt: "SYSTEM",
      userPrompt: "USER",
      timeoutMs: 5000,
      env: {},
      runner: async (request) => {
        requests.push(request);
        return success;
      },
      scratch: memory.scratch,
    });
    expect(requests[0]?.argv).not.toContain(MCP_CONFIG_FLAG);
    expect([...memory.files.keys()]).toEqual([`${SCRATCH_DIR}/system-prompt.md`]);
    expect(result.fileToolCalls).toBeUndefined();
    expect(structuredOutputInstructions(false)).toContain("You cannot read files");
    expect(structuredOutputInstructions(true)).not.toContain("You cannot read files");
  });
});

describe("decideToolsActive", () => {
  const pr = { number: 1, isForkedPR: false };
  const config = (value: Record<string, unknown>) =>
    value as unknown as Parameters<typeof decideToolsActive>[0];

  test("Anthropic gets file tools in subscription mode only", async () => {
    const never = async () => false;
    expect(
      await decideToolsActive(
        config({ provider: "anthropic", anthropicAuth: "subscription" }),
        pr,
        never
      )
    ).toEqual({ toolsActive: true });
    const apiKey = await decideToolsActive(
      config({ provider: "anthropic", anthropicAuth: "api-key" }),
      pr,
      never
    );
    expect(apiKey.toolsActive).toBe(false);
    expect((await decideToolsActive(config({ provider: "google" }), pr, never)).toolsActive).toBe(
      false
    );
  });

  test("a fork the App cannot read turns file tools off for Anthropic too", async () => {
    const result = await decideToolsActive(
      config({ provider: "anthropic", anthropicAuth: "subscription" }),
      { number: 2, isForkedPR: true },
      async () => false
    );
    expect(result.toolsActive).toBe(false);
  });
});
