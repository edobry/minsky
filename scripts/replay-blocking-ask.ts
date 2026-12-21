#!/usr/bin/env bun
/** In-process replay through the MCP mapper, without a listener, hooks or live Ask storage. */
import "reflect-metadata";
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
let elapsed = 0;
registerAsksCommands(undefined, {
  repo,
  now: () => elapsed,
  sleep: async (ms) => {
    elapsed += ms;
  },
});
type Handler = (input: Record<string, unknown>) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const mapper = {
  addCommand: ({ name, handler }: { name: string; handler: Handler }) =>
    handlers.set(name, handler),
};
registerSharedCommandsWithMcp(mapper as never, { categories: [CommandCategory.TOOLS] });
const owner = "com.openai.codex:proc:fixture";
async function invoke(name: string, input: Record<string, unknown>) {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`Missing handler ${name}`);
  return handler({ ...input, callerActorId: owner });
}
const created = (await invoke("asks.create", {
  kind: "authorization.approve",
  title: "Approve the fixture?",
  question: "May I proceed with the isolated replay?",
  options: [
    { label: "Proceed", value: "approve" },
    { label: "Decline", value: "decline" },
  ],
  blocking: true,
})) as { id: string; wait: BlockingWait };
if (created.wait?.status !== "pending" || created.wait.id !== created.id || elapsed === 0)
  throw new Error("Create did not wait");
const input = {
  response: { responder: "operator", payload: { chosen: "approve", option: "approve" } },
};
await repo.respondAndClose(created.id, input, input);
const renew = () =>
  invoke("asks.wait-for-response", {
    id: created.id,
    waiterId: created.wait.status === "pending" ? created.wait.waiterId : undefined,
  }) as Promise<BlockingWait>;
const results = await Promise.all([renew(), renew()]);
const continuations = results.filter(
  (r) => r.status === "answered" && r.approved && r.id === created.id
).length;
if (repo.created !== 1 || continuations !== 1 || !results.some((r) => r.status === "unarmed"))
  throw new Error("Expected one decision");
console.log(JSON.stringify({ created: repo.created, elapsed, continuations, replay: "unarmed" }));
