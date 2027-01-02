import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { conversationIdFromAgentId } from "@minsky/domain/agent-identity/format";
import { resolveAgentHarness } from "@minsky/domain/runtime/harness-detection";
import {
  argumentsDigest,
  CONNECTOR_CALL_TTL_MS,
  consumeConnectorCallRecord,
  consumeDuplicateSkip,
  recordDuplicateSkip,
  writeConnectorCallRecord,
  type ConnectorCallFs,
  type DuplicateSkip,
} from "@minsky/shared/connector-call-record";
import {
  consumeGrokConversationRecord,
  writeGrokConversationRecord,
  type GrokConversationFs,
} from "@minsky/shared/grok-conversation-record";
import {
  CONNECTOR_CLIENT_NAME,
  CONNECTOR_PROMPT_CALLER_ID,
  CONNECTOR_REFUSAL,
  connectorCaller,
  injectCaller,
} from "./connector-caller";
import { createTestServer } from "./test-support/create-test-server";

const CONVERSATION = "2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";
const CHAT_ID = `com.anthropic.claude-code:conv:${CONVERSATION}`;
const UNKNOWN_ID = "unknown:hash:15f8b92a41966965";
const DIR = "/records";
const CODEX_CLIENT = "codex-mcp-client";
const SKIP_FIELD = "duplicateProbeSkip";
const NOW = 1_700_000_000_000;
const ARGS = { taskId: "mt#1", instructions: "do the thing", type: "implementation" };
const UNCHANGED = { callerActorId: UNKNOWN_ID, agentId: UNKNOWN_ID };

function memoryFs(): ConnectorCallFs {
  const files = new Map<string, string>();
  return {
    mkdir: () => {},
    readdir: (dir) =>
      [...files.keys()].filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1)),
    readFile: (file) => {
      const data = files.get(file);
      if (data === undefined) throw new Error("ENOENT");
      return data;
    },
    writeFile: (file, data) => void files.set(file, data),
    rename: (from, to) => {
      files.set(to, files.get(from) ?? "");
      files.delete(from);
    },
    unlink: (file) => {
      if (!files.delete(file)) throw new Error("ENOENT");
    },
  };
}

/** A store holding the record the hook would write for `ARGS`. */
function storeWithRecord() {
  const store = { fs: memoryFs(), dir: DIR, nowMs: NOW };
  writeConnectorCallRecord(
    { tool: "tasks.dispatch", args: ARGS, conversationId: CONVERSATION },
    store
  );
  return store;
}

function connectorCall(args: unknown = ARGS, tool = "tasks.dispatch") {
  return { clientName: CONNECTOR_CLIENT_NAME, tool, args, agentId: UNKNOWN_ID };
}

describe("a worker-starting call on the claude.ai connector", () => {
  test("with a record is that Claude Code chat, and the record works once", () => {
    const store = storeWithRecord();

    const caller = connectorCaller(connectorCall(), store);

    expect(caller).toEqual({ callerActorId: CHAT_ID, agentId: CHAT_ID });
    expect(resolveAgentHarness({ callerAgentId: caller.callerActorId })).toBe("claude-code");
    expect(conversationIdFromAgentId(caller.agentId)).toBe(CONVERSATION);
    expect(() => connectorCaller(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused with no record", () => {
    const store = { fs: memoryFs(), dir: DIR, nowMs: NOW };

    expect(() => connectorCaller(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused when the record has expired", () => {
    const store = { ...storeWithRecord(), nowMs: NOW + CONNECTOR_CALL_TTL_MS + 1 };

    expect(() => connectorCaller(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused for other arguments or the other tool", () => {
    const store = storeWithRecord();

    expect(() => connectorCaller(connectorCall({ ...ARGS, taskId: "mt#2" }), store)).toThrow(
      CONNECTOR_REFUSAL
    );
    expect(() => connectorCaller(connectorCall(ARGS, "tasks.dispatch-recover"), store)).toThrow(
      CONNECTOR_REFUSAL
    );
  });

  test("matches whatever the key order, null values or injected caller id", () => {
    const reordered = {
      type: "implementation",
      model: null,
      callerActorId: UNKNOWN_ID,
      instructions: "do the thing",
      taskId: "mt#1",
    };

    expect(argumentsDigest(reordered)).toBe(argumentsDigest(ARGS));
    const found = consumeConnectorCallRecord(
      { tool: "tasks.dispatch", args: reordered },
      storeWithRecord()
    );
    expect(found?.conversationId).toBe(CONVERSATION);
  });
});

describe("other calls", () => {
  test("a skipped create is bound to its arguments, consumed once and never listed on lookup", () => {
    const fs = memoryFs();
    const store = { fs, dir: DIR, nowMs: NOW };
    const callId = "probe-skipped";
    const args = { title: "Same", spec: "Synthetic" };
    const call: DuplicateSkip = { client: "codex", sessionId: CONVERSATION, callId, args };
    expect(recordDuplicateSkip(call, store)).toBe(true);
    const listed: string[] = [];
    fs.readdir = (dir) => {
      listed.push(dir);
      return [];
    };
    const receive = (title: string, sessionId = CONVERSATION, invocation = callId) => {
      const input = {
        clientName: CODEX_CLIENT,
        tool: "tasks.create",
        args: { spec: args.spec, title },
        extras: {
          mcpReq: {
            _meta: { sessionId, callId: invocation, itemId: "unrelated", threadId: "another" },
          },
        },
        agentId: UNKNOWN_ID,
      };
      expect(injectCaller(input, (skip) => consumeDuplicateSkip(skip, store))).toBe(UNKNOWN_ID);
      return input.args;
    };
    expect(consumeDuplicateSkip({ ...call, client: "claude" }, store)).toBe(false);
    expect(receive("different")).not.toHaveProperty(SKIP_FIELD);
    expect(receive(args.title, "other")).not.toHaveProperty(SKIP_FIELD);
    expect(receive(args.title, CONVERSATION, "healthy")).not.toHaveProperty(SKIP_FIELD);
    expect(receive(args.title)).toHaveProperty(SKIP_FIELD, "skipped");
    expect(receive(args.title)).not.toHaveProperty(SKIP_FIELD);
    expect(listed).toEqual([]);
  });

  test("expired, unwritable and already claimed receipts never add warnings", () => {
    const store = { fs: memoryFs(), dir: DIR, nowMs: NOW };
    const skip: DuplicateSkip = {
      client: "codex",
      sessionId: CONVERSATION,
      callId: "abandoned",
      args: ARGS,
    };
    expect(recordDuplicateSkip(skip, store)).toBe(true);
    expect(consumeDuplicateSkip(skip, { ...store, nowMs: NOW + CONNECTOR_CALL_TTL_MS + 1 })).toBe(
      false
    );
    expect(recordDuplicateSkip(skip, store)).toBe(true);
    const unavailable = () => {
      throw new Error("unavailable");
    };
    store.fs.unlink = unavailable;
    expect(consumeDuplicateSkip(skip, store)).toBe(false);
    store.fs.writeFile = unavailable;
    expect(recordDuplicateSkip(skip, store)).toBe(false);
  });

  test("a skip from one Codex call cannot annotate another client or conversation", () => {
    const reference = "c".repeat(64);
    const attempts: string[] = [];
    const other = "083e358e-46af-461b-b32e-5ec02e10f6d4";
    for (const clientName of [CONNECTOR_CLIENT_NAME, "some-new-client", undefined, CODEX_CLIENT]) {
      const args = { title: "Same", duplicateProbeSkip: reference };
      const input = {
        clientName,
        tool: "tasks.create",
        agentId: UNKNOWN_ID,
        args,
        extras: { mcpReq: { _meta: { sessionId: other, callId: "another" } } },
      };
      injectCaller(input, (call) => {
        attempts.push(call.sessionId);
        return call.sessionId === CONVERSATION;
      });
      expect(args).not.toHaveProperty(SKIP_FIELD);
    }
    expect(attempts).toEqual([other]);
  });

  test("only an attested standalone skip reaches task creation, without changing caller identity", () => {
    const checked: string[] = [];
    const prepare = (args: Record<string, unknown>, meta: Record<string, string> = {}) => {
      const actor = injectCaller(
        {
          clientName: CODEX_CLIENT,
          tool: "tasks.create",
          agentId: CHAT_ID,
          args,
          extras: { _meta: meta },
        },
        (call) => {
          checked.push(call.callId);
          return call.callId === "marked";
        }
      );
      expect(actor).toBe(CHAT_ID);
      expect(args.callerActorId).toBe(CHAT_ID);
      return args;
    };
    const marked = { callId: "marked", sessionId: CONVERSATION };
    expect(prepare({})).not.toHaveProperty(SKIP_FIELD);
    expect(prepare({ duplicateProbeSkip: "skipped" })).not.toHaveProperty(SKIP_FIELD);
    expect(prepare({ duplicateProbeSkip: "a".repeat(64) })).not.toHaveProperty(SKIP_FIELD);
    expect(prepare({ parent: "mt#2" }, marked)).not.toHaveProperty(SKIP_FIELD);
    expect(prepare({}, { threadId: CONVERSATION, callId: marked.callId })).not.toHaveProperty(
      SKIP_FIELD
    );
    expect(prepare({}, { sessionId: CONVERSATION, itemId: marked.callId })).not.toHaveProperty(
      SKIP_FIELD
    );
    expect(checked).toEqual([]);
    expect(prepare({}, { ...marked, callId: "clean" })).not.toHaveProperty(SKIP_FIELD);
    expect(prepare({}, marked)).toHaveProperty(SKIP_FIELD, "skipped");
    expect(checked).toEqual(["clean", "marked"]);
  });
  test.each([CODEX_CLIENT, "some-new-client", undefined])(
    "from client %p keep the resolved identity",
    (clientName) => {
      for (const tool of ["tasks.dispatch", "session.generate_prompt"]) {
        const call = { clientName, tool, args: ARGS, agentId: UNKNOWN_ID };
        expect(connectorCaller(call, storeWithRecord())).toEqual(UNCHANGED);
      }
    }
  );

  test.each(["init", "setup", "tasks.create"])(
    "%s through the connector keeps the resolved identity",
    (tool) => {
      expect(connectorCaller(connectorCall(ARGS, tool))).toEqual(UNCHANGED);
    }
  );

  test("a connector prompt is shaped for Claude Code and attributed to no chat", () => {
    const caller = connectorCaller(connectorCall(ARGS, "session.generate_prompt"));

    expect(caller).toEqual({ callerActorId: CONNECTOR_PROMPT_CALLER_ID, agentId: UNKNOWN_ID });
    expect(resolveAgentHarness({ callerAgentId: caller.callerActorId })).toBe("claude-code");
    expect(conversationIdFromAgentId(caller.callerActorId)).toBeNull();
  });
});

describe("the server", () => {
  /** Calls `tasks.dispatch` as `clientName`; returns what the handler saw and the reply. */
  async function dispatchAs(clientName: string, args: Record<string, unknown>) {
    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      transportType: "stdio",
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
    const callers: unknown[] = [];
    server.addTool({
      name: "tasks.dispatch",
      description: "Test dispatch",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      handler: async (given: Record<string, unknown>) => {
        callers.push(given.callerActorId);
        return { ok: true };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(serverTransport);
    const client = new Client({ name: clientName, version: "1.0.0" });
    await client.connect(clientTransport);

    const call = client.callTool({ name: "tasks_dispatch", arguments: { ...args } });
    const text = await call.then(
      (value) => JSON.stringify(value),
      (error: Error) => error.message
    );

    await client.close();
    await server.close();
    return { callers, text };
  }

  test("refuses a connector dispatch with no record before the tool runs", async () => {
    const { callers, text } = await dispatchAs(CONNECTOR_CLIENT_NAME, {
      title: crypto.randomUUID(),
    });

    expect(callers).toEqual([]);
    expect(text).toContain(CONNECTOR_REFUSAL);
  });

  // The record goes to the test run's own state dir, which `tests/setup.ts` sets.
  test("runs a recorded connector dispatch as the chat that made it", async () => {
    const args = { title: crypto.randomUUID() };
    writeConnectorCallRecord({ tool: "tasks.dispatch", args, conversationId: CONVERSATION });

    const { callers } = await dispatchAs(CONNECTOR_CLIENT_NAME, args);

    expect(callers).toEqual([CHAT_ID]);
  });

  test("runs the tool for another client", async () => {
    const { callers } = await dispatchAs(CODEX_CLIENT, { title: crypto.randomUUID() });

    expect(callers).toHaveLength(1);
  });
});

describe("Grok conversation identity", () => {
  const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const CONV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const WAIT_TOOL = "asks.wait-for-response";

  function grokFs(): GrokConversationFs {
    const files = new Map<string, string>();
    return {
      mkdir: () => {},
      readdir: (dir) =>
        [...files.keys()]
          .filter((f) => f.startsWith(`${dir}/`))
          .map((f) => f.slice(dir.length + 1)),
      readFile: (file) => {
        const data = files.get(file);
        if (data === undefined) throw new Error("ENOENT");
        return data;
      },
      writeFile: (file, data) => void files.set(file, data),
      rename: (from, to) => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      },
      unlink: (file) => {
        files.delete(file);
      },
    };
  }

  test("two Grok conversation records inject distinct caller ids", () => {
    const store = { fs: grokFs(), dir: "/grok", nowMs: NOW };
    const argsA = { id: "ask-a", waiterId: "w-a" };
    const argsB = { id: "ask-b", waiterId: "w-b" };
    writeGrokConversationRecord({ tool: WAIT_TOOL, args: argsA, conversationId: CONV_A }, store);
    writeGrokConversationRecord({ tool: WAIT_TOOL, args: argsB, conversationId: CONV_B }, store);
    const inputA = {
      clientName: "Cursor",
      tool: WAIT_TOOL,
      agentId: UNKNOWN_ID,
      args: { ...argsA, callerActorId: "forged" },
    };
    const inputB = {
      clientName: "Cursor",
      tool: WAIT_TOOL,
      agentId: UNKNOWN_ID,
      args: { ...argsB, callerActorId: "forged" },
    };
    expect(injectCaller(inputA, () => false, store)).toBe(`com.spacex.grok:conv:${CONV_A}`);
    expect(injectCaller(inputB, () => false, store)).toBe(`com.spacex.grok:conv:${CONV_B}`);
    expect(inputA.args.callerActorId).toBe(`com.spacex.grok:conv:${CONV_A}`);
    expect(consumeGrokConversationRecord({ tool: WAIT_TOOL, args: argsA }, store)).toBeNull();
  });

  test("MCP overwrite still replaces a forged callerActorId when no Grok record exists", () => {
    const input = {
      clientName: "Cursor",
      tool: WAIT_TOOL,
      agentId: UNKNOWN_ID,
      args: { id: "ask-a", callerActorId: "forged" },
    };
    expect(injectCaller(input, () => false, { fs: grokFs(), dir: "/empty", nowMs: NOW })).toBe(
      UNKNOWN_ID
    );
    expect(input.args.callerActorId).toBe(UNKNOWN_ID);
  });
});
