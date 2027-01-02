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
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { CommandCategory } from "../src/adapters/shared/command-registry";
import { registerSharedCommandsWithMcp } from "../src/adapters/mcp/shared-command-integration";

import { type FixtureResult, tookAnswer, withheldAnswer } from "./lib/background-ask-fixture";

class FixtureRepository extends FakeAskRepository {
  created = 0;
  interruptBeforeInsert = true;
  reachedInsert = false;
  override async create(input: CreateAskInput) {
    if (this.interruptBeforeInsert) {
      this.reachedInsert = true;
      await held;
      throw new Error("Synthetic pre-insert interruption");
    }
    this.created++;
    const prior = this.all;
    const row = await super.create(input);
    // Full UUID exercises the production resolver without a prefix lookup.
    const ask = { ...row, id: crypto.randomUUID() };
    this.clear();
    this.seed(ask);
    for (const existing of prior) this.seed(existing);
    return ask;
  }
}
const repo = new FixtureRepository();
const app = express();
app.use(express.json());
mountAskRoutes(app, { askRepoOverride: repo, answeredVia: () => "cockpit-local" });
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
let recoveryDelay = 0;
let originalId = "";
const delayMs = 180_000;
const DECISION = { chosen: "approve", option: "approve" };
const CHANGE_OF_PLAN = "Fix the check instead. Leave the exception unused.";
let interrupted = false;
let release!: () => void;
const held = new Promise<void>((resolve) => {
  release = resolve;
});
async function operatorResponse(id = originalId) {
  const addr = operator.address();
  const ask = await repo.getById(id);
  if (!addr || typeof addr === "string" || !ask) throw new Error("Missing operator fixture");
  const response = await fetch(`http://127.0.0.1:${addr.port}/api/asks/${ask.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ payload: DECISION, note: CHANGE_OF_PLAN }),
  });
  if (!response.ok) throw new Error(`Operator HTTP ${response.status}`);
}
registerAsksCommands(undefined, {
  repo,
  now: () => elapsed,
  sleep: async (ms) => {
    if (repo.interruptBeforeInsert) {
      recoveryDelay += ms;
      return;
    }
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
  const waitTool = tools.find((t) => t.name.replace(/[.-]/g, "_") === "asks_wait_for_response");
  const claimText = JSON.stringify(waitTool?.inputSchema.properties?.claim ?? {});
  for (const field of ["response.payload", "response.note"]) {
    if (!waitTool?.description?.includes(field) || !claimText.includes(field))
      throw new Error("The wait and claim instructions must name both fields");
  }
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
  const filing = {
    kind: "authorization.approve",
    title,
    question: "May I proceed with the isolated replay?",
    whyOperator: "Only the fixture owner can authorize the simulated change.",
    whyNow: "The replay is waiting for this simulated permission.",
    whyNotCovered: "A made-up replay has no request behind it. Searched this script.",
    downsideIfWrong: "The replay would replace the last saved fixture report.",
    options: [
      { label: "Proceed", value: "approve" },
      { label: "Decline", value: "decline" },
    ],
  };
  const recovery = (receipt: string = waiterId) =>
    invoke<{
      recovery: string;
      status?: string;
      asks: Array<{ id: string }>;
    }>("asks_list", { waiterId: receipt });
  const interruptedReceipt = crypto.randomUUID();
  try {
    await invoke("asks_create", { ...filing, blocking: true, waiterId: interruptedReceipt }, 500);
    throw new Error("Expected interrupted create");
  } catch (error) {
    if (
      !repo.reachedInsert ||
      !(error instanceof Error) ||
      !/timed out|timeout/i.test(error.message)
    )
      throw error;
  }
  const missed = await recovery(interruptedReceipt);
  if (
    missed.recovery !== "not-visible" ||
    missed.status !== "unarmed" ||
    repo.all.length ||
    recoveryDelay !== 15000
  )
    throw new Error("Missing bounded pre-insert exit");
  repo.interruptBeforeInsert = false;
  const other = await invoke<{ id: string; waiterId: string }>("asks_create", filing);
  try {
    await invoke(
      "asks_create",
      { ...filing, blocking: true, waiterId, callerActorId: "forged" },
      500
    );
    throw new Error("Expected request timeout");
  } catch (error) {
    if (!interrupted || !(error instanceof Error) || !/timed out|timeout/i.test(error.message))
      throw error;
  }
  // The identical filing receives an answer before its own recovery read.
  await operatorResponse(other.id);
  const early = await recovery(other.waiterId);
  if (
    early.recovery !== "matched" ||
    early.asks.length !== 1 ||
    early.asks[0]?.id !== other.id ||
    Object.keys(early.asks[0]).length !== 1
  )
    throw new Error("Early response leaked during recovery");
  const listed = await recovery();
  if (listed.recovery !== "matched" || listed.asks.length !== 1)
    throw new Error("Expected unique filing");
  const [row] = listed.asks;
  if (!row || Object.keys(row).length !== 1) throw new Error("Expected id-only recovery");
  const original = await repo.getById(row.id);
  if (
    !original ||
    original.title !== title ||
    !original.filedByAgentId ||
    original.filedByAgentId === "forged"
  )
    throw new Error("Missing original owner");
  if (row.id === other.id) throw new Error("Wrong filing");
  originalId = row.id;
  const wait = (claim = false) =>
    invoke<BlockingWait & { mayAct?: string }>("asks_wait_for_response", {
      id: row.id,
      waiterId,
      claim,
    });
  const expected = { id: row.id, approved: true, payload: DECISION, note: CHANGE_OF_PLAN };
  let renewals = 0;
  let status: BlockingWait;
  do {
    status = await wait();
    if (!withheldAnswer(status, expected))
      throw new Error("A renewal exposed the decision before its claim");
    if (++renewals > 10) throw new Error("Wait did not converge");
  } while (status.status === "pending");
  if (status.status !== "ready" || elapsed !== delayMs || renewals < 3)
    throw new Error(`Unexpected wait outcome ${status.status} after ${elapsed}`);
  release();
  const results = await Promise.all([wait(true), wait(true)]);
  // This fixture has just one permitted plan. Its note redirects the approval.
  const followThrough = (result: FixtureResult) =>
    tookAnswer(result, expected) ? "fix-check" : undefined;
  const claimed = results.find((r) => r.status === "answered");
  if (!claimed?.response) throw new Error("The expected claim was missing");
  const { response, ...flagOnly } = claimed;
  const choiceOnly = { ...flagOnly, response: { ...response, note: undefined } };
  const changedNote = { ...flagOnly, response: { ...response, note: "Wait for review." } };
  if ([flagOnly, choiceOnly, changedNote].some(followThrough))
    throw new Error("A partial or different answer triggered a continuation");
  const plans = results.map(followThrough).filter((plan) => plan !== undefined);
  if (plans.length !== 1 || plans[0] !== "fix-check")
    throw new Error("Expected one fix and no use of the exception");
  if (repo.created !== 2 || !results.some((r) => r.status === "unarmed"))
    throw new Error("Expected one decision");
  if (
    !withheldAnswer(
      results.find((r) => r.status === "unarmed"),
      expected
    )
  )
    throw new Error("A failed claim included an answer");
  console.log(
    JSON.stringify({
      created: repo.created,
      identicalDistractors: 1,
      recoveryDelay,
      preInsert: missed.status,
      earlyRecovery: "id only",
      elapsed,
      renewals,
      continuations: plans.length,
      followThrough: plans[0],
      completeAnswer: true,
      interrupted,
      replay: "unarmed",
    })
  );
} catch (error) {
  // The MCP process logger handles uncaught errors, so a failed assertion needs its own exit code.
  process.exitCode = 1;
  console.error(getLoggableErrorSummary(error));
} finally {
  release();
  await client.close();
  await server.close();
  operator.close();
}
