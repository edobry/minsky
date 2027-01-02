/**
 * Offload slow and blocking MCP tool calls to the CLI for single-lock MCP clients (mt#7283, mt#7289).
 *
 * Grok Build and Cursor share one `McpSdkClient` per project MCP server across all open
 * conversations and serialize every `tools/call` on that client behind a single FIFO promise
 * lock (`McpSdkClient.sendToolCallUnderLock` / `this._callToolLock`) regardless of transport.
 * Both long waits (`session.pr.drive`, `asks.wait-for-response`) and slow dev commands
 * (`session.update`, `validate.lint`, `validate.typecheck`, `session.exec`, `session.commit`,
 * `session.start`, `session.pr.create`) therefore saturate `_callToolLock` across ~20 concurrent
 * chats and stall fast read tools for minutes.
 *
 * Returning the equivalent `minsky ...` CLI command immediately lets the agent run the operation
 * in its `Shell` tool — in parallel across chats, outside `_callToolLock` — while releasing the
 * MCP lock in milliseconds. MCP PreToolUse hooks have already run before this guard fires.
 */

import { KNOWN_KINDS, normalizeClientInfoNameToKind } from "@minsky/domain/agent-identity/kinds";
import { clientFromAgentId } from "@minsky/domain/runtime/harness-detection";

const CLI_PREFIX = "minsky";
const SUB_SESSION = "session";
const SUB_PR = "pr";
const SUB_TOOLS = "tools";
const SUB_VALIDATE = "validate";
const SUB_ASKS = "asks";

const FLAG_TASK = "--task";
const FLAG_SESSION_ID = "--session-id";
const FLAG_REPO = "--repo";
const FLAG_BRANCH = "--branch";
const FLAG_WORKSPACE = "--workspace";
const FLAG_TIMEOUT_SECONDS = "--timeout-seconds";
const FLAG_INTERVAL_SECONDS = "--interval-seconds";
const FLAG_PUSH_TIMEOUT_MS = "--push-timeout-ms";
const FLAG_SKIP_CONFLICT_CHECK = "--skip-conflict-check";
const FLAG_AUTO_RESOLVE_DELETE_CONFLICTS = "--auto-resolve-delete-conflicts";
const FLAG_NO_STATUS_UPDATE = "--no-status-update";
const FLAG_FULL_BODY = "--full-body";
const FLAG_JSON = "--json";
const POSITIONAL_SEP = "--";

/**
 * Canonical dotted tool IDs covered by the single-lock offload guard. Exported so the registry
 * contract test can assert that no MCP-exposed wait/timeout tool escapes coverage.
 */
export const SINGLE_LOCK_OFFLOADED_TOOLS: ReadonlySet<string> = new Set([
  "session.pr.drive",
  "session.pr.wait-for-review",
  "session.pr.checks",
  "deployment.wait-for-latest",
  "session.update",
  "validate.lint",
  "validate.typecheck",
  "session.exec",
  "session.commit",
  "session.start",
  "session.pr.create",
  "asks.wait-for-response",
  "asks.create",
]);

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

function pushPositional(parts: string[], value: unknown): void {
  if (typeof value === "string" && value.length > 0) {
    parts.push(POSITIONAL_SEP, shellQuote(value));
  }
}

function buildPrDriveCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, SUB_SESSION, SUB_PR, "drive"];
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
  const parts = [CLI_PREFIX, SUB_SESSION, SUB_PR, "wait-for-review"];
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
  const parts = [CLI_PREFIX, SUB_SESSION, SUB_PR, "checks", "--wait"];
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
  return parts.join(" ");
}

function buildSessionUpdateCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, SUB_SESSION, "update"];
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushStringFlag(parts, FLAG_BRANCH, args.branch);
  pushBoolFlag(parts, "--no-stash", args.noStash);
  pushBoolFlag(parts, "--no-push", args.noPush);
  pushBoolFlag(parts, "--force", args.force);
  pushBoolFlag(parts, FLAG_SKIP_CONFLICT_CHECK, args.skipConflictCheck);
  pushBoolFlag(parts, FLAG_AUTO_RESOLVE_DELETE_CONFLICTS, args.autoResolveDeleteConflicts);
  pushBoolFlag(parts, "--dry-run", args.dryRun);
  pushBoolFlag(parts, "--skip-if-already-merged", args.skipIfAlreadyMerged);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  pushPositional(parts, args.sessionId);
  return parts.join(" ");
}

function buildValidateCommand(
  subcommand: "lint" | "typecheck",
  args: Record<string, unknown>
): string {
  const parts = [CLI_PREFIX, SUB_TOOLS, SUB_VALIDATE, subcommand];
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_WORKSPACE, args.workspace);
  return parts.join(" ");
}

function buildSessionExecCommand(args: Record<string, unknown>): string | undefined {
  if (typeof args.command !== "string" || args.command.trim().length === 0) return undefined;
  const parts = [CLI_PREFIX, SUB_SESSION, "exec"];
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushNumberFlag(parts, "--timeout", args.timeout);
  pushPositional(parts, args.command);
  return parts.join(" ");
}

function buildSessionCommitCommand(args: Record<string, unknown>): string | undefined {
  if (typeof args.message !== "string" || args.message.length === 0) return undefined;
  const parts = [CLI_PREFIX, SUB_SESSION, "commit"];
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushBoolFlag(parts, "--all", args.all);
  pushBoolFlag(parts, "--amend", args.amend);
  pushBoolFlag(parts, "--no-stage", args.noStage);
  pushBoolFlag(parts, "--oneline", args.oneline);
  pushBoolFlag(parts, "--no-files", args.noFiles);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  pushNumberFlag(parts, "--commit-timeout-ms", args.commitTimeoutMs);
  pushNumberFlag(parts, FLAG_PUSH_TIMEOUT_MS, args.pushTimeoutMs);
  pushStringFlag(parts, "--override-reason", args.overrideReason);
  pushPositional(parts, args.message);
  return parts.join(" ");
}

function buildSessionStartCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, SUB_SESSION, "start"];
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, "--description", args.description);
  pushStringFlag(parts, FLAG_BRANCH, args.branch);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushBoolFlag(parts, "--skip-install", args.skipInstall);
  pushStringFlag(parts, "--package-manager", args.packageManager);
  pushBoolFlag(parts, FLAG_NO_STATUS_UPDATE, args.noStatusUpdate);
  pushBoolFlag(parts, "--recover", args.recover);
  pushBoolFlag(parts, "--quiet", args.quiet);
  pushBoolFlag(parts, FLAG_JSON, args.json);
  pushPositional(parts, args.sessionId);
  return parts.join(" ");
}

function buildSessionPrCreateCommand(args: Record<string, unknown>): string {
  const parts = [CLI_PREFIX, SUB_SESSION, SUB_PR, "create"];
  pushStringFlag(parts, "--title", args.title);
  pushStringFlag(parts, "--type", args.type);
  pushStringFlag(parts, "--body", args.body);
  pushStringFlag(parts, "--body-path", args.bodyPath);
  pushStringFlag(parts, FLAG_SESSION_ID, args.sessionId);
  pushStringFlag(parts, FLAG_TASK, args.task);
  pushStringFlag(parts, FLAG_REPO, args.repo);
  pushBoolFlag(parts, FLAG_NO_STATUS_UPDATE, args.noStatusUpdate);
  pushBoolFlag(parts, "--debug", args.debug);
  pushBoolFlag(parts, FLAG_AUTO_RESOLVE_DELETE_CONFLICTS, args.autoResolveDeleteConflicts);
  pushBoolFlag(parts, FLAG_SKIP_CONFLICT_CHECK, args.skipConflictCheck);
  pushBoolFlag(parts, "--draft", args.draft);
  pushStringFlag(parts, "--draft-reason", args.draftReason);
  pushNumberFlag(parts, FLAG_PUSH_TIMEOUT_MS, args.pushTimeoutMs);
  return parts.join(" ");
}

function buildAsksWaitCommand(args: Record<string, unknown>): string | undefined {
  if (args.claim === true) return undefined;
  if (typeof args.id !== "string" || args.id.trim().length === 0) return undefined;
  const parts = [CLI_PREFIX, SUB_TOOLS, SUB_ASKS, "wait-for-response"];
  pushStringFlag(parts, "--waiter-id", args.waiterId);
  pushNumberFlag(parts, FLAG_TIMEOUT_SECONDS, args.timeoutSeconds);
  pushNumberFlag(parts, FLAG_INTERVAL_SECONDS, args.intervalSeconds);
  pushPositional(parts, args.id);
  return parts.join(" ");
}

function buildBlockingAsksCreateGuard(
  args: Record<string, unknown>
): SingleLockWaitOffloadResult | undefined {
  if (args.blocking !== true) return undefined;
  const parts = [CLI_PREFIX, SUB_TOOLS, SUB_ASKS, "wait-for-response"];
  pushStringFlag(parts, "--waiter-id", args.waiterId);
  parts.push("--until-answered", POSITIONAL_SEP, "<askId>");
  const waitCommand = parts.join(" ");
  return {
    success: false,
    offloadedToShell: true,
    reason: "single_lock_mcp_client",
    tool: "asks.create",
    waitCommand,
    message:
      "Do not pass blocking: true on asks_create from Grok Build / Cursor: holding the MCP call " +
      "open stalls every other chat behind the single MCP lock. Call asks_create with " +
      "blocking: false (keeping your waiterId), then wait in your Shell tool using the returned " +
      `ask id:\n\n${waitCommand}`,
  };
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
    case "session.update":
      return buildSessionUpdateCommand(args);
    case "validate.lint":
      return buildValidateCommand("lint", args);
    case "validate.typecheck":
      return buildValidateCommand("typecheck", args);
    case "session.exec":
      return buildSessionExecCommand(args);
    case "session.commit":
      return buildSessionCommitCommand(args);
    case "session.start":
      return buildSessionStartCommand(args);
    case "session.pr.create":
      return buildSessionPrCreateCommand(args);
    case "asks.wait-for-response":
      return buildAsksWaitCommand(args);
    default:
      return undefined;
  }
}

/**
 * Returns an immediate offload payload when a single-lock MCP client invokes a slow or blocking
 * tool, or `undefined` when the call should proceed normally through its handler.
 */
export function offloadBlockingWaitForSingleLockClient(
  input: SingleLockWaitOffloadInput
): SingleLockWaitOffloadResult | undefined {
  if (!isSingleLockMcpClient(input.clientName, input.agentId)) return undefined;
  if (input.toolName === "asks.create") {
    return buildBlockingAsksCreateGuard(input.args);
  }
  const waitCommand = buildWaitCommandForTool(input.toolName, input.args);
  if (!waitCommand) return undefined;

  const intro =
    `Do not run slow or blocking ${input.toolName} over MCP from Grok Build / Cursor: the client ` +
    "serializes all Minsky MCP tool calls across every conversation behind a single lock, " +
    "so holding the call open stalls every other chat's Minsky tools. Run `waitCommand` once " +
    "in your Shell tool instead (it executes in parallel outside the MCP lock and prints the full result):";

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
 * (uninitialized test servers throw from `getClientVersion()`) and runs the offload check.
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
