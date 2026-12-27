#!/usr/bin/env bun
/** The hourly look invites one main chat to check its notice. All failures allow the tool. */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "../../packages/shared/src/paths";
import { getLoggableErrorSummary } from "../../packages/domain/src/errors/index";
import {
  goalInvocation,
  type GoalSignal,
} from "../../packages/domain/src/watch/standing-goals-delivery";
import type { GoalCall, GoalReply } from "../../packages/domain/src/watch/standing-goals-call";
import { recordFireLogEntry, type RecordFireLogInput } from "./fire-log";
import { ensureHookDomainBootstrap } from "./domain-bootstrap";
import { canonicalMinskyToolName, writeOutput, type HookOutput } from "./types";

export interface StandingGoalDeps {
  index(): Promise<string | null>;
  seen(id: string): Promise<string | null>;
  remember(id: string, key: string): Promise<void>;
  check(signal: GoalSignal, call: GoalCall, nowMs: number): Promise<GoalReply>;
  record(outcome: Omit<RecordFireLogInput, "guardName" | "durationMs">): void;
  problem(reason: string): void;
}

export async function runStandingGoal(
  input: unknown,
  deps: StandingGoalDeps,
  nowMs: number
): Promise<HookOutput | null> {
  try {
    const raw = await deps.index();
    if (!raw) return null;
    // Claude MCP names include the configured server or connector. Keep the original
    // content blocks intact, including any wake appended after the tool's own JSON.
    const payload = input as { turn_id?: unknown; tool_name?: unknown } | null;
    const normalized =
      payload?.turn_id === undefined && typeof payload?.tool_name === "string"
        ? { ...payload, tool_name: canonicalMinskyToolName(payload.tool_name) }
        : input;
    const invocation = goalInvocation(normalized, JSON.parse(raw), nowMs);
    if (!invocation) return null;
    const { signal, call } = invocation;
    // This file can skip a redundant receipt check, never justify a refusal.
    if (call.event === "result" && (await deps.seen(signal.conversationId)) === signal.key)
      return null;
    // Count a real evaluation once. The local filter also runs in unrelated chats.
    const event = call.event === "result" ? "PostToolUse" : "PreToolUse";
    const sessionId = signal.conversationId;
    const { tool_name: toolName } = input as { tool_name: string };
    let reply: GoalReply;
    try {
      reply = await deps.check(signal, call, nowMs);
    } catch (error) {
      deps.record({ event, sessionId, toolName, decision: "allow", guardOutcome: "crashed" });
      throw error;
    }
    const decision = reply.deny ? "deny" : reply.context ? "warn" : "allow";
    deps.record({ event, sessionId, toolName, decision, guardOutcome: "decided" });
    if (call.event === "result") {
      if (reply.received) await deps.remember(signal.conversationId, signal.key);
      if (reply.context)
        return {
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: reply.context,
          },
        };
    } else if (reply.deny) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reply.deny,
        },
      };
    }
  } catch (error) {
    deps.problem(getLoggableErrorSummary(error));
  }
  return null;
}

/** Only the chat the last successful look addressed reaches the database. */
async function checkLive(signal: GoalSignal, call: GoalCall, nowMs: number): Promise<GoalReply> {
  const bootstrap = await ensureHookDomainBootstrap();
  if (!bootstrap.ok) throw new Error(bootstrap.error);
  // These modules initialize the persistence stack. Keep them off the ordinary tool path.
  const [{ handleGoalCall, readCodexReceipt }, { realGoalCallDeps }] = await Promise.all([
    import("../../packages/domain/src/watch/standing-goals-call"),
    import("../../packages/domain/src/watch/standing-goals-store"),
  ]);
  const deps = realGoalCallDeps(signal, nowMs, async (context, offeredMs) => {
    const { nodeLocalFs, DEFAULT_DEADLINE_MS } = await import(
      "../../packages/domain/src/capacity/live"
    );
    const home = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    return readCodexReceipt(
      nodeLocalFs,
      join(home, "sessions"),
      signal.conversationId,
      context,
      offeredMs,
      AbortSignal.timeout(DEFAULT_DEADLINE_MS),
      nowMs
    );
  });
  return handleGoalCall(signal, call, deps, nowMs);
}

async function optionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

if (import.meta.main) {
  const dir = join(getMinskyStateDirWithOverride(), "standing-goals");
  const seenPath = (id: string) => join(dir, `received-${id}`);
  const problem = (reason: string) =>
    console.error(`Standing goal could not be checked: ${reason}`);
  try {
    // Codex's matchers are server-specific. Only canonicalize Claude tool names.
    const input: unknown = await Bun.stdin.json();
    const start = Date.now();
    const output = await runStandingGoal(
      input,
      {
        index: () => optionalFile(join(dir, "looks.json")),
        seen: (id) => optionalFile(seenPath(id)),
        remember: (id, key) => writeFile(seenPath(id), key, { mode: 0o600 }),
        check: checkLive,
        record: (row) =>
          recordFireLogEntry({
            ...row,
            guardName: "standing-goal",
            durationMs: Date.now() - start,
          }),
        problem,
      },
      start
    );
    if (output) writeOutput(output);
  } catch (error) {
    problem(getLoggableErrorSummary(error));
  }
}
