/**
 * Offload long-blocking MCP wait calls to the CLI for single-lock MCP clients (mt#7283).
 *
 * Grok Build and Cursor share one `McpSdkClient` per project MCP server across all open
 * conversations and serialize every `tools/call` on that client behind a single FIFO promise
 * lock (`McpSdkClient.sendToolCallUnderLock` / `this._callToolLock`) with no queue-wait timeout.
 * A blocking PR or deploy wait (10–30 min, kept alive by progress notifications) therefore stalls
 * every other conversation's Minsky MCP calls (`session_exec`, `tasks_get`, `memory_search`, etc.)
 * behind that lock until the wait returns.
 *
 * Returning the equivalent `minsky ...` CLI command immediately lets the agent run the exact same
 * wait in its `Shell` tool — outside the MCP client lock — while releasing `_callToolLock` in
 * milliseconds.
 */

import { KNOWN_KINDS, normalizeClientInfoNameToKind } from "@minsky/domain/agent-identity/kinds";
import { clientFromAgentId } from "@minsky/domain/runtime/harness-detection";

const CLI_PREFIX = "minsky";
const FLAG_TASK = "--task";
const FLAG_SESSION_ID = "--session-id";
const FLAG_REPO = "--repo";
const FLAG_TIMEOUT_SECONDS = "--timeout-seconds";
const FLAG_INTERVAL_SECONDS = "--interval-seconds";
const FLAG_FULL_BODY = "--full-body";
const FLAG_JSON = "--json";

export interface SingleLockWaitOffloadInput {
  /** Registered canonical (dotted) tool name, e.g. `session.pr.drive`. */
  toolName: string;
  /** Raw tool call arguments. */
  args: Record<string, unknown>;
  /** `clientInfo.name` reported during MCP `initialize`, if available. */
  clientName?: string;
  /** Resolved ADR-006 caller agentId, if available. */
  agentId?: string | null;
}

export interface SingleLockWaitOffloadResult {
  success: false;
  offloadedToShell: true;
  reason: "single_lock_mcp_client";
  tool: string;
  waitCommand: string;
  message: string;
}

/**
 * Clients whose MCP host serializes all tool calls per server across conversations behind a
 * single lock. Grok Build currently sends `clientInfo.name = "Cursor"` (`com.cursor.cursor`) and
 * maps to `com.spacex.grok` when conversation identity is stamped.
 */
export function isSingleLockMcpClient(
  clientName: string | undefined,
  agentId?: string | null
): boolean {
  const kind = normalizeClientInfoNameToKind(clientName);
  if (kind === KNOWN_KINDS.CURSOR || kind === KNOWN_KINDS.GROK) return true;
  const fromAgent = clientFromAgentId(agentId);
  return fromAgent === "cursor" || fromAgent === "grok";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function pushStringFlag(parts: string[], flag: string, value: unknown): void {
  if (typeof value === "string" && value.length > 0) {
    parts.push(flag, shellQuote(value));
  }
}

function pushNumberFlag(parts: string[], flag: string, value: unknown): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    parts.push(flag, String(value));
  }
}

function pushBoolFlag(parts: string[], flag: string, value: unknown): void {
  if (value === true) {
    parts.push(flag);
  }
}

function buildPrDriveCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, "session", "pr", "drive"];
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushBoolFlag(parts, "--post-merge", args.postMerge);
  pushStringFlag(parts, "--reviewer", args.reviewer);
  pushStringFlag(parts, "--since", args.since);
  pushNumberFlag(parts, "--review-timeout-seconds", args.reviewTimeoutSeconds);
  pushNumberFlag(parts, "--review-interval-seconds", args.reviewIntervalSeconds);
  pushNumberFlag(parts, "--checks-timeout-seconds", args.checksTimeoutSeconds);
  pushNumberFlag(parts, "--checks-interval-seconds", args.checksIntervalSeconds);
  pushBoolFlag(parts, "--skip-checks", args.skipChecks);
  if (Array.isArray(args.services)) {
    const names = args.services.filter((s): s is string => typeof s === "string" && s.length > 0);
    if (names.length > 0) {
      parts.push("--services", shellQuote(names.join(",")));
    }
  }
  pushNumberFlag(parts, "--deploy-timeout-seconds", args.deployTimeoutSeconds);
  pushNumberFlag(parts, "--deploy-interval-seconds", args.deployIntervalSeconds);
  pushStringFlag(parts, "--merged-at", args.mergedAt);
  pushBoolFlag(parts, FLAG_FULL_BODY, args.fullBody);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  return parts.join(" ");
}

function buildPrWaitForReviewCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, "session", "pr", "wait-for-review"];
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushNumberFlag(parts, FLAG_TIMEOUT_SECONDS, args.timeoutSeconds);
  pushNumberFlag(parts, FLAG_INTERVAL_SECONDS, args.intervalSeconds);
  pushStringFlag(parts, "--reviewer", args.reviewer);
  pushStringFlag(parts, "--since", args.since);
  pushStringFlag(parts, "--expected-head-sha", args.expectedHeadSha);
  pushBoolFlag(parts, FLAG_FULL_BODY, args.fullBody);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  return parts.join(" ");
}

function buildPrChecksWaitCommand(args: Record<string, unknown>): string | undefined {
  if (args.wait !== true) return undefined;
  const parts = [CLI_PREFIX, "session", "pr", "checks", "--wait"];
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushNumberFlag(parts, FLAG_TIMEOUT_SECONDS, args.timeoutSeconds);
  pushNumberFlag(parts, FLAG_INTERVAL_SECONDS, args.intervalSeconds);
  pushBoolFlag(parts, FLAG_FULL_BODY, args.fullBody);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  return parts.join(" ");
}

function buildDeploymentWaitCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, "deployment", "wait-for-latest"];
  pushStringFlag(parts, "--service", args.service);
  pushNumberFlag(parts, FLAG_TIMEOUT_SECONDS, args.timeoutSeconds);
  pushNumberFlag(parts, "--poll-interval-seconds", args.pollIntervalSeconds);
  pushStringFlag(parts, "--not-before", args.notBefore);
  pushStringFlag(parts, "--expect-commit-sha", args.expectCommitSha);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  return parts.join(" ");
}

function buildWaitCommandForTool(
  toolName: string,
  args: Record<string, unknown>
): string | undefined {
  switch (toolName) {
    case "session.pr.drive":
      return buildPrDriveCommand(args);
    case "session.pr.wait-for-review":
      return buildPrWaitForReviewCommand(args);
    case "session.pr.checks":
      return buildPrChecksWaitCommand(args);
    case "deployment.wait-for-latest":
      return buildDeploymentWaitCommand(args);
    default:
      return undefined;
  }
}

/**
 * Returns an immediate offload payload when a single-lock MCP client invokes a long-blocking wait
 * tool, or `undefined` when the call should proceed normally through its handler.
 */
export function offloadBlockingWaitForSingleLockClient(
  input: SingleLockWaitOffloadInput
): SingleLockWaitOffloadResult | undefined {
  if (!isSingleLockMcpClient(input.clientName, input.agentId)) return undefined;
  const waitCommand = buildWaitCommandForTool(input.toolName, input.args);
  if (!waitCommand) return undefined;

  const intro =
    `Do not wait inside ${input.toolName} over MCP from Grok Build / Cursor: the client ` +
    "serializes all Minsky MCP tool calls across every conversation behind a single lock, " +
    "so a blocking MCP wait stalls every other chat's Minsky tools. Run `waitCommand` once " +
    "in your Shell tool instead (it executes outside the MCP lock and prints the full result):";

  return {
    success: false,
    offloadedToShell: true,
    reason: "single_lock_mcp_client",
    tool: input.toolName,
    waitCommand,
    message: `${intro}\n\n${waitCommand}`,
  };
}

/**
 * Convenience adapter for `MinskyMCPServer`'s CallTool handler: reads `clientInfo.name` safely
 * (uninitialized test servers throw from `getClientVersion()`) and runs the wait offload check.
 */
export function offloadIfSingleLockWait(
  toolName: string,
  args: Record<string, unknown> | undefined,
  server: { getClientVersion?: () => { name?: string } | undefined },
  agentId: string | null | undefined
): SingleLockWaitOffloadResult | undefined {
  let clientName: string | undefined;
  try {
    clientName = server.getClientVersion?.()?.name;
  } catch {
    // intentional-swallow: uninitialized test servers throw from getClientVersion()
  }
  return offloadBlockingWaitForSingleLockClient({
    toolName,
    args: args ?? {},
    clientName,
    agentId,
  });
}
