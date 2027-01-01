#!/usr/bin/env bun
// PreToolUse hook (mt#2874): block session_pr_merge when a PR touches
// `.minsky/rules/**` AND grows the compiled CLAUDE.md by more than a
// threshold, without a `Size-budget justification:` marker in the PR body.
//
// Both sizes are measured by compiling the rule sources of the head commit and
// of the merge-base in a temporary folder (./always-loaded-size), so the gate
// gives the same answer whether or not the generated file is committed. A
// measurement that fails refuses the merge and says why.
//
// Why: the mt#2802 aggregate size-budget check (rules compile --check) makes
// CLAUDE.md's total regrowth visible, but it puts the COST of the aggregate
// warn/fail on whichever agent happens to merge at that threshold — not on
// the author whose PR actually caused the growth. Pricing growth at the
// SOURCE (the PR that adds it) fixes the incentive mismatch: a PR that grows
// always-loaded context by more than a couple thousand bytes must justify
// why the content needs to be always-loaded, and which cheaper channels
// (path-scoped `.claude/rules`, a skill, memory, docs) were rejected first.
//
// Modeled on require-execution-evidence-before-merge.ts: reuses the shared
// PR-data fetch layer (./pr-context, mt#2617) and the mt#2648 marker-
// acceptance forms (a plain "Label:" line, or a Markdown heading of any
// level with an optional trailing colon, case-insensitive).
//
// Escape hatch: MINSKY_SKIP_SIZE_JUSTIFICATION=1 — operator override,
// audit-logged (registered in HOOK_ONLY_ENV_VARS).
//
// Unit note (R1 fix): this gate measures BYTES, not chars: the size on disk
// of the compiled file, the count `wc -c` reports. The sibling mt#2802
// size-budget module (`packages/domain/src/compile/size-budget.ts`) measures
// `content.length` (UTF-16 code units) and rightly calls it "chars". The two
// diverge for any multi-byte UTF-8 character (em dashes, arrows, checkmarks):
// each is ONE code unit but 3 BYTES. Every identifier and message below says
// "bytes" because that is what is compared; the per-rule ceiling, which the
// compiler reports, stays in chars.
//
// @see mt#2874 — this hook
// @see mt#2802 — the aggregate size-budget check this gate complements (the
//   "cost at merge time" mechanism this gate fixes the incentive for)
// @see mt#2648 — marker-acceptance forms shared with the execution-evidence
//   and deploy-verification gates
// @see mt#2617 — shared PR-data fetch layer (./pr-context)

import { readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";
import type { MergeGateFireLogContext } from "./merge-gate-fire-log";
import { resolveMergeGateTaskId, unresolvedMergeOutcome } from "./merge-gate-task-resolution";
import { classifyOverride } from "./fire-log";
import { computeFenceInternalLines } from "./markdown-sections";
import {
  PR_FILES_TIMEOUT_MS,
  deriveRepoFromGit,
  fetchPrContext,
  fetchMergeBaseSha,
  formatContextFailureWarnings,
  retryUnansweredLookup,
  retryUnreadFiles,
} from "./pr-context";
import type { ExecFn, PrFile } from "./pr-context";
import { ALWAYS_LOADED_FILE, measureGrowth } from "./always-loaded-size";
import type { GrowthMeasurement, PerRuleViolation } from "./always-loaded-size";

export type { PerRuleViolation };

// ---------------------------------------------------------------------------
// Override env var (single source of truth — also registered in HOOK_ONLY_ENV_VARS)
// ---------------------------------------------------------------------------

/** Operator override: skip the growth-justification gate. Audit-logged when set. */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_SIZE_JUSTIFICATION";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "require-growth-justification-before-merge";

/** True when the override env var is set to a truthy value (1/true/yes). */
export function isOverrideSet(): boolean {
  const v = process.env[OVERRIDE_ENV_VAR];
  return v === "1" || v === "true" || v === "yes";
}

// ---------------------------------------------------------------------------
// Trigger constants
// ---------------------------------------------------------------------------

/** Path prefix identifying a rules-directory file (the "diff touches .minsky/rules/**" trigger half). */
export const RULES_DIR_PREFIX = ".minsky/rules/";

/**
 * Growth threshold (BYTES — see the module-header unit note) above which a
 * rules-touching PR must carry a `Size-budget justification:` marker.
 * Calibrated per the mt#2874 spec's §Thresholds grounding: ~the smallest
 * deliberate rule addition observed (mt#2801 added ~3.3K; incidental
 * same-day growths ran 2.7-3K) — a one-line factual edit stays comfortably
 * under it. Reductions (delta <= 0) never trigger regardless of magnitude.
 * Exposed as a named export (not inlined) so the value is tunable from one
 * place and directly assertable in tests.
 */
export const GROWTH_THRESHOLD_BYTES = 2000;

/** The file whose growth this gate prices. */
export const TARGET_FILE = ALWAYS_LOADED_FILE;

// ---------------------------------------------------------------------------
// Per-rule ceiling, priced at the authoring PR (mt#3676)
// ---------------------------------------------------------------------------
//
// The 15K per-rule ceiling (mt#1876/mt#2874) was enforced ONLY at pre-commit,
// so a breach failed whichever agent committed next regardless of what they
// touched — three sessions paid an override in one morning for a
// `hook-observers` breach none of them authored. mt#3676 splits that in two:
// pre-commit now blocks only a commit that STAGES an offending rule, and this
// gate bills the PR that pushed the rule over.
//
// Same trigger as the aggregate check above (the PR touches `.minsky/rules/**`),
// same operator override, and the same `Size-budget justification:` marker.
// Parity is deliberate: mt#3676 moves WHERE the cost is charged, not WHAT the
// ceiling allows, and a merge gate stricter than the commit gate would be
// surprising in the other direction.

/**
 * Map `.minsky/rules/<id>.mdc` to `<id>`; null for anything else.
 *
 * The id segment is `[^/]+`, NOT `.+` (PR #2652 R1). The rules directory is
 * read by a NON-RECURSIVE `readdir` (the compiler reader `compile --check` uses:
 * `packages/domain/src/compile/rule-sources.ts`, `discoverRuleSourcesUnfiltered`), so a nested
 * `.minsky/rules/sub/foo.mdc` is never loaded as a rule and can never appear in
 * `perRuleViolations`. A greedy capture would mint an id (`sub/foo`) that
 * matches no violation, so the PR would silently escape being billed for a real
 * breach — the exact mis-attribution this gate exists to prevent, inverted.
 */
export function ruleIdFromRulesPath(filename: string): string | null {
  const m = /^\.minsky\/rules\/([^/]+)\.mdc$/.exec(filename);
  return m?.[1] ?? null;
}

/**
 * The offending rules THIS PR touched — the ones it should be billed for.
 *
 * A PR is not blocked for a rule that was already over the ceiling and which it
 * never edited; that breach belongs to whoever authored it, which is the whole
 * point of mt#3676. Intersecting rather than blocking on any violation is what
 * keeps this gate from re-creating the mispricing at merge time.
 */
export function findTouchedCeilingBreaches(
  violations: readonly PerRuleViolation[],
  prFiles: readonly PrFile[]
): PerRuleViolation[] {
  const touched = new Set(
    prFiles
      .map((f) => ruleIdFromRulesPath(f.filename ?? ""))
      .filter((id): id is string => typeof id === "string")
  );
  return violations.filter((v) => touched.has(v.id));
}

/** Deny text for a PR that pushed one or more rules past the per-rule ceiling. */
export function buildPerRuleCeilingDenyMessage(breaches: readonly PerRuleViolation[]): string {
  const list = breaches.map((b) => `  - ${b.id} (${b.size} chars)`).join("\n");
  return (
    `Merge blocked: this PR grows ${breaches.length === 1 ? "a rule" : "rules"} past the ` +
    `per-rule ceiling for always-loaded context:\n${list}\n\n` +
    `The ceiling is charged to the PR that crosses it, so it is not paid by whoever commits ` +
    `next (mt#3676). Resolve by one of:\n` +
    `  1. Trim or SPLIT the rule — the ladder's intended remedy (mt#1876/mt#2987).\n` +
    `  2. Move content down the admission ladder instead of \`alwaysApply: true\`.\n` +
    `  3. Add a \`Size-budget justification:\` section to the PR body naming why this rule must ` +
    `stay always-loaded at this size (use mcp__minsky__session_pr_edit).\n` +
    `  4. Operator override: set \`${OVERRIDE_ENV_VAR}=1\` (audit-logged).`
  );
}

// ---------------------------------------------------------------------------
// File-path matching
// ---------------------------------------------------------------------------

/** True when `filename` lives under `.minsky/rules/`. Null/undefined-safe. */
export function isRulesDirFile(filename: string | null | undefined): boolean {
  if (typeof filename !== "string") return false;
  return filename.startsWith(RULES_DIR_PREFIX);
}

/**
 * Filter a PR's changed files to those touching `.minsky/rules/**`. Mirrors
 * `findDeploySurfaceFiles`'s two-check shape (deploy-surface-detector.ts):
 * checks BOTH `filename` (covers added/modified/removed) and
 * `previous_filename` (covers a rename INTO or OUT OF the rules dir) so a
 * rename away from `.minsky/rules/` still counts as a rules-dir change.
 */
export function findRulesDirFiles(files: PrFile[]): string[] {
  return files
    .filter((f) => isRulesDirFile(f.filename) || isRulesDirFile(f.previous_filename))
    .map((f) => f.filename);
}

// ---------------------------------------------------------------------------
// PR body marker parsing (mt#2648 accepted forms)
// ---------------------------------------------------------------------------

/**
 * Marker for the size-budget justification (mt#2648 — same accepted-forms
 * class as `hasExecutionEvidence` / `hasDeployVerification`). Accepts,
 * case-insensitive:
 *   A. A Markdown heading (any level 1-6) + "size-budget justification"
 *      with an OPTIONAL trailing colon.
 *   B. A plain label line — "size-budget justification:" with a REQUIRED
 *      colon (no heading marker) — keeps the colon required here so bare
 *      prose mentions don't false-positive.
 * Up to 3 leading spaces before a heading marker, per CommonMark.
 */
const SIZE_BUDGET_JUSTIFICATION_MARKER =
  /^(?: {0,3}(#{1,6})\s+size-budget justification\s*:?|size-budget justification\s*:)\s*(.*)$/im;

/**
 * True when the PR body contains a `Size-budget justification:` block with
 * non-empty content following the marker. Mirrors `hasExecutionEvidence`'s
 * discipline: HTML comments stripped first; a "No Size-budget
 * justification:" negation does NOT qualify; content must follow the
 * marker (inline or on subsequent lines before the next heading).
 */
export function hasSizeBudgetJustification(prBody: string): boolean {
  const stripped = prBody.replace(/<!--[\s\S]*?-->/g, "");
  const lines = stripped.split("\n");
  const fenceInternal = computeFenceInternalLines(lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const match = line.match(SIZE_BUDGET_JUSTIFICATION_MARKER);
    if (!match) continue;

    // Negation guard: "No Size-budget justification:" / "## No Size-budget justification:".
    const beforeMarker = line.slice(0, line.toLowerCase().indexOf("size-budget")).toLowerCase();
    if (/\bno\b/.test(beforeMarker)) continue;

    const parts: string[] = [];
    const inlineContent = (match[2] ?? "").trim();
    if (inlineContent.length > 0) parts.push(inlineContent);
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (nextLine === undefined) break;
      // Only a REAL heading ends the section (PR #2533 R1). Third instance of the
      // same class: this gate's MARKER scan already rejects a fence-quoted marker
      // (verified — `hasSizeBudgetJustification(fence-quoted only) -> false`), so
      // mt#3530's spec scoped it out on that question; the CONTENT scan is a
      // separate sub-issue the R1 review surfaced, and it is present here too.
      if (!fenceInternal[j] && /^ {0,3}#{1,6}\s/.test(nextLine)) break;
      if (nextLine.trim().length > 0) parts.push(nextLine.trim());
    }
    if (parts.join(" ").trim().length === 0) continue; // empty section — keep looking

    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Core check logic (pure / injectable)
// ---------------------------------------------------------------------------

export interface GrowthJustificationCheckResult {
  /** Whether merge should be blocked. */
  blocked: boolean;
  /** Human-readable reason if blocked; undefined if allowed. */
  reason?: string;
  /** Rules-directory files found in the PR diff (empty when the gate is silent). */
  rulesFiles: string[];
  /**
   * `headSizeBytes - baseSizeBytes` for the target file. `null` only when
   * the gate never reached the size comparison (no rules files touched).
   */
  deltaBytes: number | null;
  /** Whether the justification marker was found (only meaningful when growth exceeded the threshold). */
  justificationFound: boolean;
  /** Any non-fatal warnings to surface. */
  warnings: string[];
}

/**
 * Evaluate the growth-justification check given the PR's changed files, its
 * body, and the target file's measured size (BYTES — see module-header unit
 * note) at head and at the PR's merge-base. Pure core of the hook —
 * injectable for unit tests (no `gh` calls happen in here; the top-level
 * entrypoint below resolves the two sizes and passes them in).
 *
 * `thresholdBytes` defaults to {@link GROWTH_THRESHOLD_BYTES} (the production
 * value) but is overridable — this is the seam live-verification uses to
 * exercise the deny path against a REAL PR's real (but sub-2000) growth with
 * a deliberately lowered test threshold, per §7a's "low test threshold via
 * fixture/env" dual-mode discipline (mt#2874 PR body has the worked example).
 */
export function checkGrowthJustification(
  files: PrFile[],
  prBody: string,
  headSizeBytes: number,
  baseSizeBytes: number,
  thresholdBytes: number = GROWTH_THRESHOLD_BYTES
): GrowthJustificationCheckResult {
  const warnings: string[] = [];
  const rulesFiles = findRulesDirFiles(files);

  // Diff doesn't touch .minsky/rules/** → hook is silent, regardless of size delta.
  if (rulesFiles.length === 0) {
    return {
      blocked: false,
      rulesFiles: [],
      deltaBytes: null,
      justificationFound: false,
      warnings,
    };
  }

  const deltaBytes = headSizeBytes - baseSizeBytes;

  // Reductions (delta <= 0) and sub-threshold growth never trigger — a plain
  // "<=" comparison, not "<", so a delta exactly AT the threshold does not
  // yet trigger (parity with the acceptance test's "growth 1.5K -> allowed"
  // case and the general "exceeds" framing in the spec: the gate fires once
  // growth is STRICTLY greater than the threshold).
  if (deltaBytes <= thresholdBytes) {
    return {
      blocked: false,
      rulesFiles,
      deltaBytes,
      justificationFound: false,
      warnings,
    };
  }

  if (hasSizeBudgetJustification(prBody)) {
    return {
      blocked: false,
      rulesFiles,
      deltaBytes,
      justificationFound: true,
      warnings,
    };
  }

  const reason = buildDenyMessage(deltaBytes, rulesFiles, thresholdBytes);
  return {
    blocked: true,
    reason,
    rulesFiles,
    deltaBytes,
    justificationFound: false,
    warnings,
  };
}

/**
 * Build the deny message. Per the mt#2874 spec: states the measured delta,
 * reproduces the rule-admission ladder (kept byte-consistent with the
 * key-architecture.mdc bullet and the create-rule skill — see mt#2874 PR
 * body for the cross-check), and names the marker form.
 */
function buildDenyMessage(
  deltaBytes: number,
  rulesFiles: string[],
  thresholdBytes: number = GROWTH_THRESHOLD_BYTES
): string {
  const fileList = rulesFiles.map((f) => `  - ${f}`).join("\n");
  return (
    `Merge blocked: this PR touches .minsky/rules/** and grows ${TARGET_FILE} by ` +
    `${deltaBytes} bytes (threshold: ${thresholdBytes} bytes) with no ` +
    `\`Size-budget justification:\` marker in the PR body.\n\n` +
    `With \`compile.shortText: true\`, ${TARGET_FILE} is built from ` +
    `.minsky/rules/always-loaded/short.md: only growth of that file is measured here, ` +
    `and growth of the other rules is not.\n\n` +
    `Rule-admission ladder — new guidance content defaults DOWN:\n` +
    `  1. path-scoped \`.claude/rules\` — file-shaped guidance\n` +
    `  2. skill — task-shaped guidance\n` +
    `  3. memory — incident-shaped guidance\n` +
    `  4. docs — reference-shaped guidance\n` +
    `  5. \`alwaysApply: true\` — LAST, reserved for genuinely per-turn discipline ` +
    `(mt#1876 criterion: "would removal cause an agent to skip a check it runs every turn?")\n\n` +
    `Rules files touched:\n${fileList}\n\n` +
    `To unblock, choose one of:\n` +
    `  1. Add a \`Size-budget justification:\` section (plain label with colon, or a Markdown ` +
    `heading of any level with an optional trailing colon) to the PR body naming why this ` +
    `content must be always-loaded and which cheaper channels above were rejected ` +
    `(use mcp__minsky__session_pr_edit to update the body).\n` +
    `  2. Move the content down the ladder instead of \`alwaysApply: true\`.\n` +
    `  3. Operator override: set \`${OVERRIDE_ENV_VAR}=1\` (audit-logged).`
  );
}

/** Deny text for a pull request whose sizes could not be measured. */
export function buildCouldNotMeasureDenyMessage(reason: string, rulesFiles: string[]): string {
  const fileList = rulesFiles.map((f) => `  - ${f}`).join("\n");
  return (
    `Merge blocked: the growth gate could not measure this pull request, so it does not know ` +
    `whether ${TARGET_FILE} grows past ${GROWTH_THRESHOLD_BYTES} bytes or a rule passes the ` +
    `per-rule ceiling.\n\n` +
    `Reason: ${reason}\n\n` +
    `The gate compiles the rule sources of the head commit and of the merge-base in a ` +
    `temporary folder and compares the two files.\n\n` +
    `Rules files touched:\n${fileList}\n\n` +
    `To unblock, choose one of:\n` +
    `  1. Repair the cause named above, then merge again.\n` +
    `  2. Add a \`Size-budget justification:\` section to the PR body (use ` +
    `mcp__minsky__session_pr_edit). With one the gate does not measure.\n` +
    `  3. Operator override: set \`${OVERRIDE_ENV_VAR}=1\` (audit-logged).`
  );
}

export interface MeasuredGrowthVerdict {
  blocked: boolean;
  reason?: string;
  /** `null` when there was no measurement to take it from. */
  deltaBytes: number | null;
}

/**
 * The gate's answer for a pull request that touches rule sources, from the measurement of its
 * two commits. A failed measurement refuses the merge unless the body carries the
 * justification, which covers both size checks.
 */
export function judgeMeasuredGrowth(
  files: PrFile[],
  prBody: string,
  measurement: GrowthMeasurement,
  thresholdBytes: number = GROWTH_THRESHOLD_BYTES
): MeasuredGrowthVerdict {
  if (hasSizeBudgetJustification(prBody)) {
    const deltaBytes = measurement.ok ? measurement.head.bytes - measurement.base.bytes : null;
    return { blocked: false, deltaBytes };
  }
  if (!measurement.ok) {
    return {
      blocked: true,
      reason: buildCouldNotMeasureDenyMessage(measurement.reason, findRulesDirFiles(files)),
      deltaBytes: null,
    };
  }
  const { head, base } = measurement;
  const deltaBytes = head.bytes - base.bytes;
  // The per-rule ceiling first: a pull request that crossed it is told about the rule.
  const breaches = findTouchedCeilingBreaches(head.perRuleViolations, files);
  if (breaches.length > 0) {
    return { blocked: true, reason: buildPerRuleCeilingDenyMessage(breaches), deltaBytes };
  }
  const result = checkGrowthJustification(files, prBody, head.bytes, base.bytes, thresholdBytes);
  return { blocked: result.blocked, reason: result.reason, deltaBytes };
}

// ---------------------------------------------------------------------------
// From the pull request to the gate's answer
// ---------------------------------------------------------------------------

const MERGE_BASE_AFTER_SECOND_ASK_MS = 5000;
/** After a second ask for the pull request, the second ask for the list gets this much. */
const LIST_AFTER_SECOND_LOOKUP_MS = 10_000;

/** Deny text for a pull request the gate could not look up. */
function buildCouldNotLookUpDenyMessage(task: string, reason: string): string {
  return (
    `Merge blocked: the growth gate could not look up the pull request of ${task}, so it does ` +
    `not know whether the PR touches .minsky/rules/**.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `Merge again once GitHub answers (\`gh auth status\` shows whether gh can ask). Operator ` +
    `override: set \`${OVERRIDE_ENV_VAR}=1\` in the environment the chat is started from ` +
    `(audit-logged).`
  );
}

/** Deny text for a pull request whose file list the gate could not read. */
export function buildCouldNotLookDenyMessage(prNumber: number, reason: string): string {
  return (
    `Merge blocked: the growth gate could not look at which files PR #${prNumber} changes, so it ` +
    `does not know whether the PR touches .minsky/rules/**.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `Merge again once GitHub answers. Operator override: set \`${OVERRIDE_ENV_VAR}=1\` ` +
    `(audit-logged).`
  );
}

export interface GrowthGateTarget {
  repo: string;
  task: string;
  headBranch?: string;
  repoDir: string;
}

export interface GrowthGateDeps {
  /** Runs `gh`. */
  exec?: ExecFn;
  measure?: typeof measureGrowth;
}

export interface GrowthGateAnswer {
  decision: "allow" | "warn" | "deny";
  /** `decided` only when the answer rests on what the gate read. */
  outcome: "decided" | "crashed";
  output?: Parameters<typeof writeOutput>[0];
}

/** Allow, with a warning when there is one to show. */
function passing(warnings: string[], outcome: "decided" | "crashed"): GrowthGateAnswer {
  if (warnings.length === 0) return { decision: "allow", outcome };
  return {
    decision: "warn",
    outcome,
    output: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: warnings.map((w) => `⚠️ ${w}`).join("\n"),
      },
    },
  };
}

function refusing(reason: string, outcome: "decided" | "crashed"): GrowthGateAnswer {
  return {
    decision: "deny",
    outcome,
    output: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    },
  };
}

export function evaluateGrowthGate(
  target: GrowthGateTarget,
  deps: GrowthGateDeps = {}
): GrowthGateAnswer {
  const { repo, task, headBranch, repoDir } = target;
  const { exec, measure = measureGrowth } = deps;

  const options = { task, headBranch, cwd: repoDir, exec, include: { files: true } };
  const first = fetchPrContext(repo, options);
  const context = retryUnansweredLookup(repo, options, first);
  const lookupAskedTwice = context !== first;

  if (!context.ok) {
    // No answer is not "no pull request": the gate has seen neither its body nor its files.
    if (context.lookupFailure !== undefined) {
      return refusing(buildCouldNotLookUpDenyMessage(task, context.lookupFailure), "crashed");
    }
    // mt#3920: `crashed` — there was no pull request to check. GitHub said so, and the review
    // gate on the same call refuses that merge.
    return passing(formatContextFailureWarnings(context), "crashed");
  }

  const { headSha, baseBranch, body: prBody } = context;

  // An unread list holds no rule file either, so it is settled before the list is searched.
  const askedTwice = context.filesFailure !== undefined;
  const listed = retryUnreadFiles(repo, context, {
    cwd: repoDir,
    exec,
    timeout: lookupAskedTwice ? LIST_AFTER_SECOND_LOOKUP_MS : PR_FILES_TIMEOUT_MS,
  });
  const { files: prFiles, warnings } = listed;
  if (listed.filesFailure) {
    // A justification covers both size checks, so no file list could refuse this merge.
    if (hasSizeBudgetJustification(prBody)) {
      const unread =
        `[growth-justification] Could not list the files of PR #${context.prNumber} ` +
        `(${listed.filesFailure}). Allowed: the body carries a Size-budget justification.`;
      return passing([unread], "crashed");
    }
    return refusing(buildCouldNotLookDenyMessage(context.prNumber, listed.filesFailure), "crashed");
  }

  // Cheap short-circuit BEFORE the size-comparison `gh` calls: a PR that
  // doesn't touch .minsky/rules/** never needs the merge-base/head size
  // fetch — saves 2 `gh` round-trips on the common case (most PRs don't
  // touch rules at all).
  if (findRulesDirFiles(prFiles).length === 0) {
    // mt#3920: `decided` — the file list was fetched and scanned; a PR that touches no
    // rules is a verdict on real data, not a short-circuit taken before the check.
    return passing(warnings, "decided");
  }

  // A justification covers both size checks, so no measurement could refuse this merge:
  // the two compiles are skipped.
  if (hasSizeBudgetJustification(prBody)) return passing(warnings, "decided");

  // Both sizes come from compiling the rule sources of the two commits in a temporary
  // folder (./always-loaded-size), with the compiler of the checkout this gate judges. `repoDir`
  // may be a subfolder of it: the measurement looks up the top-level folder.
  // Anything that keeps the gate from a number is a refusal that says so.
  // A second ask took time out of the hook's limit; this lookup gives some of it back.
  const mergeBaseSha = fetchMergeBaseSha(repo, baseBranch, headSha, {
    cwd: repoDir,
    exec,
    timeout: askedTwice || lookupAskedTwice ? MERGE_BASE_AFTER_SECOND_ASK_MS : undefined,
  });
  const measurement: GrowthMeasurement = mergeBaseSha
    ? measure({ repoDir, headSha, baseSha: mergeBaseSha })
    : {
        ok: false,
        reason: `GitHub did not give the merge-base of ${baseBranch} and ${headSha}`,
        elapsedMs: 0,
      };

  const verdict = judgeMeasuredGrowth(prFiles, prBody, measurement);
  if (verdict.blocked) {
    const warningContext =
      warnings.length > 0 ? `${warnings.map((w) => `⚠️ ${w}`).join("\n")}\n\n` : "";
    // `crashed` when there was no number to judge: the refusal is not a verdict on the sizes.
    return refusing(`${warningContext}${verdict.reason}`, measurement.ok ? "decided" : "crashed");
  }
  return passing(warnings, "decided");
}

// ---------------------------------------------------------------------------
// Top-level hook entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const startMs = Date.now();
  const input = await readInput<ToolHookInput>();
  // mt#3084 (evaluation-loop Phase 3): fire-log every evaluation, exactly
  // once per invocation regardless of which exit fires below.
  const fireLogContext: MergeGateFireLogContext = {};
  const recordAndExit: RecordAndExit = makeRecordAndExit(
    GUARD_NAME,
    startMs,
    input,
    undefined,
    fireLogContext
  );

  // Operator override: skip with an audit line on stdout. It is alone there: the gate exits
  // right after, so no answer can follow it. Where one could, stdout must hold only that
  // JSON object (mt#3625, mt#6007). The line does not echo the env value.
  if (isOverrideSet()) {
    process.stdout.write(
      `[growth-justification] override active: ${OVERRIDE_ENV_VAR} set at ` +
        `${new Date().toISOString()} — growth-justification gate skipped (value not echoed)\n`
    );
    recordAndExit("allow", {
      overrideEnvVar: OVERRIDE_ENV_VAR,
      overrideClassification: classifyOverride(OVERRIDE_ENV_VAR),
    });
  }

  // mt#3355: `session_pr_merge` takes EITHER `task` or `sessionId`, both optional. Reading
  // `tool_input.task` alone and exiting `allow` when empty meant a `sessionId`-invoked
  // merge silently skipped this gate entirely. Resolve through the shared resolver, record
  // which source produced the id, and WARN rather than allow when neither does.
  const resolution = resolveMergeGateTaskId(input);
  fireLogContext.taskResolutionSource = resolution.source;
  if (resolution.taskId === null) {
    const { decision, output } = unresolvedMergeOutcome(GUARD_NAME, resolution);
    writeOutput(output);
    // mt#3920: UNSET, deliberately — no pull request resolved, so the gate never ran its
    // check. Neither a clean decision nor a crash: nothing broke, there was simply
    // nothing to check against.
    recordAndExit(decision);
  }
  const { taskId: task, headBranch, repoDir } = resolution;

  const repo = deriveRepoFromGit(repoDir);
  if (!repo) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext:
          "⚠️ [growth-justification] Could not derive owner/repo from git remote — check skipped.",
      },
    });
    // mt#3920: `crashed` — repo derivation failed, so the gate could not run. The warn is
    // a fail-open on a broken probe, not a verdict (same call as the sibling gates).
    recordAndExit("warn", undefined, "crashed");
  }

  const answer = evaluateGrowthGate({ repo, task, headBranch, repoDir });
  if (answer.output) writeOutput(answer.output);
  recordAndExit(answer.decision, undefined, answer.outcome);
}
