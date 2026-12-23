#!/usr/bin/env bun
/**
 * Read a real `tools/list` from this working tree's server and print its size (mt#6191).
 *
 * The server runs over stdio without this machine's configuration, so no database is touched.
 * The list depends on the client's name: the claude.ai connector gets no parameter texts for most
 * tools. `--client Anthropic/ClaudeAI` asks as the connector does.
 *
 * Usage:
 *   bun scripts/measure-mcp-tool-list.ts [--client <name>] [--out <file.json>]
 *
 * Exit 0 = a list was read. Exit 1 = no list.
 */
import { writeFileSync } from "node:fs";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { createIsolatedServices, MINSKY_CLI } from "../src/utils/test-utils/isolated-services";

interface Tool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { description?: string }> };
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

const clientName = flag("--client") ?? "claude-code";

const services = createIsolatedServices();
process.on("exit", () => services.removeFolder());

async function readToolList(): Promise<Tool[]> {
  const proc = Bun.spawn(["bun", MINSKY_CLI, "mcp", "start"], {
    ...services.place({ MINSKY_MCP_TRANSPORT: "stdio" }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const send = (msg: unknown) => proc.stdin.write(`${JSON.stringify(msg)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  await proc.stdin.flush();

  const timer = setTimeout(() => proc.kill(), 90_000);
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newlineAt: number;
      while ((newlineAt = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineAt).trim();
        buffer = buffer.slice(newlineAt + 1);
        if (!line.startsWith('{"')) continue;
        const msg = JSON.parse(line) as { id?: number; result?: { tools?: Tool[] } };
        if (msg.id === 2 && msg.result?.tools) return msg.result.tools;
      }
    }
    throw new Error("no tools/list reply");
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

try {
  const tools = await readToolList();
  const sizes = tools
    .map((t) => ({ name: t.name, chars: JSON.stringify(t).length }))
    .sort((a, b) => b.chars - a.chars);
  let fields = 0;
  let described = 0;
  for (const tool of tools) {
    for (const property of Object.values(tool.inputSchema?.properties ?? {})) {
      fields++;
      if (property.description) described++;
    }
  }
  console.log(`client: ${clientName}`);
  console.log(`tools: ${tools.length}`);
  console.log(`characters: ${JSON.stringify(tools).length}`);
  console.log(`fields: ${fields}, with a text: ${described}`);
  console.log("ten largest tools:");
  for (const { name, chars } of sizes.slice(0, 10)) console.log(`  ${chars}  ${name}`);
  const out = flag("--out");
  if (out) writeFileSync(out, JSON.stringify(tools, null, 1));
  process.exit(0);
} catch (error) {
  console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
  process.exit(1);
}
