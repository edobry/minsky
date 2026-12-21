#!/usr/bin/env bun
/** In-process replay through the MCP mapper, with linked transports, a loopback operator and fake storage. */
import "reflect-metadata";
import express from "express";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MinskyMCPServer } from "../src/mcp/server";
import { CommandMapper } from "../src/mcp/command-mapper";
import { mountAskRoutes } from "../src/cockpit/routes/asks";
import { FakeAskRepository, type CreateAskInput } from "@minsky/domain/ask/repository";
import type { BlockingWait } from "@minsky/domain/ask/blocking-wait";
import { registerAsksCommands } from "../src/adapters/shared/commands/asks";
import { CommandCategory } from "../src/adapters/shared/command-registry";
import { registerSharedCommandsWithMcp } from "../src/adapters/mcp/shared-command-integration";

class FixtureRepository extends FakeAskRepository {
  created = 0;
  override async create(input: CreateAskInput) {
    this.created++;
    const row = await super.create(input);
    // Full UUID exercises the production resolver without a prefix lookup.
    const ask = { ...row, id: "5d3d2012-8465-4131-bdaf-e87c95e6d520" };
    this.clear();
    this.seed(ask);
    return ask;
  }
}
const repo = new FixtureRepository();
const app = express();
app.use(express.json());
mountAskRoutes(app, { askRepoOverride: repo });
const operator = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => operator.once("listening", resolve));
const server = new MinskyMCPServer({
  name: "fixture",
  version: "1.0.0",
  transportType: "stdio",
  projectContext: { repositoryPath: "/__fixture__" },
});
const client = new Client({ name: "codex-tui", version: "1.0.0" });
const waiterId = crypto.randomUUID();
let elapsed = 0;
const delayMs = 180_000;
let interrupted = false;
let release!: () => void;
const held = new Promise<void>((resolve) => {
  release = resolve;
});
async function operatorResponse() {
  const addr = operator.address();
  const [ask] = repo.all;
  if (!addr || typeof addr === "string" || !ask) throw new Error("Missing operator fixture");
  const response = await fetch(`http://127.0.0.1:${addr.port}/api/asks/${ask.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ payload: { chosen: "approve", option: "approve" } }),
  });
  if (!response.ok) throw new Error(`Operator HTTP ${response.status}`);
}
registerAsksCommands(undefined, {
  repo,
  now: () => elapsed,
  sleep: async (ms) => {
    // Hold the original call in flight until the recovered waiter sees a response.
    if (!interrupted) {
      interrupted = true;
      await held;
      return;
    }
    elapsed += ms;
    if (elapsed === delayMs) await operatorResponse();
  },
});
registerSharedCommandsWithMcp(new CommandMapper(server), { categories: [CommandCategory.TOOLS] });
const [ct, st] = InMemoryTransport.createLinkedPair();
try {
  await server.connectTransport(st);
  await client.connect(ct);
  const { tools } = await client.listTools();
  // Codex normalizes names in the tool namespace. Use the actual advertised wire name.
  async function invoke<T>(
    alias: string,
    args: Record<string, unknown>,
    timeout?: number
  ): Promise<T> {
    const tool = tools.find((t) => t.name.replace(/[.-]/g, "_") === alias);
    if (!tool) throw new Error(`Missing tool ${alias}`);
    const result = await client.callTool({ name: tool.name, arguments: args }, { timeout });
    const block = result.content[0];
    if (result.isError || block?.type !== "text")
      throw new Error(`Failed ${alias}: ${block?.type === "text" ? block.text : "no text"}`);
    return JSON.parse(block.text) as T;
  }
  const title = "Approve the fixture?";
  try {
    await invoke(
      "asks_create",
      {
        kind: "authorization.approve",
        title,
        question: "May I proceed with the isolated replay?",
        options: [
          { label: "Proceed", value: "approve" },
          { label: "Decline", value: "decline" },
        ],
        blocking: true,
        waiterId,
        callerActorId: "forged",
      },
      500
    );
    throw new Error("Expected request timeout");
  } catch (error) {
    if (!interrupted || !(error instanceof Error) || !/timed out|timeout/i.test(error.message))
      throw error;
  }
  const listed = await invoke<{
    asks: Array<{ title: string; id: string; filedByAgentId: string }>;
  }>("asks_list", { allProjects: true });
  const [row] = listed.asks;
  if (!row || row.title !== title || !row.filedByAgentId || row.filedByAgentId === "forged")
    throw new Error("Missing original owner");
  const wait = (claim = false) =>
    invoke<BlockingWait>("asks_wait_for_response", { id: row.id, waiterId, claim });
  let renewals = 0;
  let status: BlockingWait;
  do {
    status = await wait();
    if (++renewals > 10) throw new Error("Wait did not converge");
  } while (status.status === "pending");
  if (status.status !== "ready" || elapsed !== delayMs || renewals < 3)
    throw new Error(`Unexpected wait outcome ${status.status} after ${elapsed}`);
  release();
  const results = await Promise.all([wait(true), wait(true)]);
  const continuations = results.filter(
    (r) => r.status === "answered" && r.approved && r.id === row.id
  ).length;
  if (repo.created !== 1 || continuations !== 1 || !results.some((r) => r.status === "unarmed"))
    throw new Error("Expected one decision");
  console.log(
    JSON.stringify({
      created: repo.created,
      elapsed,
      renewals,
      continuations,
      interrupted,
      replay: "unarmed",
    })
  );
} finally {
  release();
  await client.close();
  await server.close();
  operator.close();
}
