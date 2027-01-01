/**
 * Common provider contract and pure receipt translator for cloud workspaces.
 *
 * Adapters own process creation, environment selection, and connection mechanics. This module owns
 * the shared call shapes and correlates raw Claude and Codex receipts to a single launch without
 * carrying provider text, paths, URLs, addresses, briefs, or arbitrary messages into evidence.
 */

import { createHash } from "node:crypto";
import {
  isClaudeSessionId,
  type ClaudeCloudEvidence,
  type ClaudeCloudIssue,
  type ClaudeCloudOutcome,
} from "./claude-session";

export type CloudWorkspaceProviderId = "claude-cloud" | "codex-cloud";

export type CloudWorkspaceOperation = "start" | "send";

export interface CloudWorkspaceConversationEvent {
  launchId: string;
  conversationId: string;
}

export type CloudWorkspaceSessionCallback = (
  event: CloudWorkspaceConversationEvent
) => void | Promise<void>;

export interface CloudWorkspaceStartRequest {
  launchId: string;
  /** Absolute path to a trusted checkout on the controller. */
  directory: string;
  /** Saved provider environment ID, or `null` only to select the account default. */
  environmentId: string | null;
  brief: string;
}

export interface CloudWorkspaceConnectRequest {
  conversationId: string;
  /** Absolute path to a trusted checkout on the controller. */
  directory: string;
}

export interface CloudWorkspaceSendRequest {
  launchId: string;
  conversationId: string;
  /** Absolute path to a trusted checkout on the controller. */
  directory: string;
  brief: string;
}

export type CloudWorkspaceConnectStep = "session" | "device" | "key" | "send" | "join" | "network";

export type CloudWorkspaceConnectResult = {
  deviceName?: string;
  notes?: readonly string[];
} & (
  | { status: "connected"; address?: string; alreadyConnected: boolean }
  | { status: "failed"; failedStep: CloudWorkspaceConnectStep; message: string }
);

/** Matches `ClaudeCloudResult` in `src/adapters/shared/commands/session/claude-cloud.ts`. */
export type ClaudeWorkspaceResult = ClaudeCloudEvidence & {
  launchId: string;
  requestedAtMs: number;
  endedAtMs: number;
  notificationFailed: boolean;
};

export type CodexWorkspaceTurnOutcome =
  | "not_submitted"
  | "completed"
  | "provider_rejected"
  /** The request may have reached the provider; do not submit it again automatically. */
  | "interrupted_unconfirmed";

export type CodexWorkspaceTurnIssue =
  | "invalid_input"
  | "launch_failed"
  | "malformed_event"
  | "invalid_sequence"
  | "thread_mismatch"
  | "turn_mismatch"
  | "conflicting_terminal"
  | "missing_terminal"
  | "contradictory_exit"
  | "stream_interrupted";

export interface CodexWorkspaceTurnUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}

export interface CodexWorkspaceTurnEvidence {
  outcome: CodexWorkspaceTurnOutcome;
  conversationId?: string;
  /** Present only for an explicit `turn_id` on a turn event. */
  providerTurnId?: string;
  turnStarted: boolean;
  /** `null` when the process was killed or its exit status was never read. */
  exitCode: number | null;
  usage?: CodexWorkspaceTurnUsage;
  issues: CodexWorkspaceTurnIssue[];
}

export type CodexWorkspaceTurnResult = CodexWorkspaceTurnEvidence & {
  launchId: string;
  requestedAtMs: number;
  /** Time of `turn.started`, independent of process launch and observer latency. */
  startedAtMs?: number;
  endedAtMs: number;
  /** An observer callback threw or rejected, so the caller may not have recorded the event. */
  notificationFailed: boolean;
};

export type CloudWorkspaceProviderReceiptMap = {
  "claude-cloud": ClaudeWorkspaceResult;
  "codex-cloud": CodexWorkspaceTurnResult;
};

/**
 * Provider boundary shared by Claude and Codex cloud workspace adapters.
 *
 * `connect` is exposed separately so the caller reconnects the worker before each assignment
 * rather than coupling connection mechanics to `start` or `send`.
 */
export interface CloudWorkspaceProvider<
  TProvider extends CloudWorkspaceProviderId = CloudWorkspaceProviderId,
  TConnectResult extends CloudWorkspaceConnectResult = CloudWorkspaceConnectResult,
> {
  readonly provider: TProvider;
  start(
    request: CloudWorkspaceStartRequest,
    onSession: CloudWorkspaceSessionCallback
  ): Promise<CloudWorkspaceProviderReceiptMap[TProvider]>;
  connect(request: CloudWorkspaceConnectRequest): Promise<TConnectResult>;
  send(request: CloudWorkspaceSendRequest): Promise<CloudWorkspaceProviderReceiptMap[TProvider]>;
}

export type ClaudeWorkspaceProvider = CloudWorkspaceProvider<"claude-cloud">;
export type CodexWorkspaceProvider = CloudWorkspaceProvider<"codex-cloud">;
export type AnyCloudWorkspaceProvider = ClaudeWorkspaceProvider | CodexWorkspaceProvider;

export type CloudWorkspaceLaunchOutcome =
  | "not_submitted"
  | "rejected"
  | "created"
  | "accepted"
  | "turn_completed"
  | "uncertain";

export type CloudWorkspaceLaunchIssue =
  | ClaudeCloudIssue
  | CodexWorkspaceTurnIssue
  | "launch_mismatch"
  | "conversation_mismatch"
  | "missing_conversation"
  | "invalid_conversation_id"
  | "invalid_turn_id"
  | "notification_failed"
  | "operation_outcome_mismatch"
  | "unknown_outcome"
  | "unknown_issue";

export interface CloudWorkspaceLaunchCapabilities {
  checkoutVerified: false;
  pushed: false;
  databaseLogin: false;
}

export interface CloudWorkspaceLaunchEvidence {
  provider: CloudWorkspaceProviderId;
  operation: CloudWorkspaceOperation;
  launchId: string;
  outcome: CloudWorkspaceLaunchOutcome;
  conversationId?: string;
  /** Only an explicit UUID can be retained verbatim. */
  providerTurnId?: string;
  /** Stable SHA-256 of an explicit opaque turn ID. Never use it as a provider address. */
  providerTurnFingerprint?: string;
  requestedAtMs?: number;
  /** Present only when the provider observed turn start for this launch. */
  turnStartedAtMs?: number;
  /** Present only when the provider observed turn completion for this launch. */
  turnEndedAtMs?: number;
  exitCode: number | null;
  turnStarted: boolean;
  turnCompleted: boolean;
  notificationFailed: boolean;
  /** Provider receipts alone never establish checkout verification, a push, or a database login. */
  establishes: CloudWorkspaceLaunchCapabilities;
  usage?: CodexWorkspaceTurnUsage;
  issues: CloudWorkspaceLaunchIssue[];
}

export type CloudWorkspaceReceiptInput =
  | {
      provider: "claude-cloud";
      operation: CloudWorkspaceOperation;
      expectedLaunchId: string;
      expectedConversationId?: string;
      receipt: ClaudeWorkspaceResult;
    }
  | {
      provider: "codex-cloud";
      operation: CloudWorkspaceOperation;
      expectedLaunchId: string;
      expectedConversationId?: string;
      receipt: CodexWorkspaceTurnResult;
    };

const CODEX_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_TURN_ID = /^[A-Za-z0-9._:-]+$/;

const ISSUE_CONVERSATION_MISMATCH: CloudWorkspaceLaunchIssue = "conversation_mismatch";
const ISSUE_MISSING_CONVERSATION: CloudWorkspaceLaunchIssue = "missing_conversation";
const ISSUE_INVALID_CONVERSATION_ID: CloudWorkspaceLaunchIssue = "invalid_conversation_id";
const ISSUE_CONTRADICTORY_EXIT: CloudWorkspaceLaunchIssue = "contradictory_exit";
const ISSUE_NOTIFICATION_FAILED: CloudWorkspaceLaunchIssue = "notification_failed";
const ISSUE_STREAM_INTERRUPTED: CloudWorkspaceLaunchIssue = "stream_interrupted";
const ISSUE_INVALID_SEQUENCE: CloudWorkspaceLaunchIssue = "invalid_sequence";
const ISSUE_UNKNOWN_OUTCOME: CloudWorkspaceLaunchIssue = "unknown_outcome";
const ISSUE_UNKNOWN_ISSUE: CloudWorkspaceLaunchIssue = "unknown_issue";

const KNOWN_CLAUDE_OUTCOMES: ReadonlySet<string> = new Set<ClaudeCloudOutcome>([
  "not_submitted",
  "created",
  "accepted",
  "rejected",
  "unconfirmed",
]);

const KNOWN_CLAUDE_ISSUES: ReadonlySet<string> = new Set<ClaudeCloudIssue>([
  "invalid_input",
  "launch_failed",
  "terminal_required",
  "session_not_found",
  "session_archived",
  "provider_refused",
  "missing_session",
  "conflicting_session",
  "session_mismatch",
  "malformed_reply",
  "contradictory_reply",
  ISSUE_CONTRADICTORY_EXIT,
  ISSUE_STREAM_INTERRUPTED,
]);

const KNOWN_CODEX_OUTCOMES: ReadonlySet<string> = new Set<CodexWorkspaceTurnOutcome>([
  "not_submitted",
  "completed",
  "provider_rejected",
  "interrupted_unconfirmed",
]);

const KNOWN_CODEX_ISSUES: ReadonlySet<string> = new Set<CodexWorkspaceTurnIssue>([
  "invalid_input",
  "launch_failed",
  "malformed_event",
  ISSUE_INVALID_SEQUENCE,
  "thread_mismatch",
  "turn_mismatch",
  "conflicting_terminal",
  "missing_terminal",
  ISSUE_CONTRADICTORY_EXIT,
  ISSUE_STREAM_INTERRUPTED,
]);

const CLAUDE_REJECTION_BLOCKERS: ReadonlySet<CloudWorkspaceLaunchIssue> = new Set([
  ISSUE_STREAM_INTERRUPTED,
  "conflicting_session",
  "session_mismatch",
  "malformed_reply",
  "contradictory_reply",
  ISSUE_CONTRADICTORY_EXIT,
]);

const CODEX_REJECTION_BLOCKERS: ReadonlySet<CloudWorkspaceLaunchIssue> = new Set([
  ISSUE_STREAM_INTERRUPTED,
  "malformed_event",
  ISSUE_INVALID_SEQUENCE,
  "thread_mismatch",
  "turn_mismatch",
  "conflicting_terminal",
  "missing_terminal",
  ISSUE_CONTRADICTORY_EXIT,
]);

// A transport problem after spawn can leave real work running. Only preflight and
// launch refusals can support a claim that nothing reached the provider.
function beforeSubmission(issues: readonly CloudWorkspaceLaunchIssue[]): boolean {
  return issues.every((issue) => issue === "invalid_input" || issue === "launch_failed");
}

function noCapabilities(): CloudWorkspaceLaunchCapabilities {
  return { checkoutVerified: false, pushed: false, databaseLogin: false };
}

export function isValidConversationId(
  provider: CloudWorkspaceProviderId,
  value: unknown
): value is string {
  if (typeof value !== "string") return false;
  return provider === "claude-cloud" ? isClaudeSessionId(value) : CODEX_UUID.test(value);
}

function isValidTurnId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_TURN_ID.test(value);
}

// Provider-specific spellings can be indistinguishable from a private message or address.
function turnEvidence(id: string | undefined) {
  if (id === undefined) return {};
  if (CODEX_UUID.test(id)) return { providerTurnId: id };
  return { providerTurnFingerprint: createHash("sha256").update(id).digest("hex") };
}

function finiteMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeExitCode(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function sanitizeUsage(usage: unknown): CodexWorkspaceTurnUsage | undefined {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return undefined;
  const candidate = usage as Record<string, unknown>;
  const inputTokens = candidate["inputTokens"];
  const outputTokens = candidate["outputTokens"];
  const cachedInputTokens = candidate["cachedInputTokens"];
  if (!isNonNegativeInt(inputTokens) || !isNonNegativeInt(outputTokens)) return undefined;
  if (cachedInputTokens !== undefined && !isNonNegativeInt(cachedInputTokens)) return undefined;
  return cachedInputTokens === undefined
    ? { inputTokens, outputTokens }
    : { inputTokens, cachedInputTokens, outputTokens };
}

function addIssue(issues: CloudWorkspaceLaunchIssue[], issue: CloudWorkspaceLaunchIssue): void {
  if (!issues.includes(issue)) issues.push(issue);
}

function sanitizeIssues(
  rawIssues: unknown,
  allowed: ReadonlySet<string>
): { issues: CloudWorkspaceLaunchIssue[]; hasUnknown: boolean } {
  const issues: CloudWorkspaceLaunchIssue[] = [];
  let hasUnknown = false;
  if (!Array.isArray(rawIssues)) {
    return { issues: [ISSUE_UNKNOWN_ISSUE], hasUnknown: true };
  }
  for (const entry of rawIssues) {
    if (typeof entry === "string" && allowed.has(entry)) {
      addIssue(issues, entry as CloudWorkspaceLaunchIssue);
    } else {
      hasUnknown = true;
      addIssue(issues, ISSUE_UNKNOWN_ISSUE);
    }
  }
  return { issues, hasUnknown };
}

function resolveConversationId(
  provider: CloudWorkspaceProviderId,
  expectedConversationId: string | undefined,
  reportedConversationId: unknown,
  issues: CloudWorkspaceLaunchIssue[],
  suppressReportedOnConflict: boolean
): {
  conversationId: string | undefined;
  expectedValid: boolean;
  reportedValid: boolean;
  mismatch: boolean;
} {
  const expectedProvided = expectedConversationId !== undefined;
  const expectedValid = expectedProvided && isValidConversationId(provider, expectedConversationId);
  const reportedProvided = reportedConversationId !== undefined;
  const reportedValid = reportedProvided && isValidConversationId(provider, reportedConversationId);

  let mismatch = false;
  if (reportedProvided && !reportedValid) {
    addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
  }
  if (expectedValid && reportedValid && reportedConversationId !== expectedConversationId) {
    mismatch = true;
    addIssue(issues, ISSUE_CONVERSATION_MISMATCH);
  }

  let conversationId: string | undefined;
  if (expectedValid) {
    conversationId = expectedConversationId;
  } else if (reportedValid && !suppressReportedOnConflict) {
    conversationId = reportedConversationId;
  }

  return { conversationId, expectedValid, reportedValid, mismatch };
}

function translateClaudeReceipt(
  input: Extract<CloudWorkspaceReceiptInput, { provider: "claude-cloud" }>
): CloudWorkspaceLaunchEvidence {
  const { operation, expectedLaunchId, expectedConversationId, receipt } = input;
  const { issues, hasUnknown } = sanitizeIssues(receipt.issues, KNOWN_CLAUDE_ISSUES);
  const notificationFailed = receipt.notificationFailed === true;
  if (notificationFailed) addIssue(issues, ISSUE_NOTIFICATION_FAILED);

  const exitCode = normalizeExitCode(receipt.exitCode);
  const requestedAtMs = finiteMs(receipt.requestedAtMs);
  const hasConflictIssue =
    issues.includes("conflicting_session") || issues.includes("session_mismatch");
  const conv = resolveConversationId(
    "claude-cloud",
    expectedConversationId,
    receipt.sessionId,
    issues,
    hasConflictIssue
  );

  const rawOutcome = receipt.outcome;
  let outcome: CloudWorkspaceLaunchOutcome = "uncertain";

  if (!KNOWN_CLAUDE_OUTCOMES.has(rawOutcome)) {
    addIssue(issues, ISSUE_UNKNOWN_OUTCOME);
  } else if (rawOutcome === "not_submitted") {
    if (exitCode !== null) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    const clean =
      exitCode === null &&
      receipt.sessionId === undefined &&
      beforeSubmission(issues) &&
      !notificationFailed &&
      !hasUnknown &&
      !conv.mismatch &&
      !issues.includes(ISSUE_INVALID_CONVERSATION_ID);
    outcome = clean ? "not_submitted" : "uncertain";
  } else if (rawOutcome === "rejected") {
    if (expectedConversationId !== undefined && !conv.expectedValid) {
      addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
    }
    if (exitCode === null || exitCode === 0) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    const hasBlocker = issues.some((issue) => CLAUDE_REJECTION_BLOCKERS.has(issue));
    const clean =
      exitCode !== null &&
      exitCode !== 0 &&
      !notificationFailed &&
      !hasUnknown &&
      !hasBlocker &&
      !conv.mismatch &&
      !issues.includes(ISSUE_INVALID_CONVERSATION_ID);
    outcome = clean ? "rejected" : "uncertain";
  } else if (rawOutcome === "created" || rawOutcome === "accepted") {
    const expectedOperation: CloudWorkspaceOperation = rawOutcome === "created" ? "start" : "send";
    if (operation !== expectedOperation) addIssue(issues, "operation_outcome_mismatch");
    if (operation === "send" && expectedConversationId === undefined) {
      addIssue(issues, ISSUE_MISSING_CONVERSATION);
    } else if (expectedConversationId !== undefined && !conv.expectedValid) {
      addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
    }
    if (receipt.sessionId === undefined) addIssue(issues, ISSUE_MISSING_CONVERSATION);
    if (exitCode !== 0) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    if (issues.length === 0 && conv.reportedValid) {
      outcome = rawOutcome;
    }
  } else if (expectedConversationId !== undefined && !conv.expectedValid) {
    addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
  }

  return {
    provider: "claude-cloud",
    operation,
    launchId: expectedLaunchId,
    outcome,
    ...(conv.conversationId !== undefined ? { conversationId: conv.conversationId } : {}),
    ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
    exitCode,
    turnStarted: false,
    turnCompleted: false,
    notificationFailed,
    establishes: noCapabilities(),
    issues,
  };
}

function translateCodexReceipt(
  input: Extract<CloudWorkspaceReceiptInput, { provider: "codex-cloud" }>
): CloudWorkspaceLaunchEvidence {
  const { operation, expectedLaunchId, expectedConversationId, receipt } = input;
  const { issues, hasUnknown } = sanitizeIssues(receipt.issues, KNOWN_CODEX_ISSUES);
  const notificationFailed = receipt.notificationFailed === true;
  if (notificationFailed) addIssue(issues, ISSUE_NOTIFICATION_FAILED);

  const exitCode = normalizeExitCode(receipt.exitCode);
  const requestedAtMs = finiteMs(receipt.requestedAtMs);
  const hasThreadConflict = issues.includes("thread_mismatch") || issues.includes("turn_mismatch");
  const conv = resolveConversationId(
    "codex-cloud",
    expectedConversationId,
    receipt.conversationId,
    issues,
    hasThreadConflict
  );

  let providerTurnId: string | undefined;
  if (receipt.providerTurnId !== undefined) {
    if (isValidTurnId(receipt.providerTurnId)) {
      providerTurnId = receipt.providerTurnId;
    } else {
      addIssue(issues, "invalid_turn_id");
    }
  }

  const rawOutcome = receipt.outcome;
  const rawTurnStarted = receipt.turnStarted === true;
  let outcome: CloudWorkspaceLaunchOutcome = "uncertain";

  if (!KNOWN_CODEX_OUTCOMES.has(rawOutcome)) {
    addIssue(issues, ISSUE_UNKNOWN_OUTCOME);
  } else if (rawOutcome === "not_submitted") {
    if (exitCode !== null) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    if (rawTurnStarted) addIssue(issues, ISSUE_INVALID_SEQUENCE);
    const clean =
      exitCode === null &&
      receipt.conversationId === undefined &&
      receipt.providerTurnId === undefined &&
      beforeSubmission(issues) &&
      !rawTurnStarted &&
      !notificationFailed &&
      !hasUnknown &&
      !conv.mismatch &&
      !issues.includes(ISSUE_INVALID_CONVERSATION_ID) &&
      !issues.includes("invalid_turn_id");
    outcome = clean ? "not_submitted" : "uncertain";
  } else if (rawOutcome === "provider_rejected") {
    if (expectedConversationId !== undefined && !conv.expectedValid) {
      addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
    }
    if (rawTurnStarted) addIssue(issues, ISSUE_INVALID_SEQUENCE);
    if (exitCode === null || exitCode === 0) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    const hasBlocker = issues.some((issue) => CODEX_REJECTION_BLOCKERS.has(issue));
    const clean =
      exitCode !== null &&
      exitCode !== 0 &&
      !notificationFailed &&
      !hasUnknown &&
      !hasBlocker &&
      !conv.mismatch &&
      !issues.includes(ISSUE_INVALID_CONVERSATION_ID) &&
      !issues.includes("invalid_turn_id");
    outcome = clean ? "rejected" : "uncertain";
  } else if (rawOutcome === "completed") {
    if (operation === "send" && expectedConversationId === undefined) {
      addIssue(issues, ISSUE_MISSING_CONVERSATION);
    } else if (expectedConversationId !== undefined && !conv.expectedValid) {
      addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
    }
    if (receipt.conversationId === undefined) addIssue(issues, ISSUE_MISSING_CONVERSATION);
    if (!rawTurnStarted) addIssue(issues, ISSUE_INVALID_SEQUENCE);
    if (exitCode !== 0) addIssue(issues, ISSUE_CONTRADICTORY_EXIT);
    if (issues.length === 0 && conv.reportedValid) {
      outcome = "turn_completed";
    }
  } else if (expectedConversationId !== undefined && !conv.expectedValid) {
    addIssue(issues, ISSUE_INVALID_CONVERSATION_ID);
  }

  const identityTrusted =
    conv.reportedValid &&
    (expectedConversationId === undefined || conv.expectedValid) &&
    !conv.mismatch &&
    !hasThreadConflict &&
    rawOutcome !== "not_submitted";
  const turnStarted = identityTrusted && KNOWN_CODEX_OUTCOMES.has(rawOutcome) && rawTurnStarted;
  const turnCompleted = outcome === "turn_completed";
  const turnStartedAtMs = turnStarted ? finiteMs(receipt.startedAtMs) : undefined;
  const turnEndedAtMs = turnCompleted ? finiteMs(receipt.endedAtMs) : undefined;
  const usage = identityTrusted ? sanitizeUsage(receipt.usage) : undefined;
  const turnIdentity = identityTrusted ? turnEvidence(providerTurnId) : {};

  return {
    provider: "codex-cloud",
    operation,
    launchId: expectedLaunchId,
    outcome,
    ...(conv.conversationId !== undefined ? { conversationId: conv.conversationId } : {}),
    ...turnIdentity,
    ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
    ...(turnStartedAtMs !== undefined ? { turnStartedAtMs } : {}),
    ...(turnEndedAtMs !== undefined ? { turnEndedAtMs } : {}),
    exitCode,
    turnStarted,
    turnCompleted,
    notificationFailed,
    establishes: noCapabilities(),
    ...(usage !== undefined ? { usage } : {}),
    issues,
  };
}

/**
 * Purely correlates a raw provider receipt with the expected launch and conversation identities.
 *
 * A receipt for a different launch or conversation, a failed identity notification, an unknown
 * outcome or issue, or a contradictory exit status leaves the outcome `uncertain`. Only allowlisted
 * evidence fields are copied so provider prose, paths, URLs, addresses, and briefs cannot pass.
 */
export function translateCloudWorkspaceReceipt(
  input: CloudWorkspaceReceiptInput
): CloudWorkspaceLaunchEvidence {
  const { provider, operation, expectedLaunchId, expectedConversationId, receipt } = input;
  const safeExpectedConversationId = isValidConversationId(provider, expectedConversationId)
    ? expectedConversationId
    : undefined;

  if (typeof expectedLaunchId !== "string" || expectedLaunchId.trim() === "") {
    return {
      provider,
      operation,
      launchId: "",
      outcome: "uncertain",
      ...(safeExpectedConversationId !== undefined
        ? { conversationId: safeExpectedConversationId }
        : {}),
      exitCode: null,
      turnStarted: false,
      turnCompleted: false,
      notificationFailed: false,
      establishes: noCapabilities(),
      issues: ["invalid_input"],
    };
  }

  if (receipt.launchId !== expectedLaunchId) {
    return {
      provider,
      operation,
      launchId: expectedLaunchId,
      outcome: "uncertain",
      ...(safeExpectedConversationId !== undefined
        ? { conversationId: safeExpectedConversationId }
        : {}),
      exitCode: null,
      turnStarted: false,
      turnCompleted: false,
      notificationFailed: false,
      establishes: noCapabilities(),
      issues: ["launch_mismatch"],
    };
  }

  return input.provider === "claude-cloud"
    ? translateClaudeReceipt(input)
    : translateCodexReceipt(input);
}
