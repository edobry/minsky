/**
 * Dispatch-recovery classifier (mt#2831) — pure functions for the
 * `tasks.dispatch-recover` command: staleness detection, outcome
 * classification, and continuation-prompt assembly.
 *
 * No I/O in this module. The adapter-layer command
 * (`src/adapters/shared/commands/tasks/dispatch-recover-command.ts`) gathers
 * raw state (git status, commits-ahead, handoff.md, PR/review info — reusing
 * the `dispatch-recovery-probe.ts` shape from mt#2646) and passes it through
 * these functions so the recovery LOGIC is unit-testable without spawning a
 * subprocess or hitting a database.
 *
 * Plan decision (mt#2831 spec, 2026-07-17): server-side code cannot spawn
 * harness subagents, so the protocol splits into (1) server-side
 * detect/classify/prepare (this module + the command that calls it) and
 * (2) agent-side execution (the orchestrating agent calls the recover
 * command and redispatches the returned prompt verbatim). This module is
 * entirely (1) — it never dispatches anything.
 *
 * mt#3086 update: `computeDispatchStaleness` below now ALSO consults a
 * presence-claim-derived tool-call-activity signal, not just commit
 * timestamps — see that function's docstring for the full rationale (why
 * the harness transcript JSONL mtime was evaluated and rejected in favor of
 * the `presence_claims` table) and the documented residual blind spot.
 *
 * mt#3149 update: `classifyDispatchRecoveryState` below now ALSO consults
 * PR existence as a liveness signal, not just `commitsAheadOfBase` — see
 * that function's docstring for the originating incident (a dispatch with
 * an open PR and pushed commits was classified `crashed-no-output` twice,
 * because the CALLER never re-probed live state at all for the second
 * classification — see `dispatch-recover-command.ts`'s escalate-branch
 * restructuring for the other half of this fix).
 *
 * mt#3193 update: `computeDispatchStaleness` below now ALSO consults a
 * workspace-mtime signal (dirty-file filesystem timestamps) — closing the
 * gap where a dispatch working entirely through non-MCP harness tools
 * (`Read`/`Edit`/`Write`/`Glob`/`Grep`) produces neither a commit nor a
 * `presence_claims` refresh, and was therefore still misclassified as dead
 * by the mt#3086 fix. See `computeDispatchStaleness`'s docstring and
 * `./workspace-activity.ts` for the full rationale. Separately, the
 * IN-REVIEW-with-open-PR false positive this task also fixes (a completed
 * dispatch correctly idling while `minsky-reviewer[bot]` reviews its PR,
 * flagged as stalled because "no commits" is the DESIRED state there) is
 * handled by the CALLER (`dispatch-recover-command.ts`), not this module —
 * it is a pre-staleness-check suppression, not a new activity signal.
 *
 * mt#3952 update: `computeDispatchStaleness` below now ALSO consults a
 * PROGRESS bound, distinct from the ACTIVITY bound above. Three of the four
 * activity signals (dispatch-start, presence, and a stale workspace-mtime
 * reading held fresh only because it once moved) measure that *something*
 * happened; none of them on its own measures that the dispatch is
 * *converging on output*. A dispatch that keeps making session-scoped MCP
 * tool calls (refreshing `presence_claims` on every one, including
 * read-only calls like `session_read_file` or `validate_typecheck`) held
 * `healthy` indefinitely under the pre-mt#3952 logic even after hours with
 * no file write and no commit — mt#3812 is the standing instance: presence
 * refreshed every ~10 minutes for 8+ hours while the workspace directory
 * mtime never moved. See `DISPATCH_PROGRESS_STALE_MS`'s docstring for the
 * derivation and `describeDispatchStalenessForMessage` for the
 * caller-facing distinction between "silent" and "active but not
 * progressing."
 *
 * mt#5610 update: `assessSilentDispatch` decides first whether the workspace
 * says anything about the dispatch at all. See its docstring.
 *
 * @see mt#2831 — this task (original staleness/classification/prompt logic)
 * @see mt#3086 — false-positive staleness fix (presence-claim liveness signal)
 * @see mt#3149 — false-positive crashed-no-output fix (PR-existence liveness signal)
 * @see mt#3193 — false-positive staleness fix (workspace-mtime signal;
 *   IN-REVIEW+open-PR suppression in the caller)
 * @see mt#3952 — progress bound (a dispatch emitting tool calls but writing
 *   nothing no longer holds `healthy` forever)
 * @see mt#2646 — dispatch-watchdog detection + the recovery-probe shape reused here
 * @see packages/domain/src/session/dispatch-recovery-probe.ts — the probe shape
 * @see packages/domain/src/storage/schemas/subagent-invocations-schema.ts — the outcome enum
 * @see docs/architecture/presence-claims.md — the presence-claim subsystem this borrows
 */

import type { SubagentInvocationOutcome } from "../storage/schemas/subagent-invocations-schema";
import type { DeclaredHandoff } from "./declared-handoff";

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

/**
 * Default "no activity" window before an in-flight dispatch is considered
 * died/stalled. Mirrors `DISPATCH_WATCHDOG_STALE_MS`
 * (`src/cockpit/dispatch-watchdog.ts`) in both value and rationale — the
 * recover command consumes the SAME threshold concept the watchdog producer
 * uses (per the spec's "v1 consumes the EXISTING watchdog signal" sequencing
 * note) rather than inventing an unrelated bar. Duplicated as a constant
 * here (not imported from `src/cockpit/*`) to keep this module dependency-free
 * of the cockpit sweep's DB/git wiring — see the command file for the
 * cross-reference comment tying the two together.
 */
export const DISPATCH_RECOVERY_STALE_MS = 30 * 60 * 1000;

/**
 * The bound (mt#3952) beyond which "active" (presence/dispatch-start) is no
 * longer sufficient to call a dispatch healthy — PROGRESS (a commit or a
 * file write) must also have happened within this window, or the dispatch
 * is treated as stale regardless of how recently presence refreshed.
 *
 * ## Derivation — what real data is and isn't available
 *
 * The spec asked for this bound to be grounded in observed cadence between
 * commits/file-writes, derived from `subagent_invocations` + session
 * workspaces rather than picked as a round number. Two queries were run
 * against the live `subagent_invocations` table (2026-08-10) to get that
 * data, and both hit a real availability limit worth recording so the next
 * revision of this constant does not re-discover it:
 *
 * 1. **Per-commit inter-arrival gaps, reconstructed from session workspace
 *    git history.** Of 225 recent rows with a `subagent_session_id`, only 19
 *    had a workspace directory still present on disk (`session_cleanup`
 *    removes the rest post-merge) — and of 8 sampled "landed" dispatches
 *    (`completed-with-pr` / `committed-no-pr` /
 *    `partial-committed-handoff-written`) among those 19, 7 directories were
 *    no longer git repositories at all (`fatal: not a git repository`) and
 *    the 8th had no commits within its own `started_at` window. Commit-level
 *    history simply does not survive past workspace cleanup — this table has
 *    no column recording a commit's OWN timestamp, only `last_commit_hash`
 *    at end-of-run, so it cannot be reconstructed after the fact once the
 *    workspace is gone.
 * 2. **`duration_ms` distribution for landed outcomes** (directly stored, no
 *    workspace dependency): only 6 of the whole table's rows carry a
 *    non-null `duration_ms` (most rows predate that column being populated
 *    end-to-end). What's there: p10 = 37.9 min, p50 = 463.6 min
 *    (~7.7h), p90/p95/p99 = 1047.9 min (~17.5h, the sample's max — the tail
 *    saturates immediately at n=6). Even the FASTEST fully-landed dispatch
 *    took well over half an hour end-to-end, and the typical one took many
 *    hours — consistent with `DISPATCH_RECOVERY_STALE_MS` (30 min) already
 *    being the right bound for "no activity of any kind," not for "no
 *    progress specifically."
 *
 * Given neither query yields a clean commit-to-commit percentile, the bound
 * is grounded in the ONE constant this system has already established and
 * calibrated for this exact table (`DISPATCH_RECOVERY_STALE_MS`), scaled by
 * a documented multiplier rather than picked as an independent round number:
 *
 * ```
 * DISPATCH_PROGRESS_STALE_MS = DISPATCH_RECOVERY_STALE_MS * 4  // 2 hours
 * ```
 *
 * The multiplier is chosen to sit clearly above the range where legitimate
 * investigation-heavy work (reading code, running tests, planning — the
 * exact mt#3086 case this bound must not regress, see AT2) produces no
 * commit or file write, while sitting well below the real mt#3812 incident
 * this task fixes (8+ hours of zero workspace-mtime movement) — a >4x safety
 * margin on the low side (legitimate no-write stretches this system already
 * tolerates for the base 30-minute activity window) and a >4x margin on the
 * high side (mt#3812's observed dead time). `DISPATCH_RECOVERY_STALE_MS`
 * itself is the SQL-grounded artifact of mt#2831/mt#3086; this reuses it
 * rather than introducing a second, ungrounded constant.
 *
 * @see mt#3952 — this constant's origin task; spec's `## Success Criteria`
 *   requires the query and distribution be recorded (done above)
 */
export const DISPATCH_PROGRESS_STALE_MS = DISPATCH_RECOVERY_STALE_MS * 4;

/**
 * Which of the two PROGRESS signals (commit, workspace-mtime) is most
 * recent, or `"none"` when the dispatch has never produced either since it
 * started (mt#3952). Deliberately excludes `"presence"` and
 * `"dispatch-start"` — those are ACTIVITY signals, not evidence of output;
 * see `DISPATCH_PROGRESS_STALE_MS`'s docstring.
 */
export type DispatchProgressSource = "commit" | "workspace-mtime" | "none";

/**
 * Which signal produced `lastActivityAtMs` (mt#3086; mt#3193 adds
 * `"workspace-mtime"` and `"in-review-open-pr"`). Surfaced so a caller can
 * explain WHY a dispatch was judged healthy — in particular so "healthy, no
 * commits, but recent tool-call activity" is distinguishable from "healthy,
 * recent commit" in logs/messages, rather than collapsing both into an
 * opaque timestamp. `"in-review-open-pr"` is produced by the CALLER
 * (`dispatch-recover-command.ts`), not by `computeDispatchStaleness` itself —
 * it is included in this union so every `activitySource` an operator might
 * see on a `healthy` result is one enumerated, documented vocabulary.
 */
export type DispatchActivitySource =
  | "dispatch-start"
  | "commit"
  | "presence"
  | "workspace-mtime"
  | "in-review-open-pr";

/** Result of the staleness check for a single in-flight invocation. */
export interface DispatchStalenessResult {
  /** True when the dispatch has gone silent for at least `staleMs`. */
  stale: boolean;
  /** Ms epoch of the most recent activity signal found (dispatch start, last commit, or presence-claim activity). */
  lastActivityAtMs: number;
  /** `nowMs - lastActivityAtMs`. */
  staleForMs: number;
  /** Which signal produced `lastActivityAtMs`. */
  activitySource: DispatchActivitySource;
  /**
   * `staleForMs >= staleMs` — the pre-mt#3952 staleness verdict on its own,
   * exposed so a caller (or `describeDispatchStalenessForMessage`) can tell
   * whether the ACTIVITY check alone already called this dispatch stale, as
   * opposed to `progressStale` below being the sole reason. This is the
   * gate that keeps the "active but not progressing" framing honest: it is
   * only true to say presence "kept this dispatch looking alive" when the
   * activity check would otherwise have reported healthy.
   */
  activityStale: boolean;
  /**
   * True when neither a commit nor a workspace-mtime write has happened
   * within `progressStaleMs` (mt#3952) — independent of `stale` above.
   * `stale` is `true` when EITHER the activity check OR this one fires, so a
   * dispatch can be `stale` purely on progress-starvation even while
   * `activitySource` reads `"presence"` with a small `staleForMs`.
   */
  progressStale: boolean;
  /** `nowMs - ` the most recent of (`lastCommitAtMs`, `lastWorkspaceMtimeAtMs`), or `nowMs - startedAtMs` when neither has ever happened. */
  progressStaleForMs: number;
  /** Which PROGRESS signal (commit or workspace-mtime) is most recent, or `"none"`. */
  progressSource: DispatchProgressSource;
}

/**
 * Determine whether an in-flight dispatch has gone silent long enough to be
 * treated as died/stalled.
 *
 * ## Signals consulted (mt#3086)
 *
 * "Activity" is the MAX of three signals: the dispatch's `startedAtMs`, the
 * last commit timestamp on its session branch (`lastCommitAtMs`), and — new
 * in mt#3086 — the most recent `presence_claims` refresh for the dispatch's
 * Minsky session (`lastPresenceActivityAtMs`). Before mt#3086 this function
 * only consulted the first two, which meant a dispatch that was genuinely
 * alive and working (reading code, running tests, making session-scoped MCP
 * tool calls) but had not yet committed anything was indistinguishable from
 * a dead one — the mt#3086 originating incident (a same-session
 * double-dispatch race triggered by exactly this false positive).
 *
 * ## Why `presence_claims`, not the harness transcript JSONL mtime
 *
 * The mt#3086 spec named the harness's transcript JSONL mtime as the
 * "cheap proxy" candidate for tool-call-level activity. It was evaluated and
 * rejected for THIS signal slot: the JSONL file is keyed by the harness's
 * OWN agent-session id, and `subagent_invocations.agent_session_id` is only
 * populated by the SubagentStop hook (`.minsky/hooks/record-subagent-invocation.ts`)
 * — i.e. only AFTER the dispatch is no longer in-flight, which is precisely
 * the state this function is trying to distinguish from "alive but quiet."
 * For an in-flight row the join key genuinely does not exist yet, so the
 * JSONL path is unreachable here regardless of whether the server can reach
 * the harness's local filesystem (a separate, ALSO-true portability concern
 * for a future hosted-MCP deployment).
 *
 * `presence_claims` (subject_kind = "session", `docs/architecture/presence-claims.md`,
 * mt#2284) is the best DB-side substitute: `src/mcp/server.ts`'s
 * `writeSessionAttachment` refreshes a session-grain claim's
 * `last_refreshed_at` on EVERY MCP tool call that resolves to a Minsky
 * session (`session_exec`, `session_read_file`, `session_grep_search`,
 * `validate_typecheck`, etc.) — which covers the exact "long local
 * diagnosis loop, no commits" scenario from the originating incident, since
 * that loop is made almost entirely of such calls. It is DB-side (no local
 * filesystem read, portable to a hosted MCP server) and keyed on the Minsky
 * SESSION id, which this command already has (`subagentSessionId`) — no new
 * join key is needed.
 *
 * ## Workspace-mtime signal (mt#3193)
 *
 * `presence_claims` only refreshes on a Minsky-MCP-routed tool call. A
 * dispatch doing a long stretch of work through harness-NATIVE tools
 * (`Read`, `Edit`, `Write`, `Glob`, `Grep` — never `session_read_file`,
 * `session_edit_file`, etc.) produces neither a commit NOR a presence
 * refresh, and was therefore STILL misclassified as dead even after
 * mt#3086 (the mt#3193 originating incident: a `refactorer` dispatch spent
 * 55 minutes splitting a 2132-line file into nine modules entirely through
 * non-MCP tools, was flagged stalled at the 32-minute silent mark, and the
 * orchestrator redispatched a second agent into the occupied session).
 * `lastWorkspaceMtimeAtMs` — the freshest mtime among currently-dirty files
 * in the session's git working tree, resolved by
 * `resolveLastWorkspaceMtimeAtMs` (`./workspace-activity.ts`) — closes this
 * specific gap: a Write/Edit call touches the filesystem regardless of
 * which tool surface (MCP or harness-native) made it. It is checked LAST in
 * the precedence chain (dispatch-start -> commit -> presence ->
 * workspace-mtime), consistent with strict-`>` tie semantics (see below).
 *
 * ## Residual blind spot (documented, not silently accepted)
 *
 * A dispatch that goes an entire `staleMs` window WITHOUT making any
 * Minsky-MCP-routed tool call AND without writing/touching any file in its
 * workspace — e.g. stuck inside one very long non-MCP subprocess call, or a
 * pure-reasoning stretch with no file writes — is still invisible to every
 * signal here (commit, presence, workspace-mtime, or otherwise) and will
 * still misclassify as `recover`. This is a real, narrower gap than the
 * pre-mt#3086 state (which missed a much broader class: any quiet-but-MCP-
 * active stretch) or the pre-mt#3193 state (which additionally missed any
 * quiet-but-file-writing stretch), not a claim of full coverage.
 *
 * **SendMessage-resumed agent confound.** A `SendMessage`-resumed subagent
 * (per `subagent-routing.mdc`'s "Continuation" section) writes no NEW
 * `subagent_invocations` row — but because `presence_claims` is keyed on the
 * Minsky SESSION id, not on the invocation row, a SendMessage-resumed
 * agent's own tool calls keep refreshing the SAME session-grain claim this
 * function reads. So as long as the invocation row this function is
 * evaluating is still open (`endedAt IS NULL` — e.g. it was itself produced
 * by a PRIOR `tasks.dispatch-recover` auto-resume, per that command's
 * `recordDispatchRecoveryAttempt`), a SendMessage-resumed continuation's
 * activity IS visible here. The one case where it is NOT visible: if the
 * row had already been closed (`endedAt` set, e.g. by the original
 * SubagentStop) before the SendMessage resume happened — the calling
 * command (`dispatch-recover-command.ts`) returns `not-in-flight` before
 * ever reaching this function, so a SendMessage-resumed continuation of an
 * already-Stopped dispatch is never staleness-checked at all (arguably
 * correct: from `subagent_invocations`' point of view nothing is "in
 * flight" to recover). mt#3193: `lastWorkspaceMtimeAtMs` is keyed on the
 * session's WORKING DIRECTORY, an even weaker binding than
 * `presence_claims`' session-id key — a SendMessage-resumed continuation's
 * file writes are visible here under the exact same "row still open"
 * condition, AND regardless of whether the resumed work happens to route
 * through MCP tools or harness-native ones.
 *
 * ## Tie semantics (documented mt#3172, PR #2294 R1; mt#3193 extends to workspace-mtime)
 *
 * Each candidate below (`lastCommitAtMs`, then `lastPresenceActivityAtMs`,
 * then `lastWorkspaceMtimeAtMs`) only replaces the running max when
 * STRICTLY GREATER than it (`>`, not `>=`). So on an exact timestamp tie
 * between two signals, the running max does NOT advance and the
 * EARLIER-checked signal wins: a commit and a presence-claim refresh at the
 * identical ms both present as `"commit"`, not `"presence"`, because the
 * presence check requires strictly exceeding the value the commit check
 * already set (and likewise a presence refresh beats a tied workspace-mtime
 * touch). This is the reference tie behavior the dispatch-watchdog
 * producer's own staleness computation (`computeDispatchWatchdogFlags`,
 * `src/cockpit/dispatch-watchdog.ts`, mt#3172/mt#3193) mirrors for parity —
 * see that function's docstring for its multi-signal version of this same
 * rule.
 *
 * ## Progress bound (mt#3952)
 *
 * Independently of the activity computation above, `lastProgressAtMs` is the
 * max of ONLY `lastCommitAtMs` and `lastWorkspaceMtimeAtMs` — `presence` and
 * `dispatch-start` are excluded, because neither is evidence the dispatch
 * wrote anything (see `DISPATCH_PROGRESS_STALE_MS`'s docstring). When
 * neither progress signal has ever fired, the progress clock starts at
 * `startedAtMs`, same as the activity clock. `progressStale` is `true` when
 * `nowMs - lastProgressAtMs >= progressStaleMs`, and `stale` in the returned
 * result is the OR of the activity check and this one — so a dispatch can be
 * `stale` purely because it is progress-starved, even while `activitySource`
 * reads `"presence"` with a small `staleForMs`. Same strict-`>` tie
 * semantics as the activity computation (commit checked before
 * workspace-mtime).
 *
 * Pure and synchronous — no I/O. Unit-testable with an injected clock.
 */
export function computeDispatchStaleness(
  startedAtMs: number,
  lastCommitAtMs: number | null,
  nowMs: number,
  staleMs: number = DISPATCH_RECOVERY_STALE_MS,
  lastPresenceActivityAtMs: number | null = null,
  lastWorkspaceMtimeAtMs: number | null = null,
  progressStaleMs: number = DISPATCH_PROGRESS_STALE_MS
): DispatchStalenessResult {
  let lastActivityAtMs = startedAtMs;
  let activitySource: DispatchActivitySource = "dispatch-start";

  if (lastCommitAtMs !== null && lastCommitAtMs > lastActivityAtMs) {
    lastActivityAtMs = lastCommitAtMs;
    activitySource = "commit";
  }
  if (lastPresenceActivityAtMs !== null && lastPresenceActivityAtMs > lastActivityAtMs) {
    lastActivityAtMs = lastPresenceActivityAtMs;
    activitySource = "presence";
  }
  // mt#3193: closes the non-MCP-tool blind spot (see docstring's "Workspace-
  // mtime signal" section) — checked last, same strict-`>` tie semantics.
  if (lastWorkspaceMtimeAtMs !== null && lastWorkspaceMtimeAtMs > lastActivityAtMs) {
    lastActivityAtMs = lastWorkspaceMtimeAtMs;
    activitySource = "workspace-mtime";
  }

  const staleForMs = nowMs - lastActivityAtMs;
  const activityStale = staleForMs >= staleMs;

  // mt#3952: PROGRESS signals — commit and workspace-mtime only. `presence`
  // and `dispatch-start` are deliberately excluded (see docstring's
  // "Progress bound" section above).
  let lastProgressAtMs: number | null = null;
  let progressSource: DispatchProgressSource = "none";
  if (lastCommitAtMs !== null) {
    lastProgressAtMs = lastCommitAtMs;
    progressSource = "commit";
  }
  if (
    lastWorkspaceMtimeAtMs !== null &&
    (lastProgressAtMs === null || lastWorkspaceMtimeAtMs > lastProgressAtMs)
  ) {
    lastProgressAtMs = lastWorkspaceMtimeAtMs;
    progressSource = "workspace-mtime";
  }
  const progressStaleForMs = nowMs - (lastProgressAtMs ?? startedAtMs);
  const progressStale = progressStaleForMs >= progressStaleMs;

  return {
    stale: activityStale || progressStale,
    lastActivityAtMs,
    staleForMs,
    activitySource,
    activityStale,
    progressStale,
    progressStaleForMs,
    progressSource,
  };
}

/**
 * Render the distinction between "silent" (no activity signal at all) and
 * "active but not progressing" (presence/dispatch-start kept the dispatch
 * looking alive, but no commit or file write happened) into one caller-facing
 * clause (mt#3952 Success Criteria: "the verdict names which signal starved
 * it"). Returns `""` when the dispatch is not `stale` at all (nothing to
 * explain) or when it IS stale but for the ordinary "no activity of any kind"
 * reason with no progress-specific nuance to add beyond what `activitySource`
 * already conveys via the caller's own message.
 *
 * Pure — no I/O.
 */
export function describeDispatchStalenessForMessage(staleness: DispatchStalenessResult): string {
  if (!staleness.progressStale) {
    return "";
  }
  if (staleness.progressSource === "none") {
    return (
      `Progress-starved: no commit and no file write has happened since dispatch start ` +
      `(${staleness.progressStaleForMs}ms) in the session workspace, regardless of how ` +
      `recently this dispatch made a tool call.`
    );
  }
  // mt#3952 PR #2819 R1 BLOCKING: `activityStale` gates the "active but NOT
  // progressing" framing below. When the base ACTIVITY check has ALSO
  // already timed out (activityStale === true), presence is NOT what's
  // keeping this dispatch looking alive — a past commit or file write can
  // leave `progressSource` non-"none" while presence is itself long gone
  // (e.g. a dispatch that committed once, then went fully silent for
  // hours), and claiming "recent tool-call activity kept it looking alive"
  // in that case would misattribute recency it does not have. Only when
  // the activity check alone would have reported healthy — which, given
  // `progressStale` is also true here, can only happen when `presence` is
  // the signal propping it up (see this function's docstring reasoning in
  // the PR body / spec) — is it accurate to describe presence as active.
  if (staleness.activityStale) {
    return (
      `Silent and progress-starved: no activity signal of any kind (commit, tool call, or ` +
      `file write) has been observed in ${staleness.staleForMs}ms, and no commit or file ` +
      `write specifically in ${staleness.progressStaleForMs}ms. That is silence, not a cause: ` +
      `a dispatch that finished without a recorded stop is just as silent.`
    );
  }
  const sourceLabel = staleness.progressSource === "commit" ? "commit" : "file write";
  return (
    `Active but NOT progressing: recent tool-call activity (presence) kept this dispatch ` +
    `looking alive, but no commit and no file write has happened since its last ${sourceLabel} ` +
    `(${staleness.progressStaleForMs}ms ago) — presence alone is not evidence of progress.`
  );
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * The outcome-taxonomy subset applicable to a died/stalled dispatch (per the
 * mt#2831 spec's classify step: "committed-no-pr / partial-uncommitted /
 * crashed-no-output"). Deliberately excludes `completed-with-pr` (that's a
 * healthy outcome, not a recovery case) and `rate-limited` (out of this
 * task's scope per its Covers/Does-NOT-cover — the tracker's own escalation
 * handles rate-limit storms). Values are exactly 4 of the 6 workspace-derived
 * `SubagentInvocationOutcome` enum values, so a classification here writes
 * directly to the `outcome` column with no further mapping.
 *
 * `no-workspace` (mt#3894) is likewise excluded, and for the most basic reason
 * of all: every value here names a state of a session workspace this recovery
 * path can resume from, and a dispatch that never had a workspace has nothing
 * to resume. Pinned by an exact-membership test rather than left to inference.
 */
export const DISPATCH_RECOVERY_CLASSIFICATION_VALUES = [
  "committed-no-pr",
  "partial-committed-handoff-written",
  "partial-uncommitted-no-handoff",
  "crashed-no-output",
] as const satisfies readonly SubagentInvocationOutcome[];

export type DispatchRecoveryClassification =
  (typeof DISPATCH_RECOVERY_CLASSIFICATION_VALUES)[number];

/** Raw workspace-state inputs the classifier decides from. */
export interface DispatchRecoveryClassificationInput {
  /** Total staged + unstaged + untracked file count. */
  dirtyFileCount: number;
  /** Commits on the session branch not yet on the base branch, or null if undeterminable. */
  commitsAheadOfBase: number | null;
  /** Whether `.minsky/sessions/<id>/handoff.md` exists. */
  handoffExists: boolean;
  /**
   * Whether a still-open (or draft) PR exists for the session branch
   * (mt#3149). This is DIRECT, POSITIVE evidence of prior output — a PR
   * cannot exist without a push having happened — and is deliberately
   * consulted INDEPENDENTLY of `commitsAheadOfBase`, which is a `git
   * rev-list`-derived proxy that can misreport zero for reasons unrelated to
   * whether the dispatch actually produced anything (e.g. the caller not
   * re-probing live state before reporting a classification — see the
   * mt#3149 originating incident: a dispatch with PR #2244 open and commits
   * pushed was classified `crashed-no-output` because the CALLER never
   * re-ran the commits-ahead probe for that classification at all, not
   * because the probe itself misread a ref/worktree). A caller that cannot
   * determine PR state should pass `false` — this is the conservative
   * default that preserves the pre-mt#3149 behavior for the case where no
   * PR information is available.
   *
   * Safe to add as a REQUIRED field (not optional): this module's sole
   * consumer is `dispatch-recover-command.ts` (grep-verified 2026-07-24, the
   * mt#3149 spec's gate-h consumer enumeration) — no other production or
   * test code constructs a `DispatchRecoveryClassificationInput` literal
   * outside this module's own test file, so there is no unseen call site
   * that a required field could silently break.
   */
  hasOpenPr: boolean;
}

/**
 * Classify a died/stalled dispatch's workspace state into one of the 4
 * recovery-relevant outcome classes.
 *
 * Decision order (dirty tree is checked first — uncommitted work is the
 * highest-priority signal regardless of what else is true):
 *   1. Dirty tree + handoff.md present  -> `partial-committed-handoff-written`
 *      (the graceful-partial class: SOME work was committed and a handoff
 *      note was written, but the exit wasn't fully clean — memory `27707491`
 *      documents this exact "handoff written but stray uncommitted edit
 *      remained" shape).
 *   2. Dirty tree, no handoff.md        -> `partial-uncommitted-no-handoff`
 *      (the failure class per `subagent-dispatch-cadence.mdc` — lost/stranded
 *      work a successor can't find automatically without this probe).
 *   3. Clean tree, commits ahead of base OR an open PR exists -> `committed-no-pr`
 *      (work landed cleanly; the dispatch died before `session_pr_create`,
 *      or — when a PR already exists — before driving it to convergence;
 *      the continuation-prompt builder differentiates those two shapes via
 *      the caller-supplied `prExists`/`prNumber`, since both map to this
 *      same persisted outcome value). mt#3149: an open PR is checked HERE,
 *      as an alternative to `commitsAheadOfBase > 0` rather than a
 *      replacement for it — either signal alone is sufficient, since a PR
 *      implies commits were pushed even when `commitsAheadOfBase`'s
 *      `git rev-list` comparison happens to read stale or zero.
 *   4. Clean tree, no commits, no PR     -> `crashed-no-output`
 *      (nothing was ever produced — the dispatch died at or before its
 *      first commit). This is the ONLY path to `crashed-no-output` — a
 *      dispatch with an open PR or commits ahead of base can never reach it
 *      (mt#3149 SC1/SC2), and this is the class the hard constraint (mt#3149
 *      Acceptance Test 4) pins: a genuinely dead dispatch (no PR, no
 *      commits, no dirty tree) must still land here — this branch is not
 *      weakened by the mt#3149 fix, only the OTHER branches gained a new
 *      way to be reached.
 *
 * Pure — no I/O.
 */
export function classifyDispatchRecoveryState(
  input: DispatchRecoveryClassificationInput
): DispatchRecoveryClassification {
  const hasCommits = (input.commitsAheadOfBase ?? 0) > 0;
  // mt#3149: an open PR is positive, direct evidence of prior output,
  // independent of (and not overridden by) a possibly-stale/zero
  // `commitsAheadOfBase` reading. See this function's docstring, step 3.
  const hasPositiveLivenessEvidence = hasCommits || input.hasOpenPr;

  if (input.dirtyFileCount > 0) {
    return input.handoffExists
      ? "partial-committed-handoff-written"
      : "partial-uncommitted-no-handoff";
  }

  if (hasPositiveLivenessEvidence) {
    return "committed-no-pr";
  }

  return "crashed-no-output";
}

/**
 * Agent types whose definition gives them no tool to change files, commit or
 * open a PR (mt#5610): `.minsky/agents/{auditor,reviewer}` and the harness's
 * own `Explore` and `Plan`. Their result is their report, so nothing in the
 * session workspace, changed or unchanged, says how one of them ended.
 */
const READ_ONLY_AGENT_TYPES: readonly string[] = ["auditor", "reviewer", "Explore", "Plan"];

/** Whether an agent type never changes files, commits or opens a PR. */
export function isReadOnlyAgentType(agentType: string): boolean {
  return READ_ONLY_AGENT_TYPES.includes(agentType);
}

/** What the workspace and any evidence outside it say about a silent dispatch. */
export type DispatchAssessment =
  /** Its workspace state tells how to resume it. */
  | { kind: "recoverable"; classification: DispatchRecoveryClassification }
  /** It delivered its work outside the workspace. */
  | { kind: "finished"; evidence: DeclaredHandoff }
  /** A finished dispatch and one that stopped early would look the same here. */
  | { kind: "indeterminate" };

/**
 * Assess a silent dispatch (mt#5610): {@link classifyDispatchRecoveryState},
 * except where a clean workspace proves nothing.
 *
 * `crashed-no-output` rests on "nothing in the workspace, so nothing was done".
 * That fails for a dispatch whose spec sends its output elsewhere, and for an
 * agent type that never changes files. Either one is `finished` once its
 * declared handoff note exists. Without a note the second is `indeterminate`,
 * whatever the workspace holds, because those changes are somebody else's.
 *
 * Every other dispatch with no PR, no commits, no uncommitted files and no
 * handoff note is still `crashed-no-output` (mt#3149 Acceptance Test 4).
 */
export function assessSilentDispatch(
  input: DispatchRecoveryClassificationInput & {
    agentType: string;
    declaredHandoff: DeclaredHandoff | null;
  }
): DispatchAssessment {
  const classification = classifyDispatchRecoveryState(input);
  const readOnly = isReadOnlyAgentType(input.agentType);
  if (input.declaredHandoff && (readOnly || classification === "crashed-no-output")) {
    return { kind: "finished", evidence: input.declaredHandoff };
  }
  if (readOnly) return { kind: "indeterminate" };
  return { kind: "recoverable", classification };
}

// ---------------------------------------------------------------------------
// Continuation prompt
// ---------------------------------------------------------------------------

/** Inputs the continuation-prompt builder needs beyond the raw classification. */
export interface DispatchRecoveryPromptInput {
  taskId: string;
  sessionId: string;
  sessionDir: string;
  agentType: string;
  classification: DispatchRecoveryClassification;
  dirtyFileCount: number;
  commitsAheadOfBase: number | null;
  handoffExists: boolean;
  handoffFirstLines: string[];
  prNumber: number | null;
  prUrl: string | null;
  latestReviewState: string | null;
  attemptNumber: number;
  originalStartedAt: string;
}

/**
 * Build a ready-to-dispatch, session-bound continuation prompt describing
 * the recovered state and what the resumed agent should do next.
 *
 * The prompt is deliberately self-contained (per the no-mid-flight-correction
 * doctrine, mt#2512 — a fresh dispatch has no memory of a prior turn, so
 * every fact it needs must be IN the prompt, not implied by context) and
 * classification-specific: each of the 4 outcome classes gets different
 * guidance about what to do first.
 *
 * Pure — no I/O, no template engine, just string assembly. Unit-testable by
 * asserting on substrings (exact wording is expected to evolve).
 */
export function buildDispatchRecoveryContinuationPrompt(
  input: DispatchRecoveryPromptInput
): string {
  const lines: string[] = [];

  lines.push(
    `RESUMED DISPATCH (attempt ${input.attemptNumber} of 2) — mt#2831 auto-recovery`,
    "",
    `This is a continuation of a subagent dispatch for task ${input.taskId} that went silent ` +
      `(no activity for the watchdog stale window) and was auto-recovered. You are resuming ` +
      `work in the SAME Minsky session — do NOT start a new session, do NOT re-implement from ` +
      `scratch unless the state summary below says there is nothing to build on.`,
    "",
    `Session: ${input.sessionId}`,
    `Session directory: ${input.sessionDir}`,
    `Original dispatch started at: ${input.originalStartedAt}`,
    "",
    "## Recovered state summary",
    "",
    `- Classification: ${input.classification}`,
    `- Uncommitted files: ${input.dirtyFileCount}`,
    `- Commits ahead of base: ${input.commitsAheadOfBase ?? "unknown"}`,
    `- handoff.md present: ${input.handoffExists ? "yes" : "no"}`,
    `- PR: ${input.prNumber ? `#${input.prNumber} (${input.prUrl ?? "url unknown"})` : "none yet"}`,
    `- Latest review state: ${input.latestReviewState ?? "n/a"}`
  );

  if (input.handoffExists && input.handoffFirstLines.length > 0) {
    lines.push("", "## handoff.md (first lines)", "", "```", ...input.handoffFirstLines, "```");
  }

  lines.push("", "## What to do next");

  switch (input.classification) {
    case "partial-uncommitted-no-handoff":
      lines.push(
        `You have ${input.dirtyFileCount} uncommitted file(s) from the prior attempt and no ` +
          "handoff note explaining them. First: run a diff/status read on the session workspace " +
          "to understand what's there. If the changes are sound, commit them (with a `partial:` " +
          "message if still incomplete) before doing anything else — do NOT discard them. If they " +
          "look wrong or half-finished in a way you can't safely continue, it is fine to stash or " +
          "revert them and restart the affected piece, but say so explicitly rather than silently " +
          "dropping the diff."
      );
      break;
    case "partial-committed-handoff-written":
      lines.push(
        "The prior attempt committed some work and left a handoff note (reproduced above). Read " +
          "it, verify the stated 'Done' items against the actual diff, then continue from " +
          "'Remaining'. If uncommitted files remain (see the summary above), commit or resolve " +
          "them before starting new work."
      );
      break;
    case "committed-no-pr":
      lines.push(
        input.prNumber
          ? `A PR already exists (#${input.prNumber}). The dispatch likely died mid-convergence ` +
              "(waiting on reviewer-bot, or mid-fix-round). Check the PR's current review state and " +
              "drive it to convergence per /implement-task §9 — do not re-implement work that's " +
              "already committed and under review."
          : "The prior attempt's work is committed cleanly but no PR was created yet. Verify the " +
              "committed diff satisfies the task spec's acceptance criteria, then create the PR " +
              "per /implement-task §8. Do not re-implement work that's already committed."
      );
      break;
    case "crashed-no-output":
      lines.push(
        "The prior attempt left no commits, no uncommitted changes and no PR in this session. Read " +
          "the task spec first. If it sends the output somewhere else, look there before doing " +
          "anything: the work may already be done. Otherwise treat this as a fresh start and begin " +
          "implementation. There is nothing to recover from the workspace itself, but the " +
          "session/branch already exist — keep working in them."
      );
      break;
  }

  lines.push(
    "",
    "Follow the operating envelope from your original dispatch prompt (checkpoint cadence, " +
      "handoff.md convention) for this attempt as well — this is attempt " +
      `${input.attemptNumber} of 2; there will be no third auto-resume for this dispatch.`
  );

  return lines.join("\n");
}
