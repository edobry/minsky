/**
 * Task Dispatch Recover Command (mt#2831)
 *
 * Server-side detect/classify/prepare half of the subagent dispatch
 * auto-recovery protocol. Server-side code cannot spawn harness subagents
 * (the Agent tool only exists in the main agent's context — see the mt#2831
 * spec's "Plan decision"), so this command does NOT dispatch anything. Given
 * a task whose most recent subagent dispatch has gone silent, it:
 *
 *   1. Captures session state — git-diff presence (dirty file count, commits
 *      ahead of base), and `.minsky/sessions/<id>/handoff.md` presence, via
 *      the same DISPATCH_RECOVERY_PROBE shape mt#2646's `session.status
 *      probe:true` uses.
 *   2. Classifies the dispatch per the subagent-outcome taxonomy
 *      (`packages/domain/src/session/dispatch-recovery-classifier.ts`):
 *      committed-no-pr / partial-committed-handoff-written /
 *      partial-uncommitted-no-handoff / crashed-no-output.
 *   3. Returns a ready-to-dispatch, session-bound continuation prompt plus a
 *      structured state summary — the ORCHESTRATING AGENT is responsible for
 *      redispatching that prompt verbatim (see the /orchestrate skill's
 *      "Dispatch watchdog and resume protocol" section and
 *      `.minsky/hooks/inject-dispatch-watchdog.ts`).
 *
 * All actions are recorded in `subagent_invocations` via
 * `SubagentDispatchTracker.recordDispatchRecoveryAttempt`, with retry
 * linkage (`resumedFromInvocationId` / `attemptNumber`) so a resumed
 * dispatch's history stays attached to the original.
 *
 * The 2-attempt bound is enforced HERE, server-side, by reading the latest
 * invocation's `attemptNumber` — a third recover call for the same original
 * dispatch chain is refused and an escalation package is returned instead of
 * a continuation prompt. This is deliberate: the bound must not depend on an
 * agent remembering to stop retrying.
 *
 * A healthy (not-yet-stale) in-flight dispatch is left untouched — see
 * `status: "healthy"` below (the false-positive-kill acceptance test).
 *
 * When the tracker itself is unavailable (mt#3017) — no persistence
 * configured, or the DB connection did not resolve within
 * `registry-setup.ts`'s bounded init timeout — this command does NOT return
 * a bare error. It degrades to `status: "tracker-unavailable"` plus a
 * `manualFallback` block naming the concrete git/gh commands an operator can
 * run by hand to reach the SAME classification the automated path would
 * have computed (see `buildTrackerUnavailableResponse`).
 *
 * ## Closing a dispatch by hand (mt#5610)
 *
 * With `closeReason` the command ends the record of a dispatch its owner has
 * settled, and does nothing else. See `./dispatch-close.ts`.
 *
 * ### Covers
 * - mt#5610: a dispatch whose work is outside the session workspace. If the task
 *   spec names a handoff note there and it was written since the dispatch
 *   started, the result is `finished`. If the agent type never changes files,
 *   the result is `indeterminate`. Neither uses up an attempt or returns a
 *   continuation prompt. See `assessSilentDispatch`.
 * - API drops mid-dispatch (the dispatch goes silent with no further commits
 *   AND no session-scoped MCP tool-call activity — see mt#3086 below).
 * - Watchdog stalls (>= the stale window with no commit or tool-call activity).
 * - mt#3086: a genuinely alive-but-quiet dispatch (working locally — reading
 *   code, running tests, no commit yet) is NOT misclassified as dead, because
 *   the staleness check also consults `presence_claims` session-grain
 *   activity (refreshed by every MCP tool call the subagent makes that
 *   touches its own session — see `computeDispatchStaleness`'s docstring
 *   for the full mechanism and why this stands in for the harness
 *   transcript JSONL mtime, which is unreachable here).
 * - mt#3149: a dispatch with an open PR or commits ahead of base is NEVER
 *   classified `crashed-no-output`, including at the 2-attempt-bound
 *   escalate path — the probe (git status, commits-ahead, PR state) is now
 *   built and consulted BEFORE that check, not only on the "recover" branch,
 *   so an escalation can no longer echo a stale/pessimistic-default DB
 *   `outcome` value for a row that was never actually re-classified against
 *   live state (see `classifyDispatchRecoveryState`'s docstring and the
 *   escalate branch below for the full incident and fix).
 * - mt#3193: a dispatch working entirely through non-MCP harness tools
 *   (`Read`/`Edit`/`Write`/`Glob`/`Grep` — no commit, no MCP tool call) is
 *   NOT misclassified as dead, because the staleness check ALSO consults a
 *   workspace-mtime signal (dirty-file filesystem timestamps in the session's
 *   git working tree — see `computeDispatchStaleness`'s docstring and
 *   `@minsky/domain/session/workspace-activity` for the full mechanism).
 * - mt#3193: a dispatch whose task is IN-REVIEW with a still-open (or draft)
 *   PR is returned as `healthy` UNCONDITIONALLY (before the staleness check
 *   even runs) — idling on review is the DESIRED state there, and "no
 *   commits for a while" inverts the signal if treated as staleness. See the
 *   IN-REVIEW + open-PR gate below.
 *
 * ### Does NOT cover
 * - Work delivered outside the workspace by an agent type that can change files,
 *   when the spec names no handoff note, or when this server runs on another
 *   machine than the worker did. That still reads `crashed-no-output`; the
 *   continuation prompt says to look for the output first.
 * - Semantically-wrong-but-alive work — a subagent that is actively
 *   producing commits but going in the wrong direction. That is the
 *   reviewer's job (`minsky-reviewer[bot]`), not this command's.
 * - Rate-limit storms — repeated `rate-limited` outcomes are the
 *   `SubagentDispatchTracker.getEscalation()` "daily" tier's job (see
 *   `subagent-dispatch-cadence.mdc`); this command's staleness check does
 *   not distinguish "silently dead" from "silently rate-limited" — an
 *   orchestrator who suspects rate-limiting should check the cadence
 *   escalation tier before treating a stale read as a kill signal (per
 *   memory `5f2154cd`, "long-paused subagent != dead subagent").
 * - A dispatch that makes literally ZERO Minsky-MCP-routed tool calls AND
 *   writes/touches ZERO files in its workspace for an entire stale window
 *   (e.g. stuck inside one very long non-MCP subprocess call, or a pure-
 *   reasoning stretch) — this remains invisible to every signal here,
 *   commit-, presence-, or workspace-mtime-based (mt#3086's originally
 *   documented residual blind spot, narrowed but not closed by mt#3193).
 * - A `SendMessage`-resumed continuation of an ALREADY-CLOSED invocation row
 *   (`endedAt` set before the resume) — this command returns `not-in-flight`
 *   before ever reaching the staleness check for that case (see
 *   `computeDispatchStaleness`'s docstring for the SendMessage-resume
 *   confound in full, including the case where it DOES stay visible).
 * - The full periodic sweep the dispatch-watchdog producer performs
 *   (`src/cockpit/dispatch-watchdog.ts`), including its `system_events`
 *   activity signal — this command's on-demand staleness check uses
 *   dispatch-start-time, last-commit-time, (mt#3086) presence-claim
 *   activity, and (mt#3193) workspace-mtime activity, but not
 *   `system_events` (see `computeDispatchStaleness`'s docstring for the
 *   documented tradeoff). mt#3172/mt#3193: the watchdog producer's OWN
 *   staleness computation now ALSO consults presence-claim and
 *   workspace-mtime activity (via the same shared helpers this command
 *   uses) — the two staleness checks are no longer divergent on those
 *   signals, even though the watchdog's `system_events` signal is still not
 *   consulted here, and the watchdog's IN-REVIEW+open-PR exclusion is a
 *   separate (parallel, not shared-code) implementation of the same rule
 *   this command's gate enforces.
 *
 * @see mt#2831 — this task
 * @see mt#3086 — false-positive staleness fix + double-dispatch race documentation
 * @see mt#3149 — false-positive crashed-no-output fix (PR/commit liveness at escalate time)
 * @see mt#3172 — extracted the presence-claim lookup into a shared helper and
 *   wired it into the watchdog PRODUCER's own staleness computation too
 * @see mt#3193 — workspace-mtime signal + IN-REVIEW-with-open-PR healthy gate
 * @see mt#2646 — dispatch-watchdog detection + `dispatch-recovery-probe.ts`
 * @see mt#2512 — kill+redispatch doctrine (no mid-flight correction)
 *
 * ## CLI shell-completion note (mt#2831 R1 NB #2)
 *
 * `taskId` does NOT appear in `src/generated/completion-manifest.json`'s
 * `dispatch-recover` entry. This is NOT a gap specific to this command — it is
 * the completion-manifest generator's pre-existing, uniform "positionals are
 * invisible" limitation (confirmed via `walkCommand` in
 * `scripts/build-completion-manifest.ts`, which reads only `cmd.options`,
 * never Commander's `cmd.registeredArguments`). This command has exactly one
 * required param and no `tasks-customizations.ts` entry, so the CLI bridge's
 * DEFAULT (`useFirstRequiredParamAsArgument: true`,
 * `src/adapters/shared/bridges/cli/command-customization-manager.ts`)
 * promotes `taskId` to a Commander positional argument, not a `--task-id`
 * flag. The same gap is visible today for `tasks.deps.list` /
 * `tasks.deps.tree` (their manifest entries show `--task` — the legacy alias
 * OPTION — and `--verbose`/`--max-depth`, but never their canonical
 * `<task-id>` positional). `minsky tasks dispatch-recover <taskId>` works
 * correctly from the shell; only its TAB-completion is affected, identically
 * to every other uncustomized single-required-param command.
 */
import { homedir } from "os";
import { stat } from "fs/promises";
import { z } from "zod";
import type {
  CommandExecutionContext,
  CommandParameterMap,
  InferParams,
} from "../../command-registry";
import { log } from "@minsky/shared/logger";
import type { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";
import type { SessionProviderInterface, SessionRecord } from "@minsky/domain/session/types";
import { directionsField, type DirectionFieldDeps } from "./direction-field";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { resolveSessionDirectory } from "@minsky/domain/session/resolve-session-directory";
import {
  buildDispatchRecoveryProbe,
  parseCommitsAheadOutput,
  parseDefaultBranchRef,
  DISPATCH_RECOVERY_PROBE_HANDOFF_MAX_LINES,
  type DispatchRecoveryProbeResult,
  type DispatchRecoveryProbeGitStatus,
} from "@minsky/domain/session/dispatch-recovery-probe";
import { parseGitPorcelainV1 } from "../../git-porcelain";
import {
  computeDispatchStaleness,
  assessSilentDispatch,
  buildDispatchRecoveryContinuationPrompt,
  describeDispatchStalenessForMessage,
  DISPATCH_RECOVERY_STALE_MS,
  DISPATCH_PROGRESS_STALE_MS,
  isReadOnlyAgentType,
} from "@minsky/domain/session/dispatch-recovery-classifier";
import { findDeclaredHandoff, type DeclaredHandoff } from "@minsky/domain/session/declared-handoff";
import {
  identifyDispatchCloser,
  resolveDispatchOwner,
} from "@minsky/domain/session/dispatch-ownership";
import {
  conversationIdFromAgentId,
  resolveCallerActorId,
} from "@minsky/domain/agent-identity/index";
import { resolveLastPresenceActivityAtMs } from "@minsky/domain/session/presence-activity";
import { resolveLastWorkspaceMtimeAtMs } from "@minsky/domain/session/workspace-activity";
import {
  resolveTaskClaimLiveness,
  type TaskClaimLivenessResult,
} from "@minsky/domain/session/task-claim-liveness";
import type { PromptType } from "@minsky/domain/session/prompt-generation";
import { resolveAgentHarness } from "@minsky/domain/runtime/harness-detection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { closeDispatch, describeCloseCall } from "./dispatch-close";
import { readRulePointer } from "../read-rule-pointer";

// ---------------------------------------------------------------------------
// Git-ops seam (mt#2831) — injectable so unit tests never spawn real git.
// ---------------------------------------------------------------------------

export type DispatchRecoveryGitStatus = DispatchRecoveryProbeGitStatus;

/** Real vs. injected process/filesystem access the command needs. Default impl uses Bun.spawn + Bun.file. */
export interface DispatchRecoveryGitOps {
  status(sessionDir: string): Promise<DispatchRecoveryGitStatus>;
  lastCommitAtMs(sessionDir: string): Promise<number | null>;
  detectDefaultBranch(sessionDir: string): Promise<string | null>;
  commitsAheadOfBase(sessionDir: string, baseBranch: string): Promise<number | null>;
  readHandoff(sessionDir: string, sessionId: string): Promise<string | null>;
}

async function runGit(args: string[], cwd: string): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return { code: proc.exitCode ?? 1, stdout };
}

// ---------------------------------------------------------------------------
// Activity-signal seam (mt#3086) — injectable so unit tests never spawn real
// Postgres. Real vs. injected access to the tool-call-activity liveness
// signal `computeDispatchStaleness` now consults alongside commit activity.
// ---------------------------------------------------------------------------

/**
 * Real vs. injected access to the presence-claim-derived tool-call-activity
 * signal (mt#3086). See `computeDispatchStaleness`'s docstring
 * (`@minsky/domain/session/dispatch-recovery-classifier`) for why this
 * signal — not the harness transcript JSONL mtime — is what the staleness
 * check consults, and for the documented residual blind spot.
 */
export interface DispatchRecoveryActivityOps {
  /**
   * Ms epoch of the most recent `presence_claims` refresh for the given
   * Minsky session (subject_kind = "session"), or null when unavailable
   * (no persistence provider, no DB connection, no claim ever written for
   * this session — e.g. every tool call so far omitted `task`/`sessionId`,
   * or the dispatch is brand new).
   */
  lastPresenceActivityAtMs(subagentSessionId: string): Promise<number | null>;
  /**
   * Ms epoch of the freshest dirty-file mtime in the session's git working
   * tree (mt#3193), or null when unavailable (workspace missing, not a git
   * repo, no dirty files, or every dirty path failed to `stat`). See
   * `resolveLastWorkspaceMtimeAtMs` (`@minsky/domain/session/workspace-activity`)
   * for the full mechanism and its documented residual blind spot — this is
   * the signal that closes the "non-MCP harness-tool activity" gap
   * `lastPresenceActivityAtMs` alone leaves open (presence-claims only
   * refresh on Minsky-MCP-routed tool calls).
   */
  lastWorkspaceMtimeAtMs(sessionDir: string): Promise<number | null>;
  /**
   * mt#3121: TASK-grain claim liveness. Does an actor OTHER THAN `callerActorId`
   * hold a fresh presence claim on `taskId`? Distinct from the session-grain
   * signals above: those answer "is the dispatched subagent working in THIS
   * session"; this answers "is a PEER conversation still engaged with the TASK",
   * which is the blind spot that let dispatch-recover green-light redispatching
   * into a live actor's workspace. Returns a structured `cause` (never a parsed
   * reason string) per the ask#6273 / mem#749 four-branch ruling.
   */
  taskClaimLiveness(taskId: string, callerActorId: string | null): Promise<TaskClaimLivenessResult>;
}

/**
 * Real implementation: delegates to the shared
 * `resolveLastPresenceActivityAtMs` helper
 * (`@minsky/domain/session/presence-activity`, mt#3172 extraction) to read
 * the session-grain `presence_claims` row(s) for `subagentSessionId` and
 * return the freshest `lastRefreshedAt` across all actors that have touched
 * this session (an MCP tool call from EITHER the subagent itself or, in
 * principle, another actor sharing the workspace — in practice a session
 * workspace has exactly one active occupant, so this is effectively "did the
 * subagent make any Minsky-routed tool call recently"). Fail-open — see the
 * shared helper's docstring for the full posture; this command and the
 * dispatch-watchdog producer (`src/cockpit/dispatch-watchdog.ts`) now share
 * the identical query instead of maintaining two copies of it.
 */
export function createRealDispatchRecoveryActivityOps(
  getPersistenceProvider: () => unknown
): DispatchRecoveryActivityOps {
  return {
    async lastPresenceActivityAtMs(subagentSessionId) {
      const provider = getPersistenceProvider() as
        | { getDatabaseConnection?: () => Promise<unknown> }
        | undefined;
      return resolveLastPresenceActivityAtMs(subagentSessionId, provider, {
        source: "tasks.dispatch-recover",
      });
    },
    // mt#3193: delegates to the shared `resolveLastWorkspaceMtimeAtMs` helper
    // (`@minsky/domain/session/workspace-activity`) — dirty-file mtime in the
    // session's git working tree, closing the non-MCP-harness-tool gap
    // `lastPresenceActivityAtMs` alone leaves open.
    async lastWorkspaceMtimeAtMs(sessionDir) {
      return resolveLastWorkspaceMtimeAtMs(sessionDir, {
        source: "tasks.dispatch-recover",
      });
    },
    // mt#3121: delegates to the shared `resolveTaskClaimLiveness` helper —
    // task-grain presence claims, excluding the caller's own, classified into
    // the contested / read-failure / no-fresh-claim four-branch verdict.
    async taskClaimLiveness(taskId, callerActorId) {
      const provider = getPersistenceProvider() as
        | { getDatabaseConnection?: () => Promise<unknown> }
        | undefined;
      return resolveTaskClaimLiveness(taskId, callerActorId, provider, {
        source: "tasks.dispatch-recover",
      });
    },
  };
}

/**
 * Looks for the handoff note the task spec asks for outside the workspace
 * (mt#5610), written since the dispatch started. Injectable, so unit tests touch
 * neither a real spec nor the disk.
 */
export type FindDeclaredHandoff = (
  taskId: string,
  startedAtMs: number
) => Promise<DeclaredHandoff | null>;

/** Real implementation: the spec from the task service, the time from the local disk. */
export function createRealDeclaredHandoffFinder(
  getTaskService: () => TaskServiceInterface
): FindDeclaredHandoff {
  return async (taskId, startedAtMs) => {
    try {
      const { content } = await getTaskService().getTaskSpecContent(taskId);
      return await findDeclaredHandoff({
        spec: content,
        taskId,
        startedAtMs,
        homeDir: homedir(),
        modifiedAtMs: async (filePath) => {
          try {
            return (await stat(filePath)).mtimeMs;
          } catch {
            // intentional-swallow: a note that is not there is the ordinary answer
            return null;
          }
        },
      });
    } catch (err) {
      log.warn("[tasks.dispatch-recover] could not look for a declared handoff note", {
        taskId,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  };
}

/** Real git-ops implementation (Bun.spawn + Bun.file). Mirrors `src/adapters/mcp/session-workspace.ts`'s probe wiring (mt#2646). */
export function createRealDispatchRecoveryGitOps(): DispatchRecoveryGitOps {
  return {
    async status(sessionDir) {
      const { code, stdout } = await runGit(["status", "--porcelain=v1"], sessionDir);
      return parseGitPorcelainV1(code === 0 ? stdout : "");
    },
    async lastCommitAtMs(sessionDir) {
      try {
        const { code, stdout } = await runGit(["log", "-1", "--format=%ct"], sessionDir);
        if (code !== 0) return null;
        const epochSeconds = Number.parseInt(stdout.trim(), 10);
        return Number.isFinite(epochSeconds) ? epochSeconds * 1000 : null;
      } catch {
        return null;
      }
    },
    async detectDefaultBranch(sessionDir) {
      try {
        const { code, stdout } = await runGit(
          ["symbolic-ref", "refs/remotes/origin/HEAD"],
          sessionDir
        );
        if (code !== 0) return null;
        return parseDefaultBranchRef(stdout);
      } catch {
        return null;
      }
    },
    async commitsAheadOfBase(sessionDir, baseBranch) {
      try {
        const { code, stdout } = await runGit(
          ["rev-list", "--count", `origin/${baseBranch}..HEAD`],
          sessionDir
        );
        return code === 0 ? parseCommitsAheadOutput(stdout) : null;
      } catch {
        return null;
      }
    },
    async readHandoff(sessionDir, sessionId) {
      try {
        const handoffPath = `${sessionDir}/.minsky/sessions/${sessionId}/handoff.md`;
        const file = Bun.file(handoffPath);
        return (await file.exists()) ? await file.text() : null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Whether a PR `state` (as recorded on the session record / probe) represents
 * a still-open (or draft) PR — i.e. one whose existence is direct, positive
 * evidence the dispatch pushed something (mt#3149 SC1/SC2). A draft PR still
 * required a push to create, so it counts. `null`/`undefined`/`"closed"`/
 * `"merged"` are not live — no PR, or a PR that no longer represents
 * in-flight work.
 */
export function isLivePrState(state: string | null | undefined): boolean {
  return state === "open" || state === "draft";
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

const tasksDispatchRecoverParams = {
  taskId: {
    schema: z.string(),
    description:
      'Task ID whose most recent subagent dispatch should be probed for recovery (e.g. "mt#2831").',
    required: true,
  },
  closeReason: {
    schema: z.string().trim().min(1),
    description:
      "Close the dispatch instead of recovering it: how it was settled, in one sentence. For a " +
      "dispatch you have already dealt with, so that the watchdog stops reporting it. Records who " +
      "closed it, when and why, and uses up no recovery attempt. Only the conversation that " +
      "dispatched it, or a person at a terminal, may close it.",
    required: false,
  },
  sessionId: {
    schema: z.string().trim().min(1),
    description:
      "With closeReason: the session of the dispatch to close, as the watchdog's note shows it " +
      "(full id or its first 8 or more characters). Needed only when the task has open " +
      "dispatches in several sessions.",
    required: false,
  },
  callerActorId: {
    schema: z.string(),
    description:
      "mt#3121: the caller's resolved agentId (ADR-006), used to EXCLUDE the caller's own " +
      "task-grain presence claims from the contested check so a caller is never flagged as its " +
      "own peer. Server-injected for this tool from the resolved MCP identity (src/mcp/server.ts) " +
      "— not normally supplied by hand. Absent on the CLI path (no MCP identity), where a caller " +
      "writes no presence claims, so there is no self to exclude.",
    required: false,
    // Server-injected only (src/mcp/server.ts) — hide it from the CLI surface so it
    // is not advertised as a hand-passable flag (reviewer PR #2683 R1 non-blocking).
    cliHidden: true,
    // Server-injected on the MCP path too (mt#4579).
    mcpHidden: true,
  },
} satisfies CommandParameterMap;

export interface DispatchRecoveryEscalationAttempt {
  invocationId: string;
  attemptNumber: number;
  startedAt: string;
  outcome: string | null;
}

/**
 * Map the ORIGINAL dispatch's stored `agentType` (e.g. "implementer",
 * "refactorer") to the `PromptType` used to re-generate a guard-valid
 * continuation prompt via `generateSubagentPrompt` (mt#2947).
 *
 * The recovery narrative built by `buildDispatchRecoveryContinuationPrompt`
 * is always write/commit-oriented (see its per-classification instructions —
 * "commit them", "create the PR", "drive it to convergence"). The
 * "review"/"audit" `PromptType` shapes force a READ-ONLY operating envelope
 * and OMIT commit/PR instructions entirely (`generateSinglePrompt`'s
 * `type === "review" | "audit"` branches) — using either here would ship a
 * prompt that both tells the agent to commit AND tells it commits are
 * structurally denied. So only the write-capable prompt types
 * ("implementation" / "refactor" / "cleanup") are honored; anything else
 * (an unmapped/legacy agent type, or one that maps to "review"/"audit")
 * falls back to "implementation" — the common shape for git-diff-tracked
 * session work, which is exactly what this recovery classifier is scoped to
 * (see the module header's "Covers" list).
 */
export function promptTypeForRecovery(
  agentType: string,
  agentTypeToPromptType: Record<string, PromptType>
): PromptType {
  const mapped = agentTypeToPromptType[agentType];
  return mapped === "refactor" || mapped === "cleanup" ? mapped : "implementation";
}

/**
 * Structured guidance for the manual state-capture an operator/orchestrator
 * can run when the tracker is unavailable and automated classification
 * cannot proceed (mt#3017 SC3). Mirrors the exact commands
 * `createRealDispatchRecoveryGitOps` runs and the exact decision table
 * `classifyDispatchRecoveryState` (`packages/domain/src/session/
 * dispatch-recovery-classifier.ts`) applies, so a human following these
 * steps arrives at the SAME classification the automated path would have
 * computed.
 */
export interface DispatchRecoveryManualFallback {
  message: string;
  steps: string[];
  classificationGuide: string;
  retryGuidance: string;
}

/**
 * The SC3 degraded-response shape for a genuinely-unavailable tracker
 * (mt#3017). Exported as a named type — rather than left inline on
 * `buildTrackerUnavailableResponse`'s return signature — so a caller that
 * parses `tasks.dispatch-recover` results can narrow on the
 * `status: "tracker-unavailable"` discriminant against a stable contract
 * (mt#3017 R1 NON-BLOCKING #2). Not (yet) folded into a full discriminated
 * union across every `status` value this command can return
 * (`healthy` / `recover` / `escalate` / `contested` / `finished` / `indeterminate` /
 * `closed` / `not-closed` / `not-in-flight` / `no-dispatch` / `tracker-unavailable`) — that broader typing pass is out of scope for
 * this fix, which only introduces the new shape.
 */
export interface DispatchRecoveryTrackerUnavailableResult {
  success: false;
  status: "tracker-unavailable";
  error: string;
  taskId: string;
  sessionId: string | null;
  sessionDir: string | null;
  manualFallback: DispatchRecoveryManualFallback;
}

/**
 * Build the SC3 degraded response for a genuinely-unavailable tracker
 * (mt#3017). Distinct from a bare `{ success: false, error }` — names
 * concrete manual fallback steps so an operator isn't stuck when the
 * automated recovery path can't run.
 *
 * Best-effort resolves the session workspace via the SESSION provider (an
 * independent lookup path from the tracker — `getSessionByTaskId`), so the
 * guidance can point at a concrete session/workspace when available instead
 * of only generic instructions.
 */
export async function buildTrackerUnavailableResponse(
  taskId: string,
  getSessionProvider: () => Promise<SessionProviderInterface>
): Promise<DispatchRecoveryTrackerUnavailableResult> {
  let fallbackSessionId: string | null = null;
  let fallbackSessionDir: string | null = null;
  try {
    const sessionProvider = await getSessionProvider();
    const sessionRecord = await sessionProvider.getSessionByTaskId(taskId);
    if (sessionRecord) {
      fallbackSessionId = sessionRecord.sessionId;
      fallbackSessionDir = await resolveSessionDirectory(sessionRecord.sessionId, sessionProvider);
    }
  } catch {
    // Best-effort — the session provider is a separate dependency from the
    // tracker; a failure here just means the guidance falls back to fully
    // generic instructions below rather than naming a concrete workspace.
  }

  const workspaceHint = fallbackSessionDir
    ? `the session workspace at ${fallbackSessionDir}`
    : `the session workspace (resolve it via session_get(task: "${taskId}") or session_list first)`;

  return {
    success: false,
    status: "tracker-unavailable" as const,
    error: "Subagent dispatch tracker unavailable — cannot look up invocation history.",
    taskId,
    sessionId: fallbackSessionId,
    sessionDir: fallbackSessionDir,
    manualFallback: {
      message:
        `Automatic recovery cannot run: the subagent dispatch tracker could not be reached ` +
        `(no persistence configured, or the server's tracker-initialization timeout was hit). ` +
        `To manually assess ${taskId}'s dispatch, inspect ${workspaceHint} and run:`,
      steps: [
        "git status --porcelain=v1  (any staged/unstaged/untracked entries = a dirty tree)",
        "git log -1 --format=%ct  (timestamp of the last commit; compare to now for staleness)",
        ".minsky/sessions/<sessionId>/handoff.md  (does a handoff note already exist?)",
        "git rev-list --count origin/<base-branch>..HEAD  (commits ahead of base = unmerged work landed)",
        "gh pr view  (if a PR was opened: is it still open, and what's the latest review state?)",
      ],
      // No `no-workspace` line here, deliberately (mt#3894). This guide walks an operator
      // through inspecting a SESSION WORKSPACE by hand, and every step above reads one — so the
      // class that means "there was no workspace" cannot be reached down this path. Recorded
      // rather than silently omitted, since an unexplained gap in an enumeration of the enum
      // reads as an oversight.
      classificationGuide:
        "dirty tree + handoff.md present -> partial-committed-handoff-written; " +
        "dirty tree, no handoff.md -> partial-uncommitted-no-handoff (the class most likely to " +
        "need attention — stranded work with no note); " +
        "clean tree, commits ahead of base -> committed-no-pr (drive an already-open PR to " +
        "convergence, or create one if none exists); " +
        "clean tree, no commits ahead -> crashed-no-output, unless the work is not meant to show " +
        "there: an agent that only reads (an auditor, a reviewer) leaves a clean tree when it " +
        "finishes too, and a task spec can send its output elsewhere. Check for a report or a " +
        "handoff note first; redispatch only if there is none.",
      retryGuidance:
        "Retry tasks.dispatch-recover shortly — the tracker retries its DB connection on every " +
        "call and typically becomes available within seconds of a server restart.",
    },
  };
}

export function createTasksDispatchRecoverCommand(
  getSessionProvider: () => Promise<SessionProviderInterface>,
  getTaskService: () => TaskServiceInterface,
  /**
   * Async (mt#3017) — `registry-setup.ts`'s `getTracker` AWAITS an in-flight
   * DB-connection resolution (bounded by a timeout) rather than returning
   * null immediately on every call that races the async init. This closes
   * the root-cause race that produced "Subagent dispatch tracker
   * unavailable" on the very first call after a process restart even though
   * the DB was healthy. A `null` return here now means the tracker is
   * GENUINELY unavailable (no persistence configured, or the DB connection
   * did not resolve within the timeout) — see the `tracker-unavailable`
   * degraded-response branch below for what the caller gets in that case.
   */
  getTracker: () => Promise<SubagentDispatchTracker | null>,
  /**
   * Optional (mt#3086) — used to build the real `DispatchRecoveryActivityOps`
   * (presence-claim liveness signal) when `deps.activityOps` is not injected.
   * Best-effort: when omitted or when it throws/returns an unusable provider,
   * `createRealDispatchRecoveryActivityOps`'s own try/catch degrades to
   * `lastPresenceActivityAtMs` always resolving null — the staleness check
   * simply falls back to its pre-mt#3086 behavior (commit + dispatch-start
   * only), never a hard failure.
   */
  getPersistenceProvider: () => unknown = () => undefined,
  deps: {
    getDirectionDeps?: () => DirectionFieldDeps;
    gitOps?: DispatchRecoveryGitOps;
    activityOps?: DispatchRecoveryActivityOps;
    /** mt#5610: evidence of work delivered outside the workspace. */
    findDeclaredHandoff?: FindDeclaredHandoff;
    /** mt#5610: whether a person is at the keyboard of a command-line call. */
    isInteractiveTerminal?: () => boolean;
    now?: () => Date;
    staleMs?: number;
    /** mt#3952: bound beyond which presence/dispatch-start activity alone no longer counts as healthy. */
    progressStaleMs?: number;
  } = {}
) {
  const gitOps = deps.gitOps ?? createRealDispatchRecoveryGitOps();
  const activityOps =
    deps.activityOps ?? createRealDispatchRecoveryActivityOps(getPersistenceProvider);
  const findHandoff = deps.findDeclaredHandoff ?? createRealDeclaredHandoffFinder(getTaskService);
  const isInteractiveTerminal = deps.isInteractiveTerminal ?? (() => Boolean(process.stdin.isTTY));
  const now = deps.now ?? (() => new Date());
  const staleMs = deps.staleMs ?? DISPATCH_RECOVERY_STALE_MS;
  const progressStaleMs = deps.progressStaleMs ?? DISPATCH_PROGRESS_STALE_MS;

  return {
    id: "tasks.dispatch-recover",
    name: "dispatch-recover",
    description:
      "Server-side detect/classify/prepare for a died/stalled subagent dispatch (mt#2831): " +
      "captures session state, classifies the outcome, and returns a ready-to-dispatch " +
      "continuation prompt. Does NOT dispatch anything — the caller must redispatch the " +
      "returned prompt via the Agent tool. A healthy in-flight dispatch is left untouched " +
      '(returns status: "healthy") — as of mt#3086 this check ALSO consults recent ' +
      "presence-claim (session-scoped MCP tool-call) activity, not just commits, so a " +
      "dispatch that is quietly working (reading code, running tests, no commit yet) is " +
      "no longer misclassified as dead; see the activitySource field on a healthy result " +
      '("commit" | "presence" | "dispatch-start") for which signal decided it. mt#3952: presence alone no longer holds a healthy verdict indefinitely; see progressNote on a recover/escalate result. Refuses a ' +
      '3rd attempt for the same dispatch chain (returns status: "escalate"). mt#5610: a dispatch ' +
      "whose work would not show in its workspace is not called dead and uses up no attempt: " +
      'status "finished" when the handoff note its task spec names outside the workspace was ' +
      'written since it started, "indeterminate" for an agent type that never changes files ' +
      "(auditor, reviewer, Explore, Plan). Pass closeReason to close a dispatch you have " +
      'settled (returns status: "closed"); that ends the watchdog\'s note. mt#3121: if a ' +
      "DIFFERENT actor holds a fresh TASK-grain presence claim (a peer conversation actively " +
      'working the task), returns status: "contested" WITHOUT consuming an attempt, since ' +
      "redispatching would collide with that live actor. If the " +
      "dispatch tracker itself is unavailable, degrades to actionable manual-recovery " +
      'guidance instead of a bare error (returns status: "tracker-unavailable"). ' +
      'An "escalate" result is NOT a finding that the dispatch is dead — it only means the ' +
      "2-attempt auto-resume bound is reached. Its `escalation.probe` carries the live " +
      "workspace state (dirtyFileCount, gitStatus, commitsAheadOfBase, handoff, PR) plus " +
      "`workspaceMtimeAgoMs`; those are the signals that distinguish a dispatch editing " +
      "uncommitted files from a dead one, whereas push/PR/review activity cannot (mt#3204). " +
      "CAUTION (mt#3958): `workspaceMtimeAgoMs` only advances on a DIRTY-FILE WRITE — an " +
      "agent that is reading code, running tests, or otherwise working without touching the " +
      "working tree produces no write, so this clock reads 'no recent writes,' NOT 'no " +
      "agent.' Do not treat a large `workspaceMtimeAgoMs` alone as evidence of death; it is " +
      "silent in exactly the state a live-but-reading agent produces. " +
      "DOUBLE-DISPATCH RACE WINDOW (mt#3086): calling this on a dispatch that is actually " +
      "still alive and then redispatching attempt N+1 anyway (e.g. after a false-positive " +
      "or a hasty manual override) puts TWO agents in the SAME Minsky session workspace " +
      "at once. Observed symptoms from the originating incident: uncommitted work " +
      "appearing that the new attempt didn't write, a merge conflict resolving and " +
      "committing out from under the new attempt between two of its own status checks, a " +
      '`git push` rejected as "remote already at a newer commit," and a PR already ' +
      "existing with the same diagnosis the new attempt was about to produce. Both " +
      "attempts CAN converge on a correct end state (idempotent work + luck), but this is " +
      "not guaranteed — treat any of these symptoms as a signal to stop and check whether " +
      "another attempt is genuinely still running before continuing. " +
      "To investigate subagent outcomes (outcome classes, escalation thresholds, SQL " +
      `queries), ${readRulePointer("subagent-dispatch-cadence")}.`,
    parameters: tasksDispatchRecoverParams,
    execute: async (
      params: InferParams<typeof tasksDispatchRecoverParams>,
      context?: CommandExecutionContext
    ) => {
      const { normalizeTaskIdInput } = await import("@minsky/domain/tasks/commands/shared-helpers");
      const taskId = normalizeTaskIdInput(params.taskId);

      if (params.closeReason) {
        return await closeDispatch({
          taskId,
          closeReason: params.closeReason,
          sessionId: params.sessionId,
          closer: identifyDispatchCloser({
            callerInterface: context?.interface,
            callerAgentId: resolveCallerActorId(params.callerActorId),
            interactiveTerminal: isInteractiveTerminal(),
          }),
          now: now(),
          tracker: await getTracker(),
        });
      }

      // Scope to the SAME task-status window the dispatch-watchdog producer flags
      // (`computeDispatchWatchdogFlags`, src/cockpit/dispatch-watchdog.ts): only
      // IN-PROGRESS/IN-REVIEW tasks have a dispatch worth recovering. A stale
      // subagent_invocations row for a task that has since gone DONE/CLOSED/BLOCKED
      // (or was never advanced past TODO/PLANNING) is not a live recovery target —
      // refuse before touching the tracker, rather than probing/classifying state
      // for a task no dispatch is actually running against.
      let taskStatus: string | undefined;
      try {
        taskStatus = await getTaskService().getTaskStatus(taskId);
      } catch {
        taskStatus = undefined; // fail-open: an unresolvable status does not block recovery
      }
      if (taskStatus && taskStatus !== "IN-PROGRESS" && taskStatus !== "IN-REVIEW") {
        return {
          success: true,
          status: "not-in-flight" as const,
          taskId,
          message:
            `Task ${taskId} is in status ${taskStatus}, not IN-PROGRESS/IN-REVIEW — no dispatch ` +
            `is currently expected to be running against it. Nothing to recover.`,
        };
      }

      const tracker = await getTracker();
      if (!tracker) {
        // Internal wiring detail (which factory, which timeout) belongs in the
        // DEBUG log, not the operator-facing manualFallback text (mt#3017 R1
        // NON-BLOCKING #1) — see registry-setup.ts's getTracker for the
        // memoized-promise + bounded-timeout implementation this traces to.
        log.debug(
          "[tasks.dispatch-recover] getTracker() returned null — degrading to manual fallback",
          {
            taskId,
          }
        );
        return await buildTrackerUnavailableResponse(taskId, getSessionProvider);
      }

      const latest = await tracker.getLatestInvocationForTask(taskId);
      if (!latest) {
        return {
          success: true,
          status: "no-dispatch" as const,
          taskId,
          message: `No subagent_invocations row found for ${taskId} — nothing to recover.`,
        };
      }

      if (latest.endedAt) {
        return {
          success: true,
          status: "not-in-flight" as const,
          taskId,
          outcome: latest.outcome,
          message:
            `The most recent dispatch for ${taskId} already has an endedAt timestamp — it was ` +
            `already classified (outcome: ${latest.outcome}), not silently stuck. Nothing to recover.`,
        };
      }

      const subagentSessionId = latest.subagentSessionId;
      if (!subagentSessionId) {
        return {
          success: false,
          error: `Latest invocation for ${taskId} has no subagentSessionId — cannot resolve a session workspace to probe.`,
          taskId,
        };
      }

      const sessionProvider = await getSessionProvider();
      let sessionDir: string;
      let sessionRecord: SessionRecord | null;
      try {
        sessionRecord = await sessionProvider.getSession(subagentSessionId);
        sessionDir = await resolveSessionDirectory(subagentSessionId, sessionProvider);
      } catch (err) {
        return {
          success: false,
          error: `Could not resolve session workspace for ${subagentSessionId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          taskId,
        };
      }

      // ── IN-REVIEW + open-PR gate: idling on review is the DESIRED state. ─────────────
      // mt#3193: a dispatch whose task is IN-REVIEW with a still-open (or draft) PR
      // has already shipped its output and is correctly doing nothing while waiting
      // on `minsky-reviewer[bot]` — "no commits for a while" is the EXPECTED signal
      // there, not a stall. Checked BEFORE the staleness gate (not folded into
      // computeDispatchStaleness as another activity signal) because this is a
      // suppression based on WHAT STATE the dispatch is in, not evidence of recent
      // activity — the whole point is that a healthy PR-idle dispatch may have NO
      // recent activity at all. See the mt#3193 spec's second false-positive source:
      // four dispatches were flagged simultaneously in one run, all IN-REVIEW with an
      // open PR, all correctly idle.
      const openPr = isLivePrState(sessionRecord?.pullRequest?.state);
      if (taskStatus === "IN-REVIEW" && openPr) {
        return {
          success: true,
          status: "healthy" as const,
          taskId,
          sessionId: subagentSessionId,
          staleForMs: 0,
          activitySource: "in-review-open-pr" as const,
          message:
            `Task ${taskId} is IN-REVIEW with an open PR` +
            `${sessionRecord?.pullRequest?.number ? ` (#${sessionRecord.pullRequest.number})` : ""} — ` +
            `waiting on review is the expected idle state, not a stall. No action taken.`,
        };
      }

      // ── Staleness gate: a healthy in-flight dispatch is left untouched. ──────────────
      // mt#3086: consults presence-claim activity ALONGSIDE commit activity — a
      // dispatch that is genuinely alive but quiet (reading code, running tests,
      // making session-scoped MCP tool calls with no commit yet) is no longer
      // misclassified as dead. mt#3193: ALSO consults workspace-mtime activity
      // (dirty-file filesystem timestamps) — closing the gap where a dispatch
      // working entirely through non-MCP harness tools (Read/Edit/Write/Glob/Grep)
      // produces neither a commit nor a presence-claim refresh. See
      // computeDispatchStaleness's docstring for the full signal rationale and the
      // documented residual blind spot.
      const lastCommitAtMs = await gitOps.lastCommitAtMs(sessionDir);
      const lastPresenceActivityAtMs =
        await activityOps.lastPresenceActivityAtMs(subagentSessionId);
      const lastWorkspaceMtimeAtMs = await activityOps.lastWorkspaceMtimeAtMs(sessionDir);
      const startedAtMs = latest.startedAt.getTime();
      const staleness = computeDispatchStaleness(
        startedAtMs,
        lastCommitAtMs,
        now().getTime(),
        staleMs,
        lastPresenceActivityAtMs,
        lastWorkspaceMtimeAtMs,
        progressStaleMs
      );

      if (!staleness.stale) {
        const activityDescription =
          staleness.activitySource === "presence"
            ? "recent tool-call activity (no commit yet)"
            : staleness.activitySource === "commit"
              ? "a recent commit"
              : staleness.activitySource === "workspace-mtime"
                ? "recent file-write activity (no commit or MCP tool-call yet)"
                : "no activity beyond dispatch start (still within the stale window)";
        return {
          success: true,
          status: "healthy" as const,
          taskId,
          sessionId: subagentSessionId,
          staleForMs: staleness.staleForMs,
          activitySource: staleness.activitySource,
          message:
            `Dispatch for ${taskId} has ${activityDescription} (last activity ` +
            `${staleness.staleForMs}ms ago, below the ${staleMs}ms stale window) — treated as ` +
            `healthy, no action taken.`,
        };
      }

      // ── Contested gate (mt#3121, revised mt#3958): a live PEER holds a fresh
      // task-grain claim, OR the claim store could not be checked. ───────────────────
      // The dispatch is silent (past the stale window), but "silent subagent in THIS
      // session" is not "nobody is working this TASK". Consult task-grain claims, excluding
      // the caller's own, and refuse to green-light recover/redispatch when another actor is
      // live — the double-dispatch collision this task prevents (mt#3718). A claim-store READ
      // FAILURE fails CLOSED here (contested), unlike the session-grain presence signal above
      // which fails open, because this gate protects the destructive redispatch decision.
      //
      // mt#3958: `taskClaimLiveness` can also come back `unavailable` — the store was never
      // successfully QUERIED at all (no provider, no connection, no repo, or an unnormalizable
      // task id), which used to collapse into the SAME value a genuinely empty read returns
      // (`no-fresh-claim`) and so silently green-lit recovery. This was the mt#3812
      // double-dispatch's mechanism. `unavailableReason: "no-provider"` is the one case that
      // keeps the old abstain-and-proceed behavior — a CLI/test context legitimately running
      // without persistence is not evidence of a peer, live or dead. Every other reason
      // ("no-connection", "no-repo", "invalid-subject") means an attempt to look was made and
      // did not complete, so it fails closed exactly like "read-failure".
      //
      // Checked BEFORE the probe and the attempt logic so the attempt counter is NOT consumed
      // on the contested path (SC3).
      const taskClaim = await activityOps.taskClaimLiveness(taskId, params.callerActorId ?? null);
      const taskClaimFailsClosed =
        taskClaim.cause === "contested" ||
        taskClaim.cause === "read-failure" ||
        (taskClaim.cause === "unavailable" && taskClaim.unavailableReason !== "no-provider");
      if (taskClaimFailsClosed) {
        const peerNote =
          taskClaim.cause === "contested"
            ? `Another actor (${taskClaim.peerActorId}) holds a fresh task-grain presence claim ` +
              `(last refreshed ${taskClaim.peerLastRefreshedAt}) — a peer conversation is actively ` +
              `working this task.`
            : taskClaim.cause === "read-failure"
              ? `The task-grain presence store could not be read, so peer activity cannot be ruled ` +
                `out; failing closed rather than risk a redispatch collision.`
              : `The task-grain presence store could not be checked (${taskClaim.unavailableReason}), ` +
                `so peer activity cannot be ruled out; failing closed rather than risk a redispatch ` +
                `collision.`;
        return {
          success: true,
          status: "contested" as const,
          taskId,
          sessionId: subagentSessionId,
          cause: taskClaim.cause,
          unavailableReason: taskClaim.unavailableReason ?? null,
          peerActorId: taskClaim.peerActorId ?? null,
          peerLastRefreshedAt: taskClaim.peerLastRefreshedAt ?? null,
          message:
            `Dispatch for ${taskId} is silent, but this is NOT a green light to recover. ${peerNote} ` +
            `Redispatching now would put a second agent into a live actor's session workspace (the ` +
            `mt#3086/mt#3718 double-dispatch race). No attempt was consumed. Surface this to the ` +
            `operator: confirm the peer is genuinely done (message it via SendMessage, or check its ` +
            `session) before any manual recovery.`,
        };
      }

      // ── Build the probe (git-diff presence, commits-ahead, handoff.md, PR). ─────────
      // mt#3149: this block was MOVED ABOVE the 2-attempt-bound check below (it used
      // to run only on the "recover" path, AFTER that check). That ordering was the
      // actual root cause of the mt#3149 incident: once a dispatch reached its 2nd
      // stale classification, the code took the escalate branch and returned WITHOUT
      // EVER calling `gitOps.commitsAheadOfBase` or looking at `sessionRecord.pullRequest`
      // — it just echoed whatever `outcome` was already stored on the DB row, which for
      // a row created by a prior recovery attempt is a hardcoded PESSIMISTIC DEFAULT
      // (`"crashed-no-output"`, see `recordDispatchRecoveryAttempt` below), never a real,
      // live-probed classification. This was NOT a "wrong ref/worktree" bug in the git
      // probe itself (the probe code was correct) — the probe was simply never reached
      // for the escalate case. Computing it here, unconditionally, before either branch
      // is decided, closes that gap for both paths.
      const gitStatus = await gitOps.status(sessionDir);
      const baseBranch =
        sessionRecord?.pullRequest?.baseBranch ?? (await gitOps.detectDefaultBranch(sessionDir));
      const commitsAheadOfBase = baseBranch
        ? await gitOps.commitsAheadOfBase(sessionDir, baseBranch)
        : null;
      const handoffFileContent = await gitOps.readHandoff(sessionDir, subagentSessionId);

      const probe: DispatchRecoveryProbeResult = buildDispatchRecoveryProbe({
        session: subagentSessionId,
        gitStatus,
        commitsAheadOfBase,
        baseBranch,
        pr: {
          number: sessionRecord?.pullRequest?.number ?? null,
          url: sessionRecord?.pullRequest?.url ?? null,
          state: sessionRecord?.pullRequest?.state ?? null,
          // Live review-thread fetch is intentionally out of scope for this on-demand
          // command (see module header "Does NOT cover") — the continuation prompt
          // instructs the resumed agent to check review state itself once redispatched.
          latestReview: null,
          reviewFetchError: null,
        },
        handoffFileContent,
        handoffMaxLines: DISPATCH_RECOVERY_PROBE_HANDOFF_MAX_LINES,
      });

      // mt#3149 SC1/SC2: an open (or draft) PR is direct, positive evidence of prior
      // output, consulted INDEPENDENTLY of `commitsAheadOfBase` — see
      // `classifyDispatchRecoveryState`'s docstring for the full rationale.
      const hasOpenPr = isLivePrState(probe.pr.state);
      const hasLivenessEvidence = hasOpenPr || (probe.commitsAheadOfBase ?? 0) > 0;

      const attemptNumber = latest.attemptNumber ?? 1;
      const chain = attemptNumber > 1 ? await tracker.getInvocationChainForTask(taskId) : [latest];

      // mt#5610: a handoff note counts from the start of the ORIGINAL attempt. A resumed
      // attempt starts later than work the first one may already have delivered.
      const workspaceShowsNothing = probe.dirtyFileCount === 0 && !hasLivenessEvidence;
      const original = chain.find((row) => row.id === latest.resumedFromInvocationId) ?? latest;
      const assessment = assessSilentDispatch({
        dirtyFileCount: probe.dirtyFileCount,
        commitsAheadOfBase: probe.commitsAheadOfBase,
        handoffExists: probe.handoff.exists,
        hasOpenPr,
        agentType: latest.agentType,
        declaredHandoff:
          workspaceShowsNothing || isReadOnlyAgentType(latest.agentType)
            ? await findHandoff(taskId, original.startedAt.getTime())
            : null,
      });

      // ── Nothing to recover from the workspace: no attempt, no prompt (mt#5610). ──────
      // Decided before the attempt bound, so that neither branch below records anything.
      if (assessment.kind !== "recoverable") {
        const closeCall = describeCloseCall(taskId, subagentSessionId);
        const message =
          assessment.kind === "finished"
            ? `The workspace shows no work by the dispatch for ${taskId}, but the handoff note its ` +
              `task spec names was written after it started: ${assessment.evidence.path} ` +
              `(${new Date(assessment.evidence.writtenAtMs).toISOString()}). Read it. If the work is ` +
              `done, close the dispatch: ${closeCall}. If the note says work remains, close it and ` +
              `dispatch the rest.`
            : `The dispatch for ${taskId} is silent, and its workspace cannot tell why: an agent of ` +
              `type ${latest.agentType} changes no files, so it leaves the same workspace whether ` +
              `it finished or stopped early. Look for its report in the conversation that dispatched ` +
              `it. Once you know, close the dispatch: ${closeCall}. If there is no report, dispatch ` +
              `the work again afterwards.`;
        return {
          success: true,
          status: assessment.kind,
          taskId,
          sessionId: subagentSessionId,
          agentType: latest.agentType,
          attemptNumber,
          stateSummary: probe,
          ...(assessment.kind === "finished"
            ? {
                handoff: {
                  path: assessment.evidence.path,
                  writtenAt: new Date(assessment.evidence.writtenAtMs).toISOString(),
                },
              }
            : {}),
          message: `${message} No recovery attempt was used.`,
        };
      }
      const { classification } = assessment;

      // ── 2-attempt bound: refuse a 3rd attempt, return an escalation package. ─────────
      if (attemptNumber >= 2) {
        const rows = chain.length > 0 ? chain : [latest];
        // mt#3149 SC1/SC2: the LATEST row is still open (`endedAt` unset) — its stored
        // `outcome` was never produced by a live classification (see the probe-ordering
        // comment above), so substitute the classification just computed from THIS
        // call's live probe. Every OTHER (already-closed) row in the chain keeps its
        // stored outcome, since those genuinely were classified — with a live probe —
        // at closure time.
        const attempts: DispatchRecoveryEscalationAttempt[] = rows.map((row) => ({
          invocationId: row.id,
          attemptNumber: row.attemptNumber ?? 1,
          startedAt: row.startedAt.toISOString(),
          outcome: row.id === latest.id ? classification : (row.outcome ?? null),
        }));

        // mt#3149 R1 BLOCKING: persist the corrected classification onto the LATEST
        // (still-open) row too — not just the response payload above. Without this,
        // `subagent_invocations.outcome` for this row keeps reading the stale
        // pessimistic-default value until the eventual SubagentStop overwrites it,
        // so downstream consumers (debug.systemInfo's `subagentDispatches` aggregates,
        // `SubagentDispatchTracker.getEscalation()`'s cadence thresholds) would keep
        // seeing a false `crashed-no-output`/`partial-uncommitted-no-handoff` in the
        // meantime — the exact "falsely-confident derived field" pathology this task
        // exists to fix, just relocated from the response to the DB. Deliberately
        // OMITS `endedAt` (the row stays open — this dispatch has not actually
        // stopped, only gone quiet) so the eventual SubagentStop can still close it
        // out normally; `recordSubagentInvocation`'s UPDATE path leaves a column
        // untouched when the input omits it (see `_buildUpdateFields`). Best-effort:
        // a persistence failure here must not break the escalation response itself.
        if (classification !== latest.outcome) {
          try {
            await tracker.recordSubagentInvocation({
              id: latest.id,
              taskId,
              subagentSessionId,
              agentType: latest.agentType,
              suggestedModel: latest.suggestedModel,
              startedAt: latest.startedAt,
              outcome: classification,
              summary:
                `Corrected from stale outcome '${latest.outcome}' to '${classification}' by a ` +
                `live re-probe at 2-attempt-bound escalation (mt#3149) — row left open ` +
                `(not ended) pending the eventual SubagentStop.`,
            });
          } catch (err) {
            log.warn("[tasks.dispatch-recover] Failed to persist corrected escalation outcome", {
              taskId,
              invocationId: latest.id,
              classification,
              error: getLoggableErrorSummary(err),
            });
          }
        }

        // mt#3149 SC4: distinguish "we observed it die" (this command never has a
        // process-level signal — only workspace/PR proxies, so that phrase is never
        // accurate) from "we saw no activity in the window," and do not recommend
        // redispatch-into-the-same-session on the weaker signal — especially not when
        // there IS positive evidence (an open PR, or commits ahead) that the dispatch
        // produced real output and may simply be between tool calls or wrapping up.
        //
        // mt#3204: the probe above is computed unconditionally but was previously
        // DISCARDED on this path — the caller received prose and nothing else, while
        // the message told it to "verify independently (check for further pushes,
        // PR/review activity)". Every item on that list is a PROXY that goes quiet in
        // exactly the state being tested: an agent editing files it has not committed
        // yet produces no pushes, no PR events and no reviews, so those signals read
        // identically to death precisely when the dispatch is alive and working. The
        // workspace signals (uncommitted files, last file-write time) are the only
        // discriminating ones available here, so surface them BOTH in the payload and
        // inline in the message — a caller that reads only the message still gets the
        // deciding fact.
        const workspaceMtimeAgoMs =
          lastWorkspaceMtimeAtMs === null
            ? null
            : // Clamped at 0 (PR #2316 R1): a future-dated mtime — clock skew on a
              // network filesystem, or a file touched between the mtime read and
              // this `now()` — would otherwise render "last written -500ms ago" in
              // operator-facing text. Zero reads as "just now", which is the honest
              // interpretation of a not-yet-elapsed interval.
              Math.max(0, now().getTime() - lastWorkspaceMtimeAtMs);
        const workspaceSummary =
          probe.dirtyFileCount > 0
            ? `The workspace has ${probe.dirtyFileCount} uncommitted file(s) ` +
              `(${probe.gitStatus.staged.length} staged, ` +
              `${probe.gitStatus.unstaged.length} modified, ` +
              `${probe.gitStatus.untracked.length} untracked)${
                workspaceMtimeAgoMs === null ? "" : `, last written ${workspaceMtimeAgoMs}ms ago`
              } — this dispatch has in-flight work.`
            : `The workspace tree is clean (no uncommitted files)${
                workspaceMtimeAgoMs === null
                  ? "."
                  : // mt#3958 SC4: a clean tree with a large workspaceMtimeAgoMs is NOT
                    // evidence of death — the clock only moves on a dirty-file write, so
                    // an agent that is reading, planning, or running tests without
                    // writing produces no signal here and reads identically to dead.
                    `; last file-write ${workspaceMtimeAgoMs}ms ago (this is a NO-WRITES-` +
                    `RECENTLY signal, not a no-agent signal — a dispatch that is reading ` +
                    `code or running tests writes no dirty file and looks identical here).`
              }`;
        const verifyGuidance =
          `To decide whether it is still alive, read the \`probe\` field on this result: ` +
          `\`dirtyFileCount\` / \`gitStatus\` and \`workspaceMtimeAgoMs\` are the ` +
          `DISCRIMINATING signals — but \`workspaceMtimeAgoMs\` only advances on a dirty-file ` +
          `WRITE (mt#3958); a dispatch that is reading, planning, or testing writes nothing and ` +
          `so reads as "no recent writes," which is NOT the same claim as "no agent." Push, PR ` +
          `and review activity CANNOT distinguish "working locally with uncommitted changes" ` +
          `from "dead" — do not decide on those alone. Messaging the agent directly ` +
          `(SendMessage) is also definitive; a parent conversation's OWN transcript mtime is ` +
          `NOT evidence either way for a dispatched subagent — check ` +
          `<session-dir>/subagents/agent-*.jsonl instead (see user-preferences.mdc §Probe ` +
          `before claiming a shared resource).`;

        // mt#3952: names which signal starved the dispatch — "silent" (no activity signal
        // at all) vs "active but not progressing" (presence kept it looking alive while
        // no commit/file-write happened) — so a caller reading only `message` still gets
        // the distinction, not just the workspace snapshot above.
        const progressNote = describeDispatchStalenessForMessage(staleness);

        const message = (
          hasLivenessEvidence
            ? `Dispatch for ${taskId} went quiet again after a prior auto-resume ` +
              `(attempt ${attemptNumber}) — no activity was observed in the stale window. ` +
              `This is NOT confirmed death: the dispatch has ${
                hasOpenPr && probe.pr.number
                  ? `an open PR (#${probe.pr.number})`
                  : `${probe.commitsAheadOfBase ?? 0} commit(s) ahead of base`
              }, positive evidence it produced real output. ${workspaceSummary} ` +
              `Do NOT redispatch the continuation prompt into this session on the strength ` +
              `of this escalation alone — doing so risks running two agents against the same ` +
              `workspace/branch at once. ${verifyGuidance}`
            : `Dispatch for ${taskId} has gone silent again after a prior auto-resume ` +
              `(attempt ${attemptNumber}) — no PR and no commits were observed in ` +
              `the stale window. This reflects an absence of observed output, not a confirmed ` +
              `process crash. ${workspaceSummary} The 2-attempt bound is reached — no further ` +
              `auto-resume will be attempted. An operator/orchestrator decision is needed: ` +
              `diagnose why this dispatch keeps stalling (repeated infra failure? a task that ` +
              `genuinely exceeds a single dispatch's capacity? rate-limiting — check ` +
              `SubagentDispatchTracker.getEscalation() before assuming death) before retrying ` +
              `manually. ${verifyGuidance}`
        ).concat(progressNote ? ` ${progressNote}` : "");

        return {
          success: true,
          status: "escalate" as const,
          taskId,
          sessionId: subagentSessionId,
          escalation: {
            taskId,
            attempts,
            hasLivenessEvidence,
            message,
            progressNote,
            // mt#3204: the probe the caller needs in order to perform the
            // "verify independently" step the message asks for.
            probe,
            workspaceMtimeAtMs: lastWorkspaceMtimeAtMs,
            workspaceMtimeAgoMs,
          },
        };
      }

      const recoveryInstructions = buildDispatchRecoveryContinuationPrompt({
        taskId,
        sessionId: subagentSessionId,
        sessionDir,
        agentType: latest.agentType,
        classification,
        dirtyFileCount: probe.dirtyFileCount,
        commitsAheadOfBase: probe.commitsAheadOfBase,
        handoffExists: probe.handoff.exists,
        handoffFirstLines: probe.handoff.firstLines,
        prNumber: probe.pr.number,
        prUrl: probe.pr.url,
        latestReviewState: probe.pr.latestReview?.state ?? null,
        attemptNumber: attemptNumber + 1,
        originalStartedAt: latest.startedAt.toISOString(),
      });

      // mt#2947: wrap the recovery narrative through the SAME generator
      // `session.generate_prompt` uses (`generateSubagentPrompt`), so the
      // returned continuationPrompt carries the body-bound
      // watermark the PreToolUse dispatch guard
      // (`.minsky/hooks/check-prompt-watermark.ts`) requires before it will
      // allow an Agent-tool dispatch that references a session directory or
      // a session write tool. Without this, the documented "redispatch the
      // continuationPrompt VERBATIM via the Agent tool" protocol
      // (`/orchestrate`'s "Dispatch watchdog and resume protocol" section,
      // `.minsky/hooks/inject-dispatch-watchdog.ts`) is unexecutable — the
      // guard denies it outright (mt#2947's originating incident).
      //
      // `workspacePath` is passed explicitly as `sessionDir` (PR #2119 R1
      // BLOCKING #1): on the "standalone" harness path, `generateSubagentPrompt`
      // reads `.claude/agents/<type>.md` / `.claude/skills/<name>/SKILL.md`
      // from `workspacePath`, which defaults to the CALLING PROCESS's
      // `process.cwd()` when omitted. This command runs server-side inside
      // the MCP server process — its cwd has no necessary relationship to
      // the SESSION workspace the resumed agent will actually operate in
      // (`sessionDir`, resolved above). Omitting `workspacePath` would read
      // skill/agent definitions from wherever the server happens to be
      // running, not from the session branch's own checkout — a correctness
      // risk (stale/divergent skill content) this recovery path should not
      // carry, even though the sibling `session.generate_prompt` command
      // (`prompt-command.ts`) currently has the same omission on its own
      // callsite (a pre-existing gap out of scope for this fix, since that
      // command is invoked BY the same session's own agent, not server-side
      // on its behalf).
      const { generateSubagentPrompt, PROMPT_TYPE_TO_AGENT_TYPE } = await import(
        "@minsky/domain/session/prompt-generation"
      );
      const agentTypeToPromptType = Object.fromEntries(
        Object.entries(PROMPT_TYPE_TO_AGENT_TYPE).map(([promptType, agent]) => [agent, promptType])
      ) as Record<string, PromptType>;
      const directions = deps.getDirectionDeps
        ? await directionsField(taskId, deps.getDirectionDeps, {
            when: "handing-out",
            now: now(),
            conversation: typeof params.callerActorId === "string" ? params.callerActorId : null,
          })
        : undefined;
      const continuationPrompt = generateSubagentPrompt({
        sessionDir,
        sessionId: subagentSessionId,
        taskId,
        directions,
        type: promptTypeForRecovery(latest.agentType, agentTypeToPromptType),
        instructions: recoveryInstructions,
        workspacePath: sessionDir,
        // mt#5413: the recovering caller's harness decides the prompt shape,
        // not the daemon's environment.
        harness: resolveAgentHarness({ callerAgentId: params.callerActorId ?? null }),
      }).prompt;

      // Close out the ORIGINAL row: it has now been classified as died/stalled. The
      // classification describes the ORIGINAL attempt's final state, not the new
      // (about-to-be-redispatched) attempt's — record it there, and mark the row
      // ended (mt#2831 R1 BLOCKING #1). This is also what makes the tracker's
      // heuristic upsert path's "prefer the OPEN row" selection meaningful: once
      // this UPDATE lands, at most one row per subagentSessionId is open at a time
      // in the common (non-racing) case.
      await tracker.recordSubagentInvocation({
        id: latest.id,
        taskId,
        subagentSessionId,
        agentType: latest.agentType,
        suggestedModel: latest.suggestedModel,
        startedAt: latest.startedAt,
        endedAt: now(),
        outcome: classification,
        summary: `Classified as ${classification} by tasks.dispatch-recover; superseded by attempt ${attemptNumber + 1}.`,
      });

      // Insert the NEW (resumed) row. `pending` + no endedAt — mirrors the
      // dispatch-time convention in tasks.dispatch Step 5, which mt#1770 switched
      // from the old pessimistic `crashed-no-output` default. This row describes
      // "dispatched, no outcome observed yet" until the eventual SubagentStop
      // classifies it for real.
      //
      // Seeding a crash verdict here was especially costly: this command's own
      // 2-attempt auto-resume bound reads these rows, so a phantom crash on the
      // resumed attempt counted against the budget for the real one (mt#2718 burned
      // both attempts that way). It must NOT carry `classification`, which describes
      // the ORIGINAL attempt (recorded above), not this brand-new one.
      const newInvocationId = await tracker.recordDispatchRecoveryAttempt({
        taskId,
        subagentSessionId,
        // mt#5610: the resumed attempt keeps its owner until the Agent call that
        // redispatches it names the conversation that made that call.
        parentAgentSessionId:
          resolveDispatchOwner(latest, chain) ??
          conversationIdFromAgentId(resolveCallerActorId(params.callerActorId)),
        agentType: latest.agentType,
        suggestedModel: latest.suggestedModel,
        startedAt: now(),
        outcome: "pending",
        resumedFromInvocationId: latest.id,
        attemptNumber: attemptNumber + 1,
        summary: `Auto-resumed via tasks.dispatch-recover from invocation ${latest.id} (attempt ${attemptNumber}, classified ${classification}).`,
      });

      if (!newInvocationId) {
        log.warn("[tasks.dispatch-recover] Failed to record recovery attempt row", { taskId });
      } else {
        // mt#2831 R1 BLOCKING #1: overwrite the current-invocation marker so the
        // NEXT SubagentStop event for this session binds to THIS (resumed) row —
        // not the just-closed original. Best-effort; a write failure here must
        // NOT abort the recover command — the marker is a deterministic-
        // attribution OPTIMIZATION (the tracker's heuristic open-row-first
        // fallback exists for exactly the case where no marker is available),
        // not a correctness requirement for returning the continuation prompt.
        // mt#2831 R3 BLOCKING #2: `writeCurrentInvocationMarker` itself already
        // swallows write errors internally (returns `false`), but the dynamic
        // `import(...)` above it is NOT inside that try/catch — a module
        // resolution failure there would throw and abort this whole command.
        // Wrap the entire block so ANY failure here (import or write) degrades
        // to a logged warning, never a thrown error.
        try {
          const { writeCurrentInvocationMarker } = await import(
            "@minsky/domain/session/current-invocation-marker"
          );
          const wrote = await writeCurrentInvocationMarker(
            sessionDir,
            subagentSessionId,
            newInvocationId
          );
          if (!wrote) {
            log.warn("[tasks.dispatch-recover] Failed to write current-invocation marker", {
              taskId,
              sessionDir,
            });
          }
        } catch (err) {
          log.warn("[tasks.dispatch-recover] current-invocation marker write threw unexpectedly", {
            taskId,
            sessionDir,
            error: getLoggableErrorSummary(err),
          });
        }
      }

      return {
        success: true,
        status: "recover" as const,
        taskId,
        sessionId: subagentSessionId,
        sessionDir,
        agentType: latest.agentType,
        suggestedModel: latest.suggestedModel,
        classification,
        attemptNumber: attemptNumber + 1,
        resumedFromInvocationId: latest.id,
        newInvocationId,
        stateSummary: probe,
        continuationPrompt,
        // mt#3952: "" when this dispatch was recovered for the ordinary "no activity at
        // all" reason; non-empty when presence alone had been keeping it `healthy` while
        // no commit/file-write happened — names which case this is for a caller reading
        // only the top-level result, without having to re-derive it from `probe`.
        progressNote: describeDispatchStalenessForMessage(staleness),
      };
    },
  };
}
