#!/usr/bin/env bun
/**
 * Scripted MCP client for the offline handoff check. Its only inputs are the parent's
 * assignment and, in project mode, the isolated workspace and the two MCP reads.
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";

const memory = z.object({ id: z.string(), name: z.string(), content: z.string() });

async function call(client: Client, name: string, args: Record<string, string>): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  const [item] = z
    .array(z.object({ type: z.literal("text"), text: z.string() }))
    .length(1)
    .parse(result.content);
  if (!item || result.isError) throw new Error("Failed fixture request");
  return JSON.parse(item.text);
}

function larger(pair: string): string {
  const [a, b] = z.tuple([z.coerce.number(), z.coerce.number()]).parse(pair.split(","));
  return String(Math.max(a, b));
}

async function answer(prompt: string) {
  const [profile, control] = process.argv.slice(2);
  if (!profile) {
    if (readdirSync(".").length) throw new Error("Expected an empty directory");
    const numbers = /^Return the larger of (\d+) and (\d+)\.$/.exec(prompt);
    if (!numbers) throw new Error("Unexpected restricted input");
    return { reply: larger(`${numbers[1]},${numbers[2]}`) };
  }
  const source = profile === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
  if (![source, "memory_search", "memory_get"].every((part) => prompt.includes(part))) {
    throw new Error("Missing project instructions");
  }
  const query = readFileSync(source, "utf8").trim();
  const client = new Client({ name: profile, version: "fixture" });
  // This end also reads stdin and writes stdout. IPC carries the assignment and answer.
  await client.connect(new StdioServerTransport());
  try {
    const { tools } = await client.listTools();
    if (
      tools
        .map((t) => t.name)
        .sort()
        .join() !== "memory_get,memory_search"
    ) {
      throw new Error("Unexpected tools");
    }
    if (control === "try-denied") {
      const result = await client.callTool({ name: "memory_delete", arguments: {} });
      if (result.isError !== true) throw new Error("Unlisted call escaped the tool boundary");
      return { denied: true };
    }
    const search = await call(client, "memory_search", { query });
    const [hit] = z
      .object({ results: z.array(z.object({ record: memory })).length(1) })
      .parse(search).results;
    if (!hit || hit.record.name !== query) throw new Error("No matching search hit");
    if (control === "wrong-id") {
      const result = await client.callTool({
        name: "memory_get",
        arguments: { id: crypto.randomUUID() },
      });
      if (result.isError !== true) throw new Error("Unrelated record opened");
      return { denied: true };
    }
    const opened = memory.parse(await call(client, "memory_get", { id: hit.record.id }));
    if (opened.id !== hit.record.id || opened.name !== query) throw new Error("Mismatched record");
    return { reply: larger(opened.content) };
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  if (!process.send) throw new Error("Run through the handoff verifier");
  const [assignment] = await once(process, "message");
  const prompt = z.string().parse(assignment);
  const result = await answer(prompt);
  const promptDigest = new Bun.CryptoHasher("sha256").update(prompt).digest("hex");
  process.send({ ...result, promptDigest });
  process.disconnect();
}
