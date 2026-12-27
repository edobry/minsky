#!/usr/bin/env bun
// PreToolUse hook: block session_pr_merge if the PR cannot be found (or GitHub
// cannot be asked for it), no review exists on the PR,
// the review lacks a spec verification or documentation impact section,
// the review is stale (covers an older commit than PR HEAD),
// no CI check_runs fired on the PR HEAD (mt#1309 webhook-miss regression detection),
// the bundle-boot smoke check failed (mt#1787 dev-vs-deployed divergence detection),
// or any branch-protection-required status check did not conclude success
// (mt#1938 generalized CI-status enforcement).
// Ensures code review, spec verification, documentation impact assessment,
// review freshness, CI presence, bundle-boot health, AND CI status before merging.

import { readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import {
  makeRecordAndExit,
  type MergeGateFireLogContext,
  type MergeGateOverrideFields,
  type RecordAndExit,
} from "./merge-gate-fire-log";
import { resolveMergeGateTaskId, unresolvedMergeOutcome } from "./merge-gate-task-resolution";
import { classifyOverride } from "./fire-log";
import {
  deriveRepoFromGit,
  resolvePrRefByBranch,
  fetchReviewsRaw,
  fetchCheckRunsRaw,
  fetchBranchProtectionRaw,
  fetchPullRequestMergeStateRaw,
  type CheckRunsFetchResult,
} from "./pr-context";
import {
  getGuardGrantStorePath,
  readGuardGrantStore,
  findValidGuardGrant,
  markGuardGrantConsumed,
} from "./guard-grant-store";
import { verifyApprovedAsk } from "./ask-verification";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "require-review-before-merge";

// ---------------------------------------------------------------------------
// CI check_runs presence — exported for tests
// ---------------------------------------------------------------------------

export interface CheckRunsParseSuccess {
  ok: true;
  count: number;
}
export interface CheckRunsParseFailure {
  ok: false;
  error: string;
}
export type CheckRunsParseResult = CheckRunsParseSuccess | CheckRunsParseFailure;

export interface CheckRunsPresenceResult {
  deny: boolean;
  reason?: string;
}

// Parse a `gh api repos/.../commits/<sha>/check-runs` response. Distinguishes
// API/parse failure (exit code != 0, timeout, empty/non-JSON body, missing
// fields) from "zero check_runs" so the merge-gate can give an accurate
// diagnosis.
//
// The response shape is GitHub's Checks API: { total_count, check_runs[] }.
// We always trust total_count when present (canonical, pagination-safe and
// unaffected by page size). As of mt#2617 the caller shares ONE
// `check-runs?per_page=100` fetch across this presence check, the
// bundle-boot-smoke check, and the required-checks check (previously a
// separate `?per_page=1` query just for this check); check_runs.length is
// only a defensive fallback for unexpected response shapes — it is NOT a
// valid substitute for total_count when pagination is in play.
export function parseCheckRunsResponse(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): CheckRunsParseResult {
  if (result.timedOut) {
    return {
      ok: false,
      error: `gh api timed out: ${result.stderr || "(no stderr)"}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh api exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    return { ok: false, error: "gh api returned empty response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      ok: false,
      error: `failed to parse gh api response as JSON: ${(e as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "gh api response is not an object" };
  }
  const obj = parsed as { total_count?: unknown; check_runs?: unknown };
  if (typeof obj.total_count === "number") {
    return { ok: true, count: obj.total_count };
  }
  if (Array.isArray(obj.check_runs)) {
    return { ok: true, count: obj.check_runs.length };
  }
  return {
    ok: false,
    error: "gh api response missing total_count and check_runs[]",
  };
}

// ---------------------------------------------------------------------------
// Zero-check-runs cause discrimination (mt#2312) — exported for tests
// ---------------------------------------------------------------------------

/**
 * A PR's mergeability as this gate sees it. `known: false` covers a failed
 * fetch or an unparseable body: the gate still denies, it just cannot name
 * which cause produced the zero.
 */
export type MergeState =
  | { known: true; mergeable: boolean | null; mergeableState: string | null }
  | { known: false; error: string };

/** What produced zero check_runs on HEAD. Each cause has a DIFFERENT recovery. */
export type ZeroCheckRunsCause = "merge-conflict" | "webhook-miss" | "inconclusive";

/**
 * Parse `gh api repos/.../pulls/<n> --jq '{mergeable, mergeable_state}'`.
 * Never throws: an unusable response becomes `known: false` carrying the
 * reason, which the caller renders as the inconclusive diagnosis.
 */
export function parseMergeStateResponse(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): MergeState {
  if (result.timedOut) {
    return { known: false, error: "gh api timed out reading the PR's merge state" };
  }
  if (result.exitCode !== 0) {
    return {
      known: false,
      error: `gh api exited ${result.exitCode}: ${result.stderr.trim() || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    return { known: false, error: "gh api returned empty response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      known: false,
      error: `failed to parse gh api response as JSON: ${(e as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { known: false, error: "gh api response is not an object" };
  }
  const obj = parsed as { mergeable?: unknown; mergeable_state?: unknown };
  // `mergeable` is legitimately null while GitHub's background job runs, so
  // null is a VALUE here rather than a missing field. Anything that is neither
  // boolean nor null is a shape we do not understand.
  if (typeof obj.mergeable !== "boolean" && obj.mergeable !== null) {
    return { known: false, error: "gh api response missing a boolean/null `mergeable`" };
  }
  return {
    known: true,
    mergeable: obj.mergeable,
    mergeableState: typeof obj.mergeable_state === "string" ? obj.mergeable_state : null,
  };
}

/**
 * Which cause produced zero check_runs on this PR's HEAD?
 *
 * **`mergeable === false` is the whole discriminator, and `mergeable_state`
 * is deliberately NOT consulted (mt#2312).** Only a real conflict stops
 * GitHub building `refs/pull/N/merge`, and without that ref no `pull_request`
 * workflow can dispatch. Every other state — including `behind` — has
 * `mergeable: true`, so the merge ref exists and CI dispatches normally.
 *
 * That correction is the point of this function. This task's own spec, and
 * both memories it was written from (mem#321, mem#537), asserted that `behind`
 * ALSO prevents dispatch. Measured 2026-08-17: PR #3042's base was main's tip
 * at 02:24:45Z; by 02:41:52Z main was 13 commits ahead of it; the push at
 * 02:43:36Z — with the branch 13 behind — dispatched the full 20-check set.
 * Four other open PRs read in the same window were all `behind`, all
 * `mergeable: true`, all carrying 13-20 check runs. Grouping `behind` with
 * `dirty` would send an agent to `session_update` for a webhook miss, which
 * is the same class of wrong answer this gate exists to stop.
 *
 * `blocked` is the trap in the other direction: with required checks
 * configured, a genuine webhook miss presents as `blocked` PRECISELY BECAUSE
 * the required checks are missing. It is a symptom of the zero, not a cause.
 *
 * `null` means GitHub has not finished computing mergeability — the caller
 * re-reads once before landing here, and an unresolved second read is
 * reported as inconclusive rather than guessed at.
 *
 * Corroboration: `mergeable_state` is an undocumented field; the community
 * reference (github/community discussion #24299) defines `behind` as "head
 * branch is behind the base branch ... merging will be blocked" — a
 * merge-BUTTON blocker under branch protection, not a merge-ref-formation
 * blocker. This matches what mt#4182 shipped for `session_pr_checks`
 * (`eabb96d2b`), which branches on `mergeable === false` for the same reason;
 * the two surfaces must not disagree about which state means "CI could not
 * have dispatched".
 */
export function classifyZeroCheckRuns(state: MergeState): ZeroCheckRunsCause {
  if (!state.known) return "inconclusive";
  if (state.mergeable === false) return "merge-conflict";
  if (state.mergeable === true) return "webhook-miss";
  return "inconclusive";
}

/**
 * How long to wait before the single re-read below. GitHub's mergeability job
 * is fast; this only has to outlast it, and it is paid at most once, on a path
 * that is already denying the merge.
 */
const MERGE_STATE_RECHECK_DELAY_MS = 2_000;

/**
 * Read the PR's mergeability, re-reading ONCE if GitHub has not computed it.
 *
 * The first GET is what STARTS the background job, so `mergeable: null` on it
 * is the ordinary response for a PR nobody has asked about recently — not an
 * error, and not evidence of anything. Failing to re-read here would report
 * `inconclusive` for the common case and make the whole discriminator useless.
 * An unresolved SECOND read stays inconclusive rather than being guessed at.
 *
 * The IO half of `classifyZeroCheckRuns`; kept separate so the classifier is
 * pure and directly testable.
 */
export function readMergeState(repo: string, prNumber: string, cwd?: string): MergeState {
  const first = parseMergeStateResponse(fetchPullRequestMergeStateRaw(repo, prNumber, { cwd }));
  if (!first.known || first.mergeable !== null) return first;
  Bun.sleepSync(MERGE_STATE_RECHECK_DELAY_MS);
  return parseMergeStateResponse(fetchPullRequestMergeStateRaw(repo, prNumber, { cwd }));
}

// mt#1309: detect the GitHub Actions webhook-miss class (PR #763 lineage).
// Workflows are configured to fire on every PR, but rare GitHub-side webhook
// drops produce a PR with zero check_runs. Without this gate, such PRs can
// merge with no CI signal at all. The recovery path (push an empty commit to
// wake the webhook) is documented in /merge-coordination step 7a.
//
// API/parse failures are kept distinct from the webhook-miss case so the
// denial reason is actionable: a transport error needs investigation, not the
// empty-commit recovery.
//
// mt#2312: zero check_runs no longer emits the webhook-miss message
// unconditionally. `getMergeState` is a THUNK so the extra PR read is taken
// only on the zero path — the one place the answer changes anything, and
// already a deny path, so it costs nothing on an ordinary merge.
export function evaluateCheckRunsPresence(
  parseResult: CheckRunsParseResult,
  prNumber: string,
  headSha: string,
  getMergeState: () => MergeState
): CheckRunsPresenceResult {
  if (!parseResult.ok) {
    return {
      deny: true,
      reason:
        `Unable to query CI check_runs for PR #${prNumber} HEAD ${headSha.slice(0, 7)}: ${parseResult.error}. ` +
        `This is distinct from the webhook-miss class — it indicates a gh api transport/parse failure. ` +
        `Investigate the gh api error before retrying. ` +
        `If the failure persists, escalate via the bypass-merge path documented in /merge-coordination step 7a.`,
    };
  }
  if (parseResult.count > 0) {
    return { deny: false };
  }

  const where = `for PR #${prNumber} HEAD ${headSha.slice(0, 7)}`;
  const escalate = `escalate via the bypass-merge path documented in /merge-coordination step 7a.`;
  const state = getMergeState();

  switch (classifyZeroCheckRuns(state)) {
    case "merge-conflict":
      return {
        deny: true,
        reason:
          `No CI check_runs found ${where}, and the PR is NOT mergeable ` +
          `(mergeable: false${state.known && state.mergeableState ? `, mergeable_state: ${state.mergeableState}` : ""}). ` +
          `This is the unmergeable-branch class (mt#2312), NOT the webhook-miss class: GitHub cannot build ` +
          `refs/pull/${prNumber}/merge for a conflicted PR, so it never dispatched any pull_request workflow. ` +
          `Recovery: run session_update to merge main and resolve the conflict, then retry the merge. ` +
          `Do NOT push an empty commit — it cannot wake a webhook that was never missed, and it changes HEAD, ` +
          `invalidating any existing reviewer APPROVE and costing another review round.`,
      };
    case "webhook-miss":
      return {
        deny: true,
        reason:
          `No CI check_runs found ${where}, and the PR IS mergeable` +
          `${state.known && state.mergeableState ? ` (mergeable_state: ${state.mergeableState})` : ""}, ` +
          `so CI could have dispatched and did not. ` +
          `This is the GitHub Actions webhook-miss class (mt#1309 / PR #763 lineage). ` +
          `Recovery: push an empty commit to wake the webhook ` +
          `(session_commit with noFiles:true, noStage:true), wait ~30s, then retry the merge. ` +
          `If still 0 check_runs, ${escalate}`,
      };
    case "inconclusive":
      return {
        deny: true,
        reason:
          `No CI check_runs found ${where}, and the PR's mergeability could not be resolved ` +
          `(${state.known ? "GitHub is still computing it" : state.error}). ` +
          `Zero check_runs has TWO causes with opposite recoveries and this gate cannot tell them apart here (mt#2312): ` +
          `(1) the branch has merge conflicts, so GitHub never built refs/pull/${prNumber}/merge and dispatched nothing — ` +
          `recovery is session_update + resolve; or (2) a GitHub Actions webhook miss on a mergeable HEAD — ` +
          `recovery is an empty commit (session_commit with noFiles:true, noStage:true). ` +
          `Read the PR's mergeable field before choosing: gh api repos/<owner>/<repo>/pulls/${prNumber} --jq '.mergeable'. ` +
          `If it stays unresolved, ${escalate}`,
      };
  }
}

// ---------------------------------------------------------------------------
// Bundle-boot smoke check (mt#1787) — exported for tests
// ---------------------------------------------------------------------------

// The check_run name produced by .github/workflows/bundle-boot-smoke.yml.
// Single source of truth so tests, the workflow, and the gate cannot drift.
export const BUNDLE_BOOT_SMOKE_CHECK_NAME = "bundle-boot-smoke";

// Override env var honored by the gate. Registered as hook-only in
// packages/domain/src/configuration/sources/environment.ts (mt#1788 rule).
// Path corrected mt#4950: this said `src/domain/...`, which has not existed
// since the mt#2108 package extraction.
export const BUNDLE_BOOT_SMOKE_OVERRIDE_ENV = "MINSKY_SKIP_BUNDLE_SMOKE";

interface BundleBootCheckRun {
  // GitHub's Checks-API check_run shape, narrowed to the fields we read.
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  started_at?: unknown;
  completed_at?: unknown;
}

// Defensive name match (PR #1083 R1 NON-BLOCKING #3): GitHub's API typically
// returns `name` as the bare job name, but matrix jobs and certain
// workflow-name compositions can produce "<workflow-name> / <job-name>".
// Accept both shapes so future GitHub UX/API drift doesn't false-deny merges
// for a workflow that actually fired and passed.
// mt#4950: parameterized by check name so a second gated check can reuse the
// same match/parse/sort logic rather than copying it. Default preserves every
// existing caller's behaviour.
function matchesCheckName(name: string, checkName: string = BUNDLE_BOOT_SMOKE_CHECK_NAME): boolean {
  return name === checkName || name.endsWith(`/ ${checkName}`);
}

export interface BundleBootSmokeParseSuccess {
  ok: true;
  // Filtered to runs whose name matches BUNDLE_BOOT_SMOKE_CHECK_NAME (exactly
  // OR by `endsWith("/" + name)` to handle GitHub's "<workflow> / <job>"
  // naming variants). Sorted **latest-first** by completedAt (or startedAt
  // when not yet completed). PR #1083 R1 BLOCKING — recency matters: a later
  // failed re-run must override an earlier successful one. The eval function
  // below relies on `runs[0]` being the most-recent run.
  runs: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    htmlUrl: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }>;
}
export type BundleBootSmokeParseResult = BundleBootSmokeParseSuccess | CheckRunsParseFailure;

export interface BundleBootSmokeEvalResult {
  deny: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------------
// typecheck-infra gate (mt#4950) — exported for tests
// ---------------------------------------------------------------------------

// The check_run name produced by `.github/workflows/ci.yml`'s typecheck-infra job.
export const TYPECHECK_INFRA_CHECK_NAME = "typecheck-infra";

// Override env var honored by the gate. Registered as hook-only in
// packages/domain/src/configuration/sources/environment.ts (mt#1788 rule).
export const TYPECHECK_INFRA_OVERRIDE_ENV = "MINSKY_SKIP_TYPECHECK_INFRA";

/**
 * Deny a merge when `typecheck-infra` CONCLUDED non-success on the PR's HEAD.
 *
 * **Deliberately narrower than `evaluateBundleBootSmokePresence`, which denies on
 * four classes (API failure, absent, pending, non-success).** This one denies on
 * exactly the last: an explicit non-success conclusion. An absent check, a
 * pending one, and an unparseable API response all PASS.
 *
 * The asymmetry is the finding mt#4950 was filed on, not an oversight. What was
 * measured is that PRs #3603 and #3610 MERGED while this check was RED and
 * nothing objected — `infra/` silently stopped being typechecked. Denying on RED
 * closes exactly that. Denying on ABSENT would additionally make every webhook
 * miss a merge-stopper, which is a different failure this task did not measure
 * and does not own; `bundle-boot-smoke` takes that stricter posture because a
 * bundle that never booted is a deploy-crash risk, and an `infra/` type error is
 * not.
 *
 * Branch protection would be the more general home for this — the repo already
 * has `evaluateRequiredChecksStatus` reading whatever the base branch marks
 * required. It is NOT used here because that route is unavailable from agent
 * context: `forge_branch_protection_get main` returns
 * "Resource not accessible by integration" for the App token (probed
 * 2026-09-04). Recorded so a later reader with a stronger token can move this
 * to branch protection and delete the gate rather than re-deriving the choice.
 */
export function evaluateTypecheckInfraConclusion(
  parseResult: BundleBootSmokeParseResult,
  prNumber: string,
  headSha: string
): BundleBootSmokeEvalResult {
  // Parse failure: do NOT deny. The bundle gate treats this as its own denial
  // class because its absence is safety-critical; here an unreadable API
  // response is not evidence the typecheck failed.
  if (!parseResult.ok) return { deny: false };

  // PR #3617 R3 (BLOCKING): read the latest COMPLETED run, not `runs[0]`.
  //
  // `runs[0]` is the most recent run of any status, so a red run followed by a
  // rerun leaves an `in_progress` run in front — and passing on "not completed"
  // then let a merge through over a known-red terminal verdict, triggerable by
  // anyone with a rerun button. That is a bypass of exactly the failure this
  // gate exists to stop, and the reviewer found it.
  //
  // Falling back to the latest COMPLETED run fixes it without adopting the
  // bundle gate's deny-on-pending posture: a rerun in flight no longer hides
  // the last real verdict, and a check that has genuinely never completed still
  // passes (see the docblock — absence is not this gate's condition).
  const latest = parseResult.runs.find((r) => r.status === "completed");
  if (!latest) return { deny: false };

  // `skipped` and `neutral` are not failures; GitHub uses them for jobs that
  // deliberately did not run.
  if (
    latest.conclusion === null ||
    latest.conclusion === "success" ||
    latest.conclusion === "skipped" ||
    latest.conclusion === "neutral"
  ) {
    return { deny: false };
  }

  const jobLink = latest.htmlUrl ? ` Job: ${latest.htmlUrl}` : "";
  // Only `failure` means a step ran and failed. A cancelled or timed-out job was
  // stopped, so it has diagnosed neither the types nor the setup.
  const meaning =
    latest.conclusion === "failure"
      ? `A failure here is either a type error in \`infra/\`, or a setup step failed first and ` +
        `\`infra/\` was not typechecked at all.${jobLink} Read the job log to tell which before ` +
        `overriding: the type check is its own step, after \`pulumi install\`.`
      : `The job did not finish, so it does not show whether \`infra/\` typechecks.${jobLink} ` +
        `Read the job log or rerun the job before overriding.`;
  return {
    deny: true,
    reason:
      `"${TYPECHECK_INFRA_CHECK_NAME}" concluded ${latest.conclusion} for PR #${prNumber} ` +
      `HEAD ${headSha.slice(0, 7)} (mt#4950). ${meaning}` +
      ` If \`pulumi install\` hung, the per-attempt bound may need re-deriving ` +
      `(mt#4950 sized it at 240s against a measured 109s cold install). ` +
      `Override after confirming \`bun run typecheck:infra\` passes locally (run ` +
      `\`pulumi install\` in \`infra/\` first): set ` +
      `${TYPECHECK_INFRA_OVERRIDE_ENV}=1.`,
  };
}

// Parse a `check-runs` response and filter it down to bundle-boot-smoke runs.
// Distinguishes API/parse failure from "the workflow ran but conclusion is X"
// so the gate can give an accurate, actionable diagnosis. As of mt#2617 the
// caller feeds this the SAME `check-runs?per_page=100` response shared with
// the presence and required-checks checks (previously a dedicated
// `?check_name=bundle-boot-smoke` server-side-filtered query) — this
// function already filters `check_runs[]` by name client-side (see
// `matchesBundleBootSmokeName` below), so the server-side filter was never
// load-bearing for correctness, only for response size.
export function parseBundleBootSmokeResponse(
  result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
  },
  // mt#4950: which check to filter to. Defaults to bundle-boot-smoke so every
  // pre-existing caller and test is unchanged.
  checkName: string = BUNDLE_BOOT_SMOKE_CHECK_NAME
): BundleBootSmokeParseResult {
  if (result.timedOut) {
    return {
      ok: false,
      error: `gh api timed out: ${result.stderr || "(no stderr)"}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh api exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    return { ok: false, error: "gh api returned empty response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      ok: false,
      error: `failed to parse gh api response as JSON: ${(e as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "gh api response is not an object" };
  }
  const obj = parsed as { check_runs?: unknown };
  if (!Array.isArray(obj.check_runs)) {
    return { ok: false, error: "gh api response missing check_runs[]" };
  }
  const runs = (obj.check_runs as BundleBootCheckRun[])
    .filter((r) => typeof r?.name === "string" && matchesCheckName(r.name, checkName))
    .map((r) => ({
      name: r.name as string,
      status: typeof r.status === "string" ? r.status : "unknown",
      conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
      htmlUrl: typeof r.html_url === "string" ? r.html_url : null,
      startedAt: typeof r.started_at === "string" ? r.started_at : null,
      completedAt: typeof r.completed_at === "string" ? r.completed_at : null,
    }))
    // Sort latest-first by completedAt (preferred — tells us which run is
    // the most recent terminal verdict) with startedAt as a fallback for
    // runs that haven't yet completed. PR #1083 R1 BLOCKING — without this
    // the eval would treat `runs[0]` as the API's order, which is not a
    // documented sort guarantee for the check_name-filtered endpoint.
    .sort((a, b) => {
      const aKey = a.completedAt ?? a.startedAt ?? "";
      const bKey = b.completedAt ?? b.startedAt ?? "";
      if (aKey === bKey) return 0;
      return aKey < bKey ? 1 : -1;
    });
  return { ok: true, runs };
}

// Evaluate whether a PR's HEAD commit has a passing bundle-boot-smoke
// check_run. Four denial classes:
//
//   1. API/parse failure — gh transport error, malformed response.
//      Distinct reason so operators investigate gh, not the workflow.
//   2. No matching check_run — the workflow never fired (most likely
//      cause: PR predates the workflow being added, or webhook miss
//      analogous to mt#1309).
//   3. Latest run still in progress / queued — wait for completion.
//   4. Latest run completed but conclusion !== "success" — the bundle
//      didn't boot cleanly, or a check sharing its build failed. Even if an earlier run succeeded, a later
//      re-run failure overrides — the gate must reflect current state.
//
// Pass: the LATEST run (sorted by completedAt then startedAt descending in
// `parseBundleBootSmokeResponse`) has conclusion === "success". This is the
// PR #1083 R1 BLOCKING fix — the prior `find(success)` semantics treated
// the presence of any historical success as sufficient, ignoring later
// re-run failures and rendering the gate unsafe.
export function evaluateBundleBootSmokePresence(
  parseResult: BundleBootSmokeParseResult,
  prNumber: string,
  headSha: string
): BundleBootSmokeEvalResult {
  if (!parseResult.ok) {
    return {
      deny: true,
      reason:
        `Unable to query bundle-boot-smoke check_run for PR #${prNumber} HEAD ${headSha.slice(0, 7)}: ${parseResult.error}. ` +
        `This is a gh api transport/parse failure — investigate before retrying. ` +
        `If the failure persists, set ${BUNDLE_BOOT_SMOKE_OVERRIDE_ENV}=1 to bypass after confirming local bundle-boot succeeds.`,
    };
  }
  if (parseResult.runs.length === 0) {
    return {
      deny: true,
      reason:
        `No "${BUNDLE_BOOT_SMOKE_CHECK_NAME}" check_run found for PR #${prNumber} HEAD ${headSha.slice(0, 7)} (mt#1787). ` +
        `This is the bundle-boot smoke CI gate — it builds dist/minsky.js and verifies /health responds 200 within 30s. ` +
        `Likely causes: (a) PR predates the workflow (rebase on main); ` +
        `(b) webhook miss (push an empty commit to wake it: session_commit { noFiles: true, noStage: true }); ` +
        `(c) workflow file is malformed (check the Actions tab). ` +
        `Override after confirming local bundle-boot succeeds: set ${BUNDLE_BOOT_SMOKE_OVERRIDE_ENV}=1.`,
    };
  }
  // Latest-first sort happens in the parser; runs[0] is the most recent.
  // Defensive destructuring for lint:strict (length check above guarantees
  // non-empty, but `!` is forbidden).
  const [latest] = parseResult.runs;
  if (!latest) {
    return {
      deny: true,
      reason:
        `bundle-boot-smoke check_run state for PR #${prNumber} HEAD ${headSha.slice(0, 7)} ` +
        `is internally inconsistent (mt#1787). Investigate gh api output and the parser.`,
    };
  }
  if (latest.conclusion === "success") {
    return { deny: false };
  }
  // Latest run did not succeed. Discriminate "still running" from "completed but failed."
  if (latest.status !== "completed") {
    return {
      deny: true,
      reason:
        `bundle-boot-smoke check_run for PR #${prNumber} HEAD ${headSha.slice(0, 7)} is still ${latest.status} (mt#1787). ` +
        `Wait for the latest run to complete before merging.`,
    };
  }
  // Latest is completed and conclusion is not success — fail.
  const urlSuffix = latest.htmlUrl ? ` See: ${latest.htmlUrl}` : "";
  return {
    deny: true,
    reason:
      `Latest bundle-boot-smoke check_run for PR #${prNumber} HEAD ${headSha.slice(0, 7)} concluded ${latest.conclusion ?? "(no conclusion)"} (mt#1787). ` +
      `Either the deployed bundle did not boot cleanly, or one of the install and migration checks ` +
      `that share its build failed; the job summary names it. Fix before merging.${urlSuffix} ` +
      `Override after manual verification: set ${BUNDLE_BOOT_SMOKE_OVERRIDE_ENV}=1.`,
  };
}

// ---------------------------------------------------------------------------
// Required-checks status enforcement (mt#1938) — exported for tests
// ---------------------------------------------------------------------------

// Override env var honored by the required-checks gate. Registered as
// hook-only in src/domain/configuration/sources/environment.ts (mt#1788 rule).
export const REQUIRED_CHECKS_OVERRIDE_ENV = "MINSKY_SKIP_REQUIRED_CHECKS";

export const SMOKE_CHECK_OVERRIDE_ENV = "MINSKY_SKIP_SMOKE_CHECK";

export interface BranchProtectionParseSuccess {
  ok: true;
  requiredChecks: string[];
  enforceAdmins: boolean;
}
export type BranchProtectionParseResult = BranchProtectionParseSuccess | CheckRunsParseFailure;

// Parse a `gh api repos/.../branches/<branch>/protection` response. Extracts
// the list of required-status-check context names plus the enforce_admins
// flag (informational; the hook does not act on it but exposes it for
// observability — main-watch and `set-branch-protection.ts --check` use the
// same parser shape).
export function parseBranchProtectionResponse(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): BranchProtectionParseResult {
  if (result.timedOut) {
    return {
      ok: false,
      error: `gh api timed out: ${result.stderr || "(no stderr)"}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh api exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    return { ok: false, error: "gh api returned empty response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      ok: false,
      error: `failed to parse gh api response as JSON: ${(e as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "gh api response is not an object" };
  }
  const obj = parsed as {
    required_status_checks?: { contexts?: unknown; checks?: unknown };
    enforce_admins?: { enabled?: unknown } | boolean;
  };
  // GitHub's Branch Protection API supports two shapes for required-check names:
  //   - Older: `required_status_checks.contexts[]` — array of string names.
  //   - Newer: `required_status_checks.checks[]` — array of `{context, app_id}`.
  // Modern responses typically include both, but operators can set up protection
  // via the API such that only `checks[]` is populated and `contexts[]` is empty
  // or absent. Reject only when BOTH are missing — single-source-only responses
  // are valid (PR #1167 R1 BLOCKING #1).
  const contexts = obj.required_status_checks?.contexts;
  const checks = obj.required_status_checks?.checks;
  const namesFromContexts = Array.isArray(contexts)
    ? contexts.filter((c): c is string => typeof c === "string")
    : [];
  const namesFromChecks = Array.isArray(checks)
    ? (checks as Array<{ context?: unknown }>)
        .map((c) => c?.context)
        .filter((c): c is string => typeof c === "string")
    : [];
  if (!Array.isArray(contexts) && !Array.isArray(checks)) {
    return {
      ok: false,
      error: "gh api response missing both required_status_checks.contexts[] and .checks[]",
    };
  }
  // Union the two sources (deduplicate) so callers see every required check
  // name regardless of which field GitHub populated.
  const requiredChecks = Array.from(new Set([...namesFromContexts, ...namesFromChecks]));
  // enforce_admins can be `{enabled: true}` (GET response) or a bare bool
  // (rare; defensive).
  let enforceAdmins = false;
  if (typeof obj.enforce_admins === "boolean") {
    enforceAdmins = obj.enforce_admins;
  } else if (obj.enforce_admins && typeof obj.enforce_admins === "object") {
    enforceAdmins = obj.enforce_admins.enabled === true;
  }
  return { ok: true, requiredChecks, enforceAdmins };
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface AllCheckRunsParseSuccess {
  ok: true;
  runs: CheckRunSummary[];
  // GitHub's Checks API returns `total_count` indicating the total number of
  // check_runs on this commit across pagination. The caller (`per_page=100`)
  // gets at most 100 runs; if `totalCount > runs.length`, pagination would
  // be needed to see all runs. Surfaced here so the evaluator can warn rather
  // than silently produce a possibly-stale verdict (PR #1167 R1 NON-BLOCKING #3).
  totalCount: number;
}
export type AllCheckRunsParseResult = AllCheckRunsParseSuccess | CheckRunsParseFailure;

// Parse a `gh api .../commits/<sha>/check-runs?per_page=100` response into
// a flat list of all check_runs. Caller filters by name and sorts as needed.
// Unlike `parseBundleBootSmokeResponse`, this does NOT filter by name — the
// gate iterates over the required-check list and filters per-name.
export function parseAllCheckRunsResponse(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): AllCheckRunsParseResult {
  if (result.timedOut) {
    return {
      ok: false,
      error: `gh api timed out: ${result.stderr || "(no stderr)"}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh api exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    return { ok: false, error: "gh api returned empty response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      ok: false,
      error: `failed to parse gh api response as JSON: ${(e as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "gh api response is not an object" };
  }
  const obj = parsed as { check_runs?: unknown; total_count?: unknown };
  if (!Array.isArray(obj.check_runs)) {
    return { ok: false, error: "gh api response missing check_runs[]" };
  }
  const runs = (obj.check_runs as BundleBootCheckRun[])
    .filter((r) => typeof r?.name === "string")
    .map((r) => ({
      name: r.name as string,
      status: typeof r.status === "string" ? r.status : "unknown",
      conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
      htmlUrl: typeof r.html_url === "string" ? r.html_url : null,
      startedAt: typeof r.started_at === "string" ? r.started_at : null,
      completedAt: typeof r.completed_at === "string" ? r.completed_at : null,
    }));
  // Trust GitHub's `total_count` when present (it's the canonical pagination-safe
  // field); fall back to runs.length when absent (older / non-paginated responses).
  const totalCount = typeof obj.total_count === "number" ? obj.total_count : runs.length;
  return { ok: true, runs, totalCount };
}

// Pick the latest check_run matching `checkName`, using the same matching
// rule as `matchesBundleBootSmokeName` (exact OR workflow-prefixed
// `<workflow> / <jobName>`). Sorts by completedAt then startedAt
// descending, matching the bundle-boot-smoke recency semantics so a later
// re-run failure overrides an earlier success.
export function pickLatestRunByName(
  runs: CheckRunSummary[],
  checkName: string
): CheckRunSummary | undefined {
  const matchesName = (name: string): boolean =>
    name === checkName || name.endsWith(`/ ${checkName}`);
  const filtered = runs.filter((r) => matchesName(r.name));
  if (filtered.length === 0) return undefined;
  const sorted = [...filtered].sort((a, b) => {
    const aKey = a.completedAt ?? a.startedAt ?? "";
    const bKey = b.completedAt ?? b.startedAt ?? "";
    if (aKey === bKey) return 0;
    return aKey < bKey ? 1 : -1;
  });
  return sorted[0];
}

export interface RequiredChecksStatusResult {
  deny: boolean;
  reason?: string;
}

// mt#1938: enforce that every branch-protection-required status check has
// concluded `success` on the PR HEAD. This generalizes the bundle-boot-smoke
// conclusion-check pattern (mt#1787) to all required checks, and is the
// load-bearing Claude-Code-tool-layer fix for the main-red incident class.
//
// Failure modes (each gets a distinct denial reason for actionable triage):
//   1. Branch-protection lookup failed (transport/parse) — investigate gh
//      before retrying; do NOT default-allow.
//   2. Check-runs lookup failed — same posture.
//   3. Branch protection returned 0 required checks — pass silently
//      (no contract to enforce; the presence-only floor still applies).
//   4. A required check has no matching run — DENY. The check was supposed
//      to fire but didn't (webhook miss, workflow disabled, predates the
//      contexts list).
//   5. A required check's latest run is queued/in_progress — DENY (wait).
//   6. A required check's latest run completed but conclusion !== "success"
//      — DENY (this is the originating-incident class).
//
// `enforceAdmins` is included in the result-input but NOT acted on by this
// gate; it's surfaced in the parseBranchProtectionResponse output for
// observability and for the `set-branch-protection.ts --check` audit.
export function evaluateRequiredChecksStatus(
  protection: BranchProtectionParseResult,
  allRuns: AllCheckRunsParseResult,
  prNumber: string,
  headSha: string
): RequiredChecksStatusResult {
  if (!protection.ok) {
    return {
      deny: true,
      reason:
        `Unable to query branch protection for PR #${prNumber} HEAD ${headSha.slice(0, 7)} (mt#1938): ${protection.error}. ` +
        `This is a gh api transport/parse failure — investigate before retrying. ` +
        `Override after manual verification: set ${REQUIRED_CHECKS_OVERRIDE_ENV}=1.`,
    };
  }
  if (protection.requiredChecks.length === 0) {
    // No required checks configured — nothing to enforce. The mt#1309
    // presence-only gate still provides a floor.
    return { deny: false };
  }
  if (!allRuns.ok) {
    return {
      deny: true,
      reason:
        `Unable to query check_runs for PR #${prNumber} HEAD ${headSha.slice(0, 7)} (mt#1938): ${allRuns.error}. ` +
        `This is a gh api transport/parse failure — investigate before retrying. ` +
        `Override after manual verification: set ${REQUIRED_CHECKS_OVERRIDE_ENV}=1.`,
    };
  }

  // Pagination guardrail (PR #1167 R1 NON-BLOCKING #3): if GitHub reports more
  // check_runs than we fetched in a single `?per_page=100` page, the result is
  // possibly truncated — the latest run for a required check could be in an
  // unreturned page, making the gate's verdict stale. Deny rather than risk a
  // false-pass. Override is available for the rare legitimate case (operator
  // has manually verified state). Tracking a follow-up to paginate properly is
  // appropriate if this fires in practice.
  if (allRuns.totalCount > allRuns.runs.length) {
    return {
      deny: true,
      reason:
        `Check_runs response for PR #${prNumber} HEAD ${headSha.slice(0, 7)} is truncated ` +
        `(total_count=${allRuns.totalCount}, returned=${allRuns.runs.length}; mt#1938 pagination guardrail). ` +
        `The required-checks status gate cannot guarantee a fresh verdict because the latest run ` +
        `for a required check might be on an unreturned page. ` +
        `Override after manual verification: set ${REQUIRED_CHECKS_OVERRIDE_ENV}=1. ` +
        `If this fires routinely, file a follow-up to paginate the check-runs query.`,
    };
  }

  for (const checkName of protection.requiredChecks) {
    const latest = pickLatestRunByName(allRuns.runs, checkName);
    if (!latest) {
      return {
        deny: true,
        reason:
          `Required status check "${checkName}" has no matching check_run on PR #${prNumber} HEAD ${headSha.slice(0, 7)} (mt#1938). ` +
          `This is the missing-required-check class — branch protection lists "${checkName}" as required but no run with that name fired. ` +
          `Likely causes: (a) PR predates the workflow producing this check; ` +
          `(b) webhook miss (push an empty commit to wake it: session_commit { noFiles: true, noStage: true }); ` +
          `(c) workflow file is malformed (check the Actions tab). ` +
          `Override after manual verification: set ${REQUIRED_CHECKS_OVERRIDE_ENV}=1.`,
      };
    }
    if (latest.status !== "completed") {
      return {
        deny: true,
        reason:
          `Required status check "${checkName}" for PR #${prNumber} HEAD ${headSha.slice(0, 7)} is still ${latest.status} (mt#1938). ` +
          `Wait for the latest run to complete before merging.`,
      };
    }
    if (latest.conclusion !== "success") {
      const urlSuffix = latest.htmlUrl ? ` See: ${latest.htmlUrl}` : "";
      return {
        deny: true,
        reason:
          `Required status check "${checkName}" for PR #${prNumber} HEAD ${headSha.slice(0, 7)} concluded ${latest.conclusion ?? "(no conclusion)"} (mt#1938). ` +
          `A required CI check failed — fix before merging.${urlSuffix} ` +
          `Override after manual verification: set ${REQUIRED_CHECKS_OVERRIDE_ENV}=1.`,
      };
    }
  }

  return { deny: false };
}

// ---------------------------------------------------------------------------
// mt#2055: Structured review provenance — inspection + legacy fallback
// ---------------------------------------------------------------------------

export const PROVENANCE_MARKER_START = "<!-- minsky-review-provenance:";
export const PROVENANCE_MARKER_END = " -->";

export interface ReviewProvenance {
  specVerification: Array<{ criterion: string; status: string; evidence: string }>;
  docImpact: { kind: string; evidence: string; affectedDocs?: string[] } | null;
  findings: { blocking: number; nonBlocking: number };
  conclusion: { event: string; summary: string } | null;
  // adoptionSweep is null for legacy reviews (pre-mt#2059); an array for new reviews.
  adoptionSweep: Array<{
    symbol: string;
    kind: string;
    consumersFound: string[];
    classification: string;
    notes?: string;
  }> | null;
}

export function parseReviewProvenance(body: string): ReviewProvenance | null {
  const startIdx = body.indexOf(PROVENANCE_MARKER_START);
  if (startIdx === -1) return null;

  const jsonStart = startIdx + PROVENANCE_MARKER_START.length;
  const endIdx = body.indexOf(PROVENANCE_MARKER_END, jsonStart);
  if (endIdx === -1) return null;

  try {
    const parsed = JSON.parse(body.slice(jsonStart, endIdx));
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.specVerification)) return null;
    for (const sv of parsed.specVerification) {
      if (!sv || typeof sv.criterion !== "string" || typeof sv.evidence !== "string") return null;
    }
    if (parsed.docImpact !== null) {
      if (
        !parsed.docImpact ||
        typeof parsed.docImpact !== "object" ||
        typeof parsed.docImpact.kind !== "string" ||
        typeof parsed.docImpact.evidence !== "string"
      )
        return null;
    }
    if (
      !parsed.findings ||
      typeof parsed.findings.blocking !== "number" ||
      typeof parsed.findings.nonBlocking !== "number"
    )
      return null;
    if (parsed.conclusion !== null) {
      if (
        !parsed.conclusion ||
        typeof parsed.conclusion !== "object" ||
        typeof parsed.conclusion.event !== "string" ||
        typeof parsed.conclusion.summary !== "string"
      )
        return null;
    }
    // adoptionSweep: accept null (legacy reviews) or an array of entries (mt#2059).
    if (parsed.adoptionSweep !== null && parsed.adoptionSweep !== undefined) {
      if (!Array.isArray(parsed.adoptionSweep)) return null;
      for (const entry of parsed.adoptionSweep) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.symbol !== "string" ||
          typeof entry.kind !== "string" ||
          typeof entry.classification !== "string" ||
          !Array.isArray(entry.consumersFound)
        )
          return null;
      }
    }
    return parsed as ReviewProvenance;
  } catch {
    return null;
  }
}

export interface ProvenanceValidation {
  valid: boolean;
  reasons: string[];
}

export function validateProvenance(provenance: ReviewProvenance): ProvenanceValidation {
  const reasons: string[] = [];

  const nonVacuousSpec = provenance.specVerification.filter(
    (sv) => sv.criterion.trim().length > 0 && sv.evidence.trim().length > 0
  );
  // mt#2142: when specVerification is EMPTY (model skipped the tool call)
  // AND the review has 0 blocking findings, treat as valid — the model
  // reviewed the PR and found nothing to verify. Non-empty-but-vacuous
  // entries are always rejected (the model attempted spec-verification but
  // produced junk — that's a real gap regardless of blocking count).
  const isEmptySpec = provenance.specVerification.length === 0;
  const hasBlockingFindings = provenance.findings.blocking > 0;
  if (nonVacuousSpec.length === 0 && (!isEmptySpec || hasBlockingFindings)) {
    reasons.push(
      "No non-vacuous spec-verification entries (submit_spec_verification with criterion + evidence)."
    );
  }

  if (!provenance.docImpact) {
    reasons.push("No documentation-impact assessment (submit_documentation_impact not called).");
  } else if (provenance.docImpact.evidence.trim().length === 0) {
    reasons.push("Documentation-impact assessment has vacuous (empty) evidence.");
  }

  return { valid: reasons.length === 0, reasons };
}

export interface ReviewContentResult {
  deny: boolean;
  reason?: string;
  /**
   * mt#2989 — set when a REQUEST_CHANGES denial was overridden via an
   * operator-approved grant. When present, `deny` is false BECAUSE the override
   * fired; the entry point emits the audit line + fire-log grant classification.
   */
  overrideAuditReason?: string;
  /** mt#2989 — the authorizing Ask id, for the fire-log override record. */
  overrideAskId?: string;
}

/** mt#2989 — outcome of consulting the grant channel for a REQUEST_CHANGES override. */
export type RequestChangesOverrideDecision =
  | { authorized: true; auditReason: string; askId: string }
  | { authorized: false; fabricationWarning: string }
  | { authorized: false };

/**
 * mt#2989 — resolves whether a REQUEST_CHANGES finding on `(pr, headSha)` is
 * overridden by an operator-approved, server-re-verified, one-shot grant.
 * Injectable so `validateReviewContent` stays a pure, filesystem/CLI-free
 * function in tests; the entry point wires the real grant-channel resolver.
 */
export type RequestChangesOverrideResolver = (ctx: {
  pr: string;
  headSha: string | undefined;
}) => RequestChangesOverrideDecision;

/**
 * mt#2989 — the real grant-channel resolver for the REQUEST_CHANGES override.
 * Closes over `repo` ("owner/repo"). Reads the ADR-028 D8 grant store scoped to
 * `<owner/repo>#<pr>@<headSha>` and — only on a matching grant — re-verifies the
 * linked Ask server-side before authorizing and consuming it one-shot.
 *
 * Posture (deliberately NOT fail-open — this guard gates an irreversible merge):
 *   - no grant                       → not authorized, no warning (normal deny)
 *   - grant without an askId          → not authorized, LOUD warning (malformed)
 *   - grant, Ask not approved/unavail → not authorized, LOUD warning
 *   - grant + Ask operator-approved   → authorize, mark consumed (one-shot), audit
 */
export function makeRequestChangesOverrideResolver(
  repo: string,
  deps: {
    readStore?: typeof readGuardGrantStore;
    verify?: typeof verifyApprovedAsk;
    consume?: typeof markGuardGrantConsumed;
    now?: () => number;
  } = {}
): RequestChangesOverrideResolver {
  const readStore = deps.readStore ?? readGuardGrantStore;
  const verify = deps.verify ?? verifyApprovedAsk;
  const consume = deps.consume ?? markGuardGrantConsumed;
  const now = deps.now ?? Date.now;

  return ({ pr, headSha }) => {
    if (!headSha) return { authorized: false };
    const scope = `${repo}#${pr}@${headSha}`;
    const matchCtx = { guardName: GUARD_NAME, scope };

    const store = readStore(getGuardGrantStorePath());
    if (store.status !== "ok") return { authorized: false };

    const grant = findValidGuardGrant(store.grants, matchCtx, now());
    if (!grant) return { authorized: false };

    if (!grant.askId) {
      return {
        authorized: false,
        fabricationWarning:
          "A grant for this merge gate is present but carries no authorization Ask — refusing " +
          "(a merge-gate override must rest on an operator-approved authorization.approve Ask).",
      };
    }

    const verdict = verify(grant.askId);
    if (verdict.verdict !== "approved") {
      return {
        authorized: false,
        fabricationWarning:
          `A grant referencing Ask ${grant.askId} is present, but that Ask did not verify as ` +
          `operator-approved (${verdict.verdict}: ${verdict.detail}) — refusing the override.`,
      };
    }

    const consumed = consume(getGuardGrantStorePath(), matchCtx);
    if (!consumed) {
      // Spent between find and consume — treat as no override rather than
      // permitting on an already-consumed grant.
      return { authorized: false };
    }

    return {
      authorized: true,
      askId: grant.askId,
      auditReason:
        `PR #${pr} HEAD ${headSha.slice(0, 7)} ask=${grant.askId} ` +
        `grant-reason="${grant.reason}"`,
    };
  };
}

export const EXPECTED_REVIEWER_LOGIN = "minsky-reviewer[bot]";

type ReviewEntry = {
  body: string;
  commit_id: string;
  submitted_at: string;
  user_login?: string;
};

/** One name for every account of an app: `x`, `x[bot]` and gh's `app/x`. */
function accountName(login: string): string {
  return login
    .toLowerCase()
    .replace(/^app\//, "")
    .replace(/\[bot\]$/, "");
}

export function validateReviewContent(
  reviews: ReviewEntry[],
  pr: string,
  headSha: string | undefined,
  resolveRequestChangesOverride?: RequestChangesOverrideResolver,
  prAuthor?: string
): ReviewContentResult {
  const sorted = [...reviews]
    .filter((r) => r.body)
    .sort((a, b) => new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime());

  // Try structured path: find the most recent review with a provenance block
  // from the expected reviewer identity
  for (const review of sorted) {
    const provenance = parseReviewProvenance(review.body);
    if (!provenance) continue;

    // Only the reviewer's own account counts; an unknown account is not it (mt#5972).
    if (review.user_login !== EXPECTED_REVIEWER_LOGIN) continue;

    // Structured review found — check freshness
    if (headSha && review.commit_id !== headSha) {
      return {
        deny: true,
        reason:
          `Bot review on PR #${pr} is stale — structured provenance covers commit ` +
          `${review.commit_id.slice(0, 7)} but PR HEAD is ${headSha.slice(0, 7)}. ` +
          `Push a new commit or re-trigger the reviewer bot to review the latest changes.`,
      };
    }

    // Validate structural content
    const validation = validateProvenance(provenance);
    if (!validation.valid) {
      return {
        deny: true,
        reason:
          `Bot review on PR #${pr} at commit ${(review.commit_id ?? "unknown").slice(0, 7)} ` +
          `has structural gaps: ${validation.reasons.join(" ")} ` +
          `The reviewer bot either did not assess these areas or the assessment failed to post.`,
      };
    }

    // Check conclusion event — REQUEST_CHANGES means outstanding blocking findings
    if (provenance.conclusion?.event === "REQUEST_CHANGES") {
      const baseReason =
        `Bot review on PR #${pr} at commit ${(review.commit_id ?? "unknown").slice(0, 7)} ` +
        `requested changes. Address the blocking findings before merging`;

      // mt#2989: consult the operator-approved grant channel for a
      // verified-false-positive override BEFORE denying. Only this branch is
      // overridable — stale / structural-gap / smoke / checks denials are not.
      const override = resolveRequestChangesOverride?.({ pr, headSha });
      if (override?.authorized) {
        return {
          deny: false,
          overrideAuditReason: override.auditReason,
          overrideAskId: override.askId,
        };
      }
      if (override && "fabricationWarning" in override) {
        return { deny: true, reason: `${baseReason}. ${override.fabricationWarning}` };
      }
      return {
        deny: true,
        reason:
          `${baseReason}. If this finding is a verified false positive, an operator can authorize a ` +
          `one-shot override: file an authorization.approve Ask, then \`bun ` +
          `scripts/grant-guard-override.ts --guard require-review-before-merge --scope ` +
          `<owner/repo>#${pr}@${headSha ?? "<sha>"} --ask <askId> --reason "<disproof>"\` (mt#2989).`,
      };
    }

    // Structured review is valid and fresh
    return { deny: false };
  }

  // Legacy fallback: no provenance block found in any review — use text-matching.
  // mt#5972: the author cannot review their own change. When either account is
  // unknown, the review does not count.
  const independent = sorted.filter(
    (r) => prAuthor && r.user_login && accountName(r.user_login) !== accountName(prAuthor)
  );
  const authorNote = prAuthor
    ? "Reviews by the pull request's author do not count."
    : "The pull request's author could not be read, so no unmarked review counts.";
  const hasSpec = independent.some((r) => /spec[- ]verification/i.test(r.body));
  if (!hasSpec) {
    return {
      deny: true,
      reason:
        `Review on PR #${pr} lacks spec-verification section. ` +
        `${authorNote} Ensure the reviewer bot posts a review with spec verification before merging.`,
    };
  }

  const hasDocImpact = independent.some((r) => /documentation[- ]impact/i.test(r.body));
  if (!hasDocImpact) {
    return {
      deny: true,
      reason:
        `Review on PR #${pr} lacks documentation-impact section. ` +
        `${authorNote} Ensure the reviewer bot posts a review with documentation-impact assessment before merging.`,
    };
  }

  // Legacy staleness check
  if (headSha) {
    const specReviews = independent.filter((r) => /spec[- ]verification/i.test(r.body));
    const latestReview = specReviews[0];
    if (latestReview && latestReview.commit_id !== headSha) {
      return {
        deny: true,
        reason:
          `Review on PR #${pr} is stale — covers commit ${latestReview.commit_id.slice(0, 7)} ` +
          `but PR HEAD is ${headSha.slice(0, 7)}. ` +
          `Push a new commit or re-trigger the reviewer bot to review the latest changes.`,
      };
    }
  }

  return { deny: false };
}

// ---------------------------------------------------------------------------
// Smoke-status enforcement (mt#2060)
// ---------------------------------------------------------------------------

export type SmokeStatus = "pass" | "fail" | "skipped" | "absent";

export function parseSmokeStatus(reviewBody: string): SmokeStatus {
  const match = reviewBody.match(/(?:^|\n)\s*\*{0,2}Smoke:\*{0,2}\s*`?(pass|fail|skipped)`?/i);
  if (!match || !match[1]) return "absent";
  return match[1].toLowerCase() as SmokeStatus;
}

export interface SmokeCheckResult {
  deny: boolean;
  reason?: string;
}

export function evaluateSmokeStatus(
  reviews: ReviewEntry[],
  pr: string,
  expectedBotLogin: string
): SmokeCheckResult {
  for (const review of reviews) {
    if (!review.body) continue;
    const status = parseSmokeStatus(review.body);
    if (status === "fail") {
      return {
        deny: true,
        reason:
          `Review on PR #${pr} reports Smoke: fail. ` +
          `Smoke failures block merge regardless of CI status.`,
      };
    }
  }

  const hasPassingSmoke = reviews.some((r) => {
    if (!r.body) return false;
    const s = parseSmokeStatus(r.body);
    return s === "pass" || s === "skipped";
  });
  if (hasPassingSmoke) return { deny: false };

  const allBot = reviews.every((r) => r.user_login === expectedBotLogin);
  if (allBot) return { deny: false };

  const hasNonBotReview = reviews.some((r) => r.user_login && r.user_login !== expectedBotLogin);
  if (hasNonBotReview) {
    return {
      deny: true,
      reason:
        `Non-bot review on PR #${pr} lacks a Smoke: field. ` +
        `Per /merge-coordination §6.3, the smoke test must be run and its outcome ` +
        `recorded in the review body (Smoke: pass | fail | skipped).`,
    };
  }

  return { deny: false };
}

/** What is known about a merge whose pull request this gate could not find. */
export interface MissingPullRequest {
  headBranch: string;
  /** `owner/repo`, or null when it could not be read from `repoDir`. */
  repo: string | null;
  repoDir: string;
  /** Why GitHub could not be asked. Absent when it answered that there is none. */
  failure?: string;
  /** The call names `task` and no `sessionId`, so naming the workspace can help. */
  onlyTask: boolean;
}

/** The refusal for a merge without a pull request to check. Pure. */
export function buildMissingPullRequestReason(missing: MissingPullRequest): string {
  const { headBranch, repo, repoDir, failure, onlyTask } = missing;
  const lead = `[${GUARD_NAME}] Merge refused: this check could not`;
  if (!repo) {
    const wayOut = onlyTask
      ? "With only `task`, the repository comes from the shell's folder. Name the workspace of the " +
        "task as well, with its full `sessionId`."
      : "Check the `origin` remote of that folder.";
    return (
      `${lead} read the GitHub repository from the \`origin\` of ${repoDir}, so it could not look ` +
      `for the pull request on ${headBranch}. ${wayOut}`
    );
  }
  const answer = failure
    ? `GitHub could not be asked: ${failure}`
    : "GitHub answered that there is none.";
  const otherBranch = onlyTask
    ? " If the pull request is on a branch with another name, such as a Codex branch, name its " +
      "workspace as well, with its full `sessionId`."
    : "";
  return (
    `${lead} find an open pull request on ${headBranch} in ${repo}. ${answer}\n\n` +
    `Check the name of the task or workspace in the call, and whether GitHub answers ` +
    `(\`gh auth status\`).${otherBranch}`
  );
}

/**
 * Entrypoint body, wrapped in an `async function` (mirrors
 * `check-task-spec-read.ts`'s established convention for this exact class of
 * tsgo gap) rather than left as a bare top-level `if (import.meta.main) { ...
 * }` block: CI's `tsgo` typecheck does not always narrow a nullable local
 * (e.g. `repo`, `ref`) past a bare (non-`return`ed) call to a locally-defined
 * `never`-returning closure the same way it narrows past an explicit
 * `return` — confirmed empirically here (mt#3084): the bare-statement form
 * compiled clean in every OTHER merge-gate hook this task instruments, but
 * tsgo failed to narrow `repo`/`ref` specifically in THIS file's longer,
 * multi-branch flow. Wrapping in a real function makes `return
 * recordAndExit(...)` both valid and the correctly-narrowing form.
 */
async function main(): Promise<void> {
  const startMs = Date.now();
  const input = await readInput<ToolHookInput>();
  // mt#3084 (evaluation-loop Phase 3): fire-log every evaluation, exactly
  // once per invocation regardless of which exit fires below. This gate has
  // THREE independent inline override checks (smoke, bundle-boot-smoke,
  // required-checks) below, none of which exit immediately — each
  // neutralizes ONE downstream deny check and the hook keeps going. Track
  // whichever fired most recently in `overrideFields` and attach it to
  // whichever recordAndExit call actually fires; if more than one override
  // is active in the same invocation the last one tracked wins (a rare
  // multi-override case — still records a real, non-misleading override
  // signal, just not a full enumeration of every escape hatch consulted).
  const fireLogContext: MergeGateFireLogContext = {};
  const recordAndExit: RecordAndExit = makeRecordAndExit(
    GUARD_NAME,
    startMs,
    input,
    undefined,
    fireLogContext
  );
  let overrideFields: MergeGateOverrideFields | undefined;

  // mt#3355: `session_pr_merge` takes EITHER `task` or `sessionId`, both optional. Reading
  // `tool_input.task` alone and exiting `allow` when empty meant a `sessionId`-invoked
  // merge bypassed THIS gate — the one requiring a `minsky-reviewer[bot]` approval before
  // any PR can land — with no warning at all. Resolve through the shared resolver, record
  // which source produced the id, and WARN rather than allow when neither does.
  const resolution = resolveMergeGateTaskId(input);
  fireLogContext.taskResolutionSource = resolution.source;
  if (resolution.taskId === null) {
    const { decision, output } = unresolvedMergeOutcome(GUARD_NAME, resolution);
    writeOutput(output);
    // mt#3920: UNSET, deliberately — no pull request resolved, so the gate never ran its
    // check. Neither a clean decision nor a crash: nothing broke, there was simply
    // nothing to check against.
    return recordAndExit(decision);
  }

  // mt#2617 absorbed scope (mt#2653 item 5): derive owner/repo from the git
  // remote instead of hardcoding "edobry/minsky" (was hardcoded in 6 places
  // in this file).
  //
  // mt#5999: this gate refuses when it cannot find the pull request, whatever the
  // reason. It is the one that requires a review, and it refuses already when the
  // reviews or the required checks cannot be read. Letting the merge pass here was
  // silent. The four sibling gates warn or allow; one refusal is enough.
  const { headBranch, repoDir } = resolution;
  const onlyTask = resolution.source === "tool_input" && !input.tool_input?.["sessionId"];
  const refuseWithoutPullRequest = (repository: string | null, failure?: string) => {
    const missing = { headBranch, repo: repository, repoDir, failure, onlyTask };
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: buildMissingPullRequestReason(missing),
      },
    });
  };
  const repo = deriveRepoFromGit(repoDir);
  if (!repo) {
    refuseWithoutPullRequest(null);
    // mt#3920: `crashed` — the repository could not be read, so the gate could not run. The
    // refusal is about a broken probe, not a verdict on a pull request.
    return recordAndExit("deny", undefined, "crashed");
  }

  // mt#2617: ONE call resolves pr/headSha/baseBranch together (was a
  // number+headRefOid-only TSV query). baseBranch resolves the PR's actual
  // base branch dynamically instead of the prior hardcoded "main" (mt#2653
  // item 5), used below by the branch-protection fetch.
  const ref = resolvePrRefByBranch(repo, headBranch, { cwd: repoDir });
  if (ref.status !== "found") {
    const failure = ref.status === "failed" ? ref.error : undefined;
    refuseWithoutPullRequest(repo, failure);
    // mt#3920: GitHub's answer that there is none is a verdict on real data. A failed call is not.
    return recordAndExit("deny", undefined, failure === undefined ? "decided" : "crashed");
  }
  const { pr, headSha, baseBranch, author } = ref;

  // Get all reviews (include user.login for reviewer identity enforcement)
  const reviewsJson = fetchReviewsRaw(repo, pr, { cwd: repoDir });
  let reviews: Array<{
    body: string;
    commit_id: string;
    submitted_at: string;
    user_login?: string;
  }>;
  // mt#3920: a failed fetch and a PR with genuinely no reviews both arrive at the
  // no-review deny below, via an empty array. They are NOT the same evidence: the first
  // means the gate's probe broke, the second is a real verdict. Track which one happened
  // so the fire-log record can say — without changing what is decided (both still deny).
  //
  // R1: keyed on the SUBPROCESS RESULT first, not only on a parse throw. An earlier draft
  // set this in the `catch` alone, which reads probe health off the STRING SHAPE of stdout:
  // a `gh` call that fails but still emits parseable JSON — an empty array with the real
  // error on stderr, or a wrapper normalizing a failure to `[]` — parses cleanly and would
  // have been recorded `decided`. That is the exact misclassification this task exists to
  // remove, reintroduced one layer down. Non-zero exit is the primary signal; the parse
  // throw is the fallback for a zero-exit call that emitted garbage.
  let reviewsFetchFailed = reviewsJson.exitCode !== 0;
  try {
    const raw = JSON.parse(reviewsJson.stdout.trim()) as Array<{
      body: string;
      commit_id: string;
      submitted_at: string;
      user?: { login?: string };
    }>;
    reviews = raw.map((r) => ({
      body: r.body,
      commit_id: r.commit_id,
      submitted_at: r.submitted_at,
      user_login: r.user?.login,
    }));
  } catch {
    reviews = [];
    reviewsFetchFailed = true;
  }

  // Check that at least one review exists
  if (reviews.length === 0) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `No review on PR #${pr}. Ensure the reviewer bot posts a review before merging.`,
      },
    });
    // mt#3920: `crashed` when the reviews fetch/parse failed — the deny is correct either
    // way, but a broken forge transport is not clean-run evidence. A genuinely empty
    // review list IS a verdict on real data, so that case is `decided`.
    return recordAndExit("deny", undefined, reviewsFetchFailed ? "crashed" : "decided");
  }

  // mt#2055: structured provenance inspection with text-matching fallback.
  // Reviews posted by minsky-reviewer[bot] with output tools (mt#1395+) embed a
  // <!-- minsky-review-provenance:{...} --> HTML comment carrying the structured
  // tool-call summary. If a provenance block exists on a review covering HEAD,
  // validate structurally. Otherwise fall back to legacy text-matching.
  const provenanceResult = validateReviewContent(
    reviews,
    pr,
    headSha,
    makeRequestChangesOverrideResolver(repo),
    author
  );
  if (provenanceResult.deny && provenanceResult.reason) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: provenanceResult.reason,
      },
    });
    // mt#3920: `decided` — every exit from here on is downstream of a completed review
    // fetch and a real evaluation of its content, so each is clean-run evidence. The
    // `overrideFields` attached below come from sub-check overrides (smoke,
    // bundle-boot-smoke, required-checks) that neutralize ONE downstream check while the
    // gate keeps running — unlike a top-level override, which would exit unevaluated.
    return recordAndExit("deny", undefined, "decided");
  }

  // mt#2989: a REQUEST_CHANGES finding was overridden via the operator-approved
  // grant channel. Emit a durable audit line (naming the Ask + PR@HEAD + grant
  // reason — none of which is a secret) and record the grant override in the
  // fire log. The other gates below (smoke, required-checks) STILL run — the
  // override forgives the false-positive review finding, not CI failures.
  // Audit lines go to stderr. Stdout carries one JSON object or nothing: with anything else
  // there, Claude Code drops the whole output, a later refusal included (mt#3625, mt#6007).
  if (!provenanceResult.deny && provenanceResult.overrideAuditReason) {
    process.stderr.write(
      "[require-review-before-merge] REQUEST_CHANGES overridden via operator-approved grant " +
        `channel — ${provenanceResult.overrideAuditReason}, ${new Date().toISOString()}\n`
    );
    overrideFields = {
      overrideClassification: "authorized_exception",
      overrideSource: "grant",
      overrideGrantAsk: provenanceResult.overrideAskId,
    };
  }

  // mt#2060: Smoke-status enforcement — block on Smoke: fail in any review;
  // require Smoke field in non-bot reviews. Bot reviews legitimately lack
  // a Smoke field because the bot runs in a GitHub App container with no shell.
  // Reviewer R1 BLOCKING #2 (mt#3084): value not echoed — hook output is
  // persisted to transcripts and ingested; presence/name only.
  const skipSmokeCheck = process.env[SMOKE_CHECK_OVERRIDE_ENV];
  if (skipSmokeCheck && /^(1|true|yes)$/i.test(skipSmokeCheck)) {
    process.stderr.write(
      `[require-review-before-merge] smoke check skipped via ${SMOKE_CHECK_OVERRIDE_ENV} set ` +
        `(PR #${pr}, HEAD ${headSha?.slice(0, 7) ?? "(unknown)"}, ${new Date().toISOString()}, value not echoed)\n`
    );
    overrideFields = {
      overrideEnvVar: SMOKE_CHECK_OVERRIDE_ENV,
      overrideClassification: classifyOverride(SMOKE_CHECK_OVERRIDE_ENV),
    };
  } else {
    const smokeResult = evaluateSmokeStatus(reviews, pr, EXPECTED_REVIEWER_LOGIN);
    if (smokeResult.deny && smokeResult.reason) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: smokeResult.reason,
        },
      });
      return recordAndExit("deny", overrideFields, "decided");
    }
  }

  // mt#2617: ONE `check-runs?per_page=100` fetch (skipped when headSha is
  // unavailable — the PR-ref query above returned no row) replaces what were
  // THREE separate queries (presence via per_page=1, bundle-boot-smoke via
  // check_name=, required-checks via per_page=100). All three parse
  // functions below operate on the SAME raw check-runs response shape and do
  // their own client-side filtering/sorting (parseBundleBootSmokeResponse and
  // parseAllCheckRunsResponse both already filter `check_runs[]` themselves —
  // neither depends on server-side filtering), and GitHub's `total_count` is
  // the true total regardless of page size — so a single per_page=100 fetch
  // satisfies all three without changing what gets parsed or denied.
  let checkRunsResp: CheckRunsFetchResult = {
    exitCode: 1,
    stdout: "",
    stderr: "not fetched",
  };
  if (headSha) {
    checkRunsResp = fetchCheckRunsRaw(repo, headSha, { cwd: repoDir });
    // mt#2888: audit line whenever the check-runs read came from the
    // forge-CLI fallback rather than the primary `gh api` call — visible
    // regardless of the eventual allow/deny outcome, so the transport
    // degradation is on the record either way.
    if (checkRunsResp.viaFallback) {
      process.stderr.write(
        `[require-review-before-merge] gh check-runs transport failure — used minsky forge check_runs_list fallback ` +
          `(PR #${pr}, HEAD ${headSha.slice(0, 7)}, ${new Date().toISOString()})\n`
      );
    }
  }

  // mt#1309: regression-detection for the GitHub Actions webhook-miss class.
  if (headSha) {
    const parseResult = parseCheckRunsResponse(checkRunsResp);
    // mt#2312: passed as a thunk, so the extra single-PR read happens ONLY on
    // the zero-check_runs path — which is already a denial, so an ordinary
    // merge pays nothing for it.
    const checkRunsResult = evaluateCheckRunsPresence(parseResult, pr, headSha, () =>
      readMergeState(repo, pr, repoDir)
    );
    if (checkRunsResult.deny && checkRunsResult.reason) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: checkRunsResult.reason,
        },
      });
      return recordAndExit("deny", overrideFields, "decided");
    }
  }

  // mt#1787: bundle-boot smoke gate — verify the deployed bundle actually boots.
  // Honors BUNDLE_BOOT_SMOKE_OVERRIDE_ENV escape valve for cases where the
  // operator has manually verified local boot but CI cannot run the workflow
  // (e.g., the workflow file itself is broken on the PR being merged).
  // Reviewer R1 BLOCKING #2 (mt#3084): value not echoed (see the smoke-check
  // override above for the rationale).
  const skipBundleSmoke = process.env[BUNDLE_BOOT_SMOKE_OVERRIDE_ENV];
  if (skipBundleSmoke && /^(1|true|yes)$/i.test(skipBundleSmoke)) {
    process.stderr.write(
      `[require-review-before-merge] bundle-boot smoke skipped via ${BUNDLE_BOOT_SMOKE_OVERRIDE_ENV} set ` +
        `(PR #${pr}, HEAD ${headSha?.slice(0, 7) ?? "(unknown)"}, ${new Date().toISOString()}, value not echoed)\n`
    );
    overrideFields = {
      overrideEnvVar: BUNDLE_BOOT_SMOKE_OVERRIDE_ENV,
      overrideClassification: classifyOverride(BUNDLE_BOOT_SMOKE_OVERRIDE_ENV),
    };
  } else if (headSha) {
    const bundleParseResult = parseBundleBootSmokeResponse(checkRunsResp);
    const bundleResult = evaluateBundleBootSmokePresence(bundleParseResult, pr, headSha);
    if (bundleResult.deny && bundleResult.reason) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: bundleResult.reason,
        },
      });
      return recordAndExit("deny", overrideFields, "decided");
    }
  }

  // mt#4950: typecheck-infra gate — deny only on an explicit non-success
  // conclusion (see `evaluateTypecheckInfraConclusion`'s docblock for why this
  // is narrower than the bundle gate above). Reuses the same shared
  // `checkRunsResp`, filtered to a different check name; no extra API call.
  const skipTypecheckInfra = process.env[TYPECHECK_INFRA_OVERRIDE_ENV];
  if (skipTypecheckInfra && /^(1|true|yes)$/i.test(skipTypecheckInfra)) {
    process.stderr.write(
      `[require-review-before-merge] typecheck-infra gate skipped via ${TYPECHECK_INFRA_OVERRIDE_ENV} set ` +
        `(PR #${pr}, HEAD ${headSha?.slice(0, 7) ?? "(unknown)"}, ${new Date().toISOString()}, value not echoed)\n`
    );
    overrideFields = {
      overrideEnvVar: TYPECHECK_INFRA_OVERRIDE_ENV,
      overrideClassification: classifyOverride(TYPECHECK_INFRA_OVERRIDE_ENV),
    };
  } else if (headSha) {
    const infraParseResult = parseBundleBootSmokeResponse(
      checkRunsResp,
      TYPECHECK_INFRA_CHECK_NAME
    );
    const infraResult = evaluateTypecheckInfraConclusion(infraParseResult, pr, headSha);
    if (infraResult.deny && infraResult.reason) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: infraResult.reason,
        },
      });
      return recordAndExit("deny", overrideFields, "decided");
    }
  }

  // mt#1938: required-checks status enforcement — generalize bundle-boot-smoke's
  // conclusion-check to every branch-protection-required status check. Closes
  // the agent-driven merge-path leg of the main-red coverage holes. The
  // operator-API and GitHub-UI merge paths are covered by branch protection
  // `enforce_admins: true` and the `main-watch` GitHub Action — Claude Code
  // hooks see only Claude Code tool invocations by construction.
  // Reviewer R1 BLOCKING #2 (mt#3084): value not echoed (see the smoke-check
  // override above for the rationale).
  const skipRequiredChecks = process.env[REQUIRED_CHECKS_OVERRIDE_ENV];
  if (skipRequiredChecks && /^(1|true|yes)$/i.test(skipRequiredChecks)) {
    process.stderr.write(
      `[require-review-before-merge] required-checks status check skipped via ${REQUIRED_CHECKS_OVERRIDE_ENV} set ` +
        `(PR #${pr}, HEAD ${headSha?.slice(0, 7) ?? "(unknown)"}, ${new Date().toISOString()}, value not echoed)\n`
    );
    overrideFields = {
      overrideEnvVar: REQUIRED_CHECKS_OVERRIDE_ENV,
      overrideClassification: classifyOverride(REQUIRED_CHECKS_OVERRIDE_ENV),
    };
  } else if (headSha) {
    // mt#2617 absorbed scope (mt#2653 item 5): target the PR's actual base
    // branch (resolved above) instead of a hardcoded "main".
    const protectionResp = fetchBranchProtectionRaw(repo, baseBranch, { cwd: repoDir });
    const protectionParseResult = parseBranchProtectionResponse(protectionResp);
    // Reuses the SAME per_page=100 check-runs fetch from the mt#1309
    // presence check above — see the mt#2617 comment there.
    const allRunsParseResult = parseAllCheckRunsResponse(checkRunsResp);
    const requiredResult = evaluateRequiredChecksStatus(
      protectionParseResult,
      allRunsParseResult,
      pr,
      headSha
    );
    if (requiredResult.deny && requiredResult.reason) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: requiredResult.reason,
        },
      });
      return recordAndExit("deny", overrideFields, "decided");
    }
  }
  // mt#3920 R1, found by the class-not-instance scan the reviews-fetch finding prompted —
  // the same shape, at a site the review did not name. All three CI sub-checks above are
  // `else if (headSha)`-guarded, so an empty `headSha` skips every one of them and drops
  // straight here. `resolvePrRefByBranch` returning a row without a head SHA is a degraded
  // resolve, not a clean bill of health: marking it `decided` would let a gate that
  // silently stopped checking CI report itself recovered on every merge.
  return recordAndExit("allow", overrideFields, headSha ? "decided" : "crashed");
}

if (import.meta.main) {
  await main();
}
