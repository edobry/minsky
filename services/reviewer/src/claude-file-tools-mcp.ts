#!/usr/bin/env bun
/**
 * Stdio MCP server the `claude` CLI launches during a review. It offers `read_file` and
 * `list_directory` and forwards every call to the reviewer's relay; it holds no GitHub
 * credentials and reads no environment variables.
 *
 *   bun claude-file-tools-mcp.ts <relay.json>
 *
 * `relay.json` is `{ "url": string, "secret": string }`, written by the reviewer for one
 * review. MCP's stdio transport is one JSON-RPC message per line.
 */
import { FILE_TOOL_DEFINITIONS } from "./file-tool-definitions";

const JSONRPC = "2.0";
const METHOD_NOT_FOUND = -32601;
const FALLBACK_PROTOCOL_VERSION = "2025-06-18";

export interface RelayTarget {
  url: string;
  secret: string;
}

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

export type RelayCaller = (name: string, args: unknown) => Promise<string>;

export function relayCaller(target: RelayTarget, fetchImpl: typeof fetch = fetch): RelayCaller {
  return async (name, args) => {
    const response = await fetchImpl(target.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${target.secret}` },
      body: JSON.stringify({ name, arguments: args }),
    });
    if (!response.ok) {
      return JSON.stringify({ ok: false, error: `relay_http_${response.status}` });
    }
    return response.text();
  };
}

/** Answer one JSON-RPC message. Returns undefined for notifications, which get no reply. */
export async function handleMessage(
  message: RpcMessage,
  callRelay: RelayCaller
): Promise<Record<string, unknown> | undefined> {
  if (message.id === undefined) return undefined;
  const reply = (result: unknown) => ({ jsonrpc: JSONRPC, id: message.id, result });

  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: message.params?.["protocolVersion"] ?? FALLBACK_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "minsky-reviewer-files", version: "1" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: FILE_TOOL_DEFINITIONS.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          inputSchema: tool.function.parameters,
        })),
      });
    case "tools/call": {
      const name = String(message.params?.["name"] ?? "");
      let text: string;
      try {
        text = await callRelay(name, message.params?.["arguments"] ?? {});
      } catch (err) {
        text = JSON.stringify({
          ok: false,
          error: `relay_unreachable: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return reply({ content: [{ type: "text", text }] });
    }
    default:
      return {
        jsonrpc: JSONRPC,
        id: message.id,
        error: { code: METHOD_NOT_FOUND, message: `method not found: ${message.method}` },
      };
  }
}

async function main(): Promise<void> {
  const targetPath = process.argv[2];
  if (!targetPath) {
    process.stderr.write("usage: claude-file-tools-mcp.ts <relay.json>\n");
    process.exit(2);
  }
  // This script is shipped beside the compiled server with only
  // `file-tool-definitions.ts`, so it cannot import the shared safe parser.
  let target: RelayTarget;
  try {
    target = (await Bun.file(targetPath).json()) as RelayTarget;
  } catch {
    // intentional-swallow: the parser's message can quote the file, which holds
    // the relay token.
    process.stderr.write("claude-file-tools-mcp: the relay file could not be read as JSON\n");
    process.exit(2);
  }
  const callRelay = relayCaller(target);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        // intentional-swallow: a line that is not JSON cannot be answered; skip it.
        continue;
      }
      const response = await handleMessage(message, callRelay);
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}

if (import.meta.main) await main();
