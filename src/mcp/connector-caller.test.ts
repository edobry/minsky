import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { conversationIdFromAgentId } from "@minsky/domain/agent-identity/format";
import { resolveAgentHarness } from "@minsky/domain/runtime/harness-detection";
import {
  argumentsDigest,
  CONNECTOR_CALL_TTL_MS,
  consumeConnectorCallRecord,
  writeConnectorCallRecord,
  type ConnectorCallFs,
} from "@minsky/shared/connector-call-record";
import {
  CONNECTOR_CLIENT_NAME,
  CONNECTOR_PROMPT_CALLER_ID,
  CONNECTOR_REFUSAL,
  connectorCallerActorId,
} from "./connector-caller";
import { createTestServer } from "./test-support/create-test-server";

const CONVERSATION = "2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";
const UNKNOWN_ID = "unknown:hash:15f8b92a41966965";
const DIR = "/records";
const NOW = 1_700_000_000_000;
const ARGS = { taskId: "mt#1", instructions: "do the thing", type: "implementation" };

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
  test("with a record is a Claude Code caller, and the record works once", () => {
    const store = storeWithRecord();

    const callerActorId = connectorCallerActorId(connectorCall(), store);

    expect(resolveAgentHarness({ callerAgentId: callerActorId })).toBe("claude-code");
    expect(conversationIdFromAgentId(callerActorId)).toBe(CONVERSATION);
    expect(() => connectorCallerActorId(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused with no record", () => {
    const store = { fs: memoryFs(), dir: DIR, nowMs: NOW };

    expect(() => connectorCallerActorId(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused when the record has expired", () => {
    const store = { ...storeWithRecord(), nowMs: NOW + CONNECTOR_CALL_TTL_MS + 1 };

    expect(() => connectorCallerActorId(connectorCall(), store)).toThrow(CONNECTOR_REFUSAL);
  });

  test("is refused for other arguments or the other tool", () => {
    const store = storeWithRecord();

    expect(() => connectorCallerActorId(connectorCall({ ...ARGS, taskId: "mt#2" }), store)).toThrow(
      CONNECTOR_REFUSAL
    );
    expect(() =>
      connectorCallerActorId(connectorCall(ARGS, "tasks.dispatch-recover"), store)
    ).toThrow(CONNECTOR_REFUSAL);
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
  test.each(["codex-mcp-client", "some-new-client", undefined])(
    "from client %p keep the resolved identity",
    (clientName) => {
      for (const tool of ["tasks.dispatch", "session.generate_prompt"]) {
        const call = { clientName, tool, args: ARGS, agentId: UNKNOWN_ID };
        expect(connectorCallerActorId(call, storeWithRecord())).toBe(UNKNOWN_ID);
      }
    }
  );

  test.each(["init", "setup", "tasks.create"])(
    "%s through the connector keeps the resolved identity",
    (tool) => {
      expect(connectorCallerActorId(connectorCall(ARGS, tool))).toBe(UNKNOWN_ID);
    }
  );

  test("a connector prompt is shaped for Claude Code and names no conversation", () => {
    const callerActorId = connectorCallerActorId(connectorCall(ARGS, "session.generate_prompt"));

    expect(callerActorId).toBe(CONNECTOR_PROMPT_CALLER_ID);
    expect(resolveAgentHarness({ callerAgentId: callerActorId })).toBe("claude-code");
    expect(conversationIdFromAgentId(callerActorId)).toBeNull();
  });
});

describe("the server", () => {
  /** How often the dispatch handler runs when `clientName` calls it with no record. */
  async function dispatchAs(clientName: string) {
    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      transportType: "stdio",
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
    let handled = 0;
    server.addTool({
      name: "tasks.dispatch",
      description: "Test dispatch",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      handler: async () => {
        handled += 1;
        return { ok: true };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(serverTransport);
    const client = new Client({ name: clientName, version: "1.0.0" });
    await client.connect(clientTransport);

    const call = client.callTool({
      name: "tasks_dispatch",
      arguments: { title: `no record ${crypto.randomUUID()}` },
    });
    const text = await call.then(
      (value) => JSON.stringify(value),
      (error: Error) => error.message
    );

    await client.close();
    await server.close();
    return { handled, text };
  }

  test("refuses a connector dispatch with no record before the tool runs", async () => {
    const { handled, text } = await dispatchAs(CONNECTOR_CLIENT_NAME);

    expect(handled).toBe(0);
    expect(text).toContain("This chat cannot start workers, so nothing was created.");
  });

  test("runs the tool for another client", async () => {
    const { handled } = await dispatchAs("codex-mcp-client");

    expect(handled).toBe(1);
  });
});
