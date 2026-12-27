#!/usr/bin/env bun
/**
 * How much the rule delivery adds to a file read (mt#6159): the registered
 * `session.read_file` handler on this checkout, 300 reads of one file per row.
 * The condensing signal reads this machine's real `conversation-by-pid/` folder;
 * the shown memory goes to a temporary folder that is removed at the end.
 *
 * Usage: bun evals/instructions/scoped_rule_trial/delay.ts
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getConversationPidMapDir } from "@minsky/shared/conversation-pid-map";
import {
  createFileShownStore,
  createScopedRuleDelivery,
  type ScopedRuleDelivery,
} from "@minsky/domain/session/scoped-rule-delivery";
import { createRenewalSignals } from "@minsky/domain/session/scoped-rule-renewal";
import { defaultScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import { registerSessionWorkspaceTools } from "../../../src/adapters/mcp/session-workspace";

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
interface Registered {
  name: string;
  handler?: Handler;
  getHandler?: () => Promise<Handler>;
}

const RUNS = 300;
const ROOT = resolve(import.meta.dir, "../../..");
const FILE = "packages/domain/src/session/scoped-rule-delivery.test.ts";
const SESSION_ID = "delay";
const stateDir = mkdtempSync(join(tmpdir(), "scoped-rule-delay-"));
const provider = {
  getSession: async () => ({ session: SESSION_ID }),
  getRepoPath: async () => ROOT,
};
const container = { has: () => true, get: () => provider };

async function readHandler(delivery: ScopedRuleDelivery): Promise<Handler> {
  const registered = new Map<string, Registered>();
  const mapper = { addCommand: (command: Registered) => void registered.set(command.name, command) };
  registerSessionWorkspaceTools(mapper as never, container as never, () => delivery);
  const command = registered.get("session.read_file");
  const handler = command?.handler ?? (await command?.getHandler?.());
  if (!handler) throw new Error("session.read_file is not registered");
  return handler;
}

function deliveryOf(disabled: boolean, scanEveryCall = false): ScopedRuleDelivery {
  let clock = 0;
  return createScopedRuleDelivery({
    loader: defaultScopedRuleLoader,
    store: createFileShownStore(join(stateDir, "shown")),
    now: Date.now,
    disabled: () => disabled,
    // A clock that jumps past the five-second interval makes every call scan.
    renewedAt: createRenewalSignals(scanEveryCall ? { now: () => (clock += 10_000) } : {}),
  });
}

async function measure(
  label: string,
  delivery: ScopedRuleDelivery,
  conversationOf: (run: number) => string
): Promise<void> {
  const handler = await readHandler(delivery);
  const times: number[] = [];
  let withRules = 0;
  for (let run = 0; run < RUNS; run++) {
    const callerActorId = `com.anthropic.claude-code:conv:${conversationOf(run)}`;
    const start = performance.now();
    const answer = await handler({ sessionId: SESSION_ID, path: FILE, callerActorId });
    times.push(performance.now() - start);
    if (answer["success"] !== true) throw new Error(`read failed: ${JSON.stringify(answer)}`);
    if (answer["scopedRules"]) withRules++;
  }
  times.sort((a, b) => a - b);
  const at = (share: number) => (times[Math.floor((times.length - 1) * share)] ?? 0).toFixed(3);
  process.stdout.write(
    `${label}: runs ${RUNS}, median ${at(0.5)} ms, p95 ${at(0.95)} ms, max ${at(1)} ms, ` +
      `answers with rules ${withRules}\n`
  );
}

try {
  const files = readdirSync(getConversationPidMapDir()).filter((name) => name.endsWith(".json"));
  process.stdout.write(`conversation-by-pid files: ${files.length}\n`);
  await measure("delivery off", deliveryOf(true), () => "off");
  await measure("delivery on, rule already shown", deliveryOf(false), () => "shown");
  await measure(
    "delivery on, rule already shown, folder scanned on every read",
    deliveryOf(false, true),
    () => "scanned"
  );
  await measure("delivery on, first read of a conversation", deliveryOf(false), (run) => `n${run}`);
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}
