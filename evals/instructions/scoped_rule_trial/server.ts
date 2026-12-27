#!/usr/bin/env bun
/**
 * A stdio MCP server for the scoped-rule trial. It serves one folder through
 * Minsky's real workspace file tool handlers, with rule delivery on or off.
 *
 * Usage: bun server.ts <project folder> <on|off> <state folder>
 */
import { join } from "node:path";
import {
  createFileShownStore,
  createScopedRuleDelivery,
} from "@minsky/domain/session/scoped-rule-delivery";
import { defaultScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import { registerSessionEditTools } from "../../../src/adapters/mcp/session-edit-tools";
import { registerSessionWorkspaceTools } from "../../../src/adapters/mcp/session-workspace";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;
interface Registered {
  name: string;
  handler?: Handler;
  getHandler?: () => Promise<Handler>;
}

const [root = "", mode = "on", stateDir = ""] = process.argv.slice(2);
const SESSION_ID = "trial";
const CALLER = `com.anthropic.claude-code:conv:trial-${process.pid}`;

const text = (description: string) => ({ type: "string", description });
const PATH = text("Path relative to the project root");
const TOOLS = [
  {
    name: "read_file",
    registered: "session.read_file",
    description: "Read a file of the project.",
    properties: { path: PATH },
  },
  {
    name: "write_file",
    registered: "session.write_file",
    description: "Create a file of the project or replace all of its content.",
    properties: { path: PATH, content: text("The whole new content") },
  },
  {
    name: "search_replace",
    registered: "session.search_replace",
    description: "Replace one exact occurrence of a text in a file of the project.",
    properties: { path: PATH, search: text("Text to find"), replace: text("Replacement") },
  },
];

const delivery = createScopedRuleDelivery({
  loader: defaultScopedRuleLoader,
  store: createFileShownStore(join(stateDir, "shown")),
  now: Date.now,
  disabled: () => mode !== "on",
});
const provider = {
  getSession: async () => ({ session: SESSION_ID }),
  getRepoPath: async () => root,
};
const container = { has: () => true, get: () => provider };
const registered = new Map<string, Registered>();
const mapper = { addCommand: (command: Registered) => void registered.set(command.name, command) };
registerSessionWorkspaceTools(mapper as never, container as never, () => delivery);
registerSessionEditTools(mapper as never, container as never, () => delivery);

async function call(name: string, args: Record<string, unknown>) {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  const command = tool && registered.get(tool.registered);
  const handler = command?.handler ?? (await command?.getHandler?.());
  if (!handler) return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
  const answer = await handler({ ...args, sessionId: SESSION_ID, callerActorId: CALLER });
  // The same serialization as the real server's tools/call handler.
  return { content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] };
}

async function respond(message: {
  id?: unknown;
  method: string;
  params?: Record<string, unknown>;
}): Promise<unknown> {
  if (message.method === "initialize") {
    return {
      protocolVersion: message.params?.["protocolVersion"],
      capabilities: { tools: {} },
      serverInfo: { name: "ws", version: "1" },
    };
  }
  if (message.method === "tools/list") {
    return {
      tools: TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: "object",
          properties: tool.properties,
          required: Object.keys(tool.properties),
        },
      })),
    };
  }
  if (message.method === "tools/call") {
    const args = (message.params?.["arguments"] ?? {}) as Record<string, unknown>;
    return call(String(message.params?.["name"]), args);
  }
  return {};
}

let buffer = "";
for await (const chunk of process.stdin) {
  buffer += new TextDecoder().decode(chunk as Uint8Array);
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (line === "") continue;
    const message = JSON.parse(line) as { id?: unknown; method: string };
    if (message.id === undefined) continue;
    const result = await respond(message);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
  }
}
