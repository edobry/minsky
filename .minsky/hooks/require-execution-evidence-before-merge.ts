#!/usr/bin/env bun
// PreToolUse hook: block session_pr_merge if a PR adds new test files but the PR body
// lacks an "Execution evidence:" block.
//
// Rationale: Memory-tier enforcement (`feedback_behavior_detecting_artifacts_need_execution_evidence`)
// failed 4-for-4 at the mt#1205 workstream. The first live run found 3 real bugs in 326ms,
// including a production bug that had silently no-op'd `withPgPoolRetry` for ~3 days.
//
// This hook makes the discipline structural: at the exact tool call boundary where the
// failure mode occurs (merging a PR that adds tests that have never been run).
//
// Two escape hatches:
//   1. PR title starts with `[unverified-tests]` — allows merge with a warning.
//      Use when tests cannot be run yet (e.g. infrastructure not deployed) and a
//      follow-up verification task is filed.
//   2. PR body contains `Execution evidence:` — evidence paste from actual test run.
//
// @see mt#1459 — this hook implementation
// @see mt#1460 — sibling /prepare-pr skill step (PR-creation-time guard)
// @see feedback_behavior_detecting_artifacts_need_execution_evidence — four-incident history
//
// mt#3033: ADDITIVE acceptance-test cross-reference check. Independent of the
// file-pattern (test-file / operational-script) triggers above, which remain the
// deterministic BLOCKING floor and are UNCHANGED by this addition. The AT-cross-
// reference path resolves the bound task's `## Acceptance Tests`, classifies each
// as executable-vs-findings-shaped (conservative heuristic), and checks whether the
// PR body's `Execution evidence:` block addresses each executable AT (by number/
// keyword reference, or an explicit `[atN-deferred: mt#NNNN]` marker). This is
// CALIBRATION-FIRST (mt#2263 ladder): it only WARNs (additionalContext + a
// calibration JSONL line) and NEVER emits `permissionDecision: "deny"` — graduating
// to a blocking decision is a follow-up once false-positive rate is measured against
// real merges. Override: `MINSKY_SKIP_AT_COVERAGE=1` skips the check entirely.
// Graduation (flip WARN -> deny once the calibration FP rate is measured) is tracked
// as mt#3339 (mt#3059 fixed FP-1/FP-2; mt#3316 fixed FP-3 and discovered FP-4, still
// open) — this task ships Phase 1 (log-only) only.
// @see mt#3033 — this addition; mt#2542 (root incident); mt#2263 (calibration ladder)
// @see mt#3059 / mt#3316 / mt#3339 — graduation lineage (WARN -> deny)

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { execWithPath, findRepoRoot, readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";
import type { MergeGateFireLogContext } from "./merge-gate-fire-log";
import { resolveMergeGateTaskId, unresolvedMergeOutcome } from "./merge-gate-task-resolution";
import { computeFenceInternalLines, collectHeadingSections } from "./markdown-sections";
import { elideQuotedContexts } from "./elision";
import { logCalibrationRecord } from "./dispatcher";
import { runScCoverageCalibration, SC_COVERAGE_STREAM } from "./success-criteria-coverage";
import { runTestFirstCalibration, TEST_FIRST_STREAM } from "./test-first-evidence";
import { runRenderPathCalibration, RENDER_PATH_STREAM } from "./render-path-evidence";
import {
  runConsumerAccountCalibration,
  hasInScopeFiles,
  CONSUMER_ACCOUNT_STREAM,
} from "./consumer-account-evidence";
import { isTestFile } from "./pr-file-predicates";
import {
  captureArtifact,
  CAPTURE_SCHEMA_FIELD,
  CAPTURE_SCHEMA_VERSION,
} from "./judged-input-capture";
import { classifyOverride } from "./fire-log";
import {
  deriveRepoFromGit as deriveRepoFromGitImpl,
  parseGitHubRemoteUrl as parseGitHubRemoteUrlImpl,
  makeProdPrDeps as makeProdPrDepsImpl,
  fetchPrContext,
  fetchPrFilePatches,
  formatContextFailureWarnings,
  retryUnansweredLookup,
  retryUnreadFiles,
  secondAskLimitMs,
} from "./pr-context";
import type {
  PrFile as PrFileImpl,
  ExecFn as ExecFnImpl,
  PrDeps as PrDepsImpl,
  FetchPrFilesResult as FetchPrFilesResultImpl,
} from "./pr-context";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "require-execution-evidence-before-merge";

// ---------------------------------------------------------------------------
// mt#2617: PR-data fetch (repo derivation, PR-number resolution, files/meta
// fetch) moved to the shared ./pr-context module — consumed by all four
// session_pr_merge merge gates. Re-exported here VERBATIM so every existing
// consumer (deploy-surface-detector.ts, deploy-verification-after-merge.ts,
// require-deploy-verification-before-merge.ts, and this file's own test
// suite) keeps importing from "./require-execution-evidence-before-merge"
// unchanged.
// ---------------------------------------------------------------------------

export const deriveRepoFromGit = deriveRepoFromGitImpl;
export const parseGitHubRemoteUrl = parseGitHubRemoteUrlImpl;
export const makeProdPrDeps = makeProdPrDepsImpl;
export type PrFile = PrFileImpl;
export type ExecFn = ExecFnImpl;
export type PrDeps = PrDepsImpl;
export type FetchPrFilesResult = FetchPrFilesResultImpl;

/** Result of the execution-evidence check */
export interface ExecutionEvidenceCheckResult {
  /** Whether merge should be blocked */
  blocked: boolean;
  /** Human-readable reason if blocked; undefined if allowed */
  reason?: string;
  /** Any new test files found in the PR diff */
  newTestFiles: string[];
  /** Any newly-added operational scripts found in the PR diff (mt#2776) */
  newScripts: string[];
  /** Whether the bypass prefix was detected */
  bypassDetected: boolean;
  /** Any non-fatal warnings to surface */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Test file detection
// ---------------------------------------------------------------------------

// `isTestFile` moved to the dependency-free `./pr-file-predicates` (mt#3244, PR #2462 R1)
// so `test-first-evidence.ts` can consume it without importing this module — this file
// imports THAT one to run its calibration, so the reverse import would be a cycle.
// Re-exported here so existing callers and tests are unaffected by the move. Imported
// AND re-exported (not a bare `export ... from`) because this file calls it internally —
// a re-export alone creates no local binding.
export { isTestFile };

/**
 * Pattern for operational scripts (mt#2776). A newly-added `scripts/*.ts` is a
 * behavior-EFFECTING artifact (backfill / migration / sweep / probe) per the
 * execution-evidence family (memory `69db6fdc` / `7c83fed0`), so it needs
 * execution evidence just like a test does — but it is NOT a test file, so the
 * mt#1459 test-file gate never demanded it (originating incident: mt#2760 /
 * mt#2774, `scripts/backfill-close-stale-asks.ts` shipped with a broken
 * `--execute` branch its dry-run never exercised).
 */
const OPERATIONAL_SCRIPT_PATTERN = /^scripts\/.*\.ts$/;

/**
 * Returns true when a filename is an operational script under `scripts/` at ANY
 * depth (e.g. `scripts/foo.ts`, `scripts/migrations/backfill.ts`) that is not
 * itself a test file.
 */
export function isOperationalScript(filename: string): boolean {
  return OPERATIONAL_SCRIPT_PATTERN.test(filename) && !isTestFile(filename);
}

/**
 * Filters a list of PrFile objects to only those that are newly introduced test files.
 *
 * "Newly introduced" means:
 *   - status === "added": file is brand new.
 *   - status === "renamed" or "copied": the new filename matches a test pattern AND
 *     the previous filename did NOT match a test pattern (i.e. this is a conversion
 *     into a test file, not merely a rename of an existing test file).
 */
export function findNewTestFiles(
  files: PrFile[],
  /**
   * The test-file predicate, injectable (mt#3868).
   *
   * Defaults to the shared {@link isTestFile}, so every production caller is
   * unchanged. The seam exists so a measurement can REPLAY this exact function
   * under a different predicate instead of re-implementing its status logic —
   * the renamed/copied/`previous_filename` handling below is subtle enough that
   * a copy would drift from it, and a measurement that drifts from the gate is
   * not a measurement of the gate. Used by
   * `scripts/measure-tsx-test-gate-impact.ts`.
   */
  isTest: (filename: string) => boolean = isTestFile
): string[] {
  return files
    .filter((f) => {
      if (!isTest(f.filename)) return false;
      if (f.status === "added") return true;
      if (f.status === "renamed" || f.status === "copied") {
        // Only count if the source was NOT already a test file (new-test-file
        // conversion). mt#2809: check `!= null` (covers both `undefined` AND
        // a literal `null` — the PrFile.previous_filename doc comment in
        // ./pr-context explains why `!== undefined` alone is unsafe), not
        // just `!== undefined`.
        if (f.previous_filename != null) {
          return !isTest(f.previous_filename);
        }
        // No previous_filename info available — conservatively include it
        return true;
      }
      return false;
    })
    .map((f) => f.filename);
}

/**
 * Filters a list of PrFile objects to only newly-introduced operational scripts.
 * mt#2776. Mirrors `findNewTestFiles`' status logic for parity:
 *   - status === "added": brand-new script.
 *   - status === "renamed" | "copied": the new name is an operational script AND
 *     the previous name was NOT (a promotion into `scripts/`, e.g.
 *     `tools/foo.ts` -> `scripts/foo.ts`), so it is a newly-introduced artifact.
 */
export function findNewOperationalScripts(files: PrFile[]): string[] {
  return files
    .filter((f) => {
      if (!isOperationalScript(f.filename)) return false;
      if (f.status === "added") return true;
      if (f.status === "renamed" || f.status === "copied") {
        // mt#2809: `!= null`, not `!== undefined` alone — see the
        // PrFile.previous_filename doc comment in ./pr-context.
        if (f.previous_filename != null) {
          return !isOperationalScript(f.previous_filename);
        }
        // No previous_filename info available — conservatively include it.
        return true;
      }
      return false;
    })
    .map((f) => f.filename);
}

// ---------------------------------------------------------------------------
// PR body parsing
// ---------------------------------------------------------------------------

/**
 * Returns true when the PR body contains an "Execution evidence" block with
 * non-empty content following the marker.
 *
 * Accepted marker forms (case-insensitive; mt#2648, widened mt#3968):
 *   - A Markdown heading, any level 1-6, with an OPTIONAL trailing colon
 *     (e.g. `## Execution evidence`, `### Execution evidence:`).
 *   - A standalone label line WITH a colon (`Execution evidence: <content>`) —
 *     the colon is REQUIRED for the non-heading form so bare prose containing
 *     the phrase doesn't false-positive.
 *   - The label form may be wrapped in `**bold**` / `__bold__` — either around
 *     the whole `Execution evidence:` including the colon, or around just the
 *     phrase with the colon outside (`**Execution evidence**:`) — and may be
 *     preceded by a leading `-`/`*`/`+` bullet marker. This mirrors the
 *     negative-control matcher's documented allowance (mt#3778) on the sibling
 *     hook, which already accepted this exact shape while this one did not.
 *     The colon is still REQUIRED either way — only the decoration around the
 *     label widened, not the delimiter that keeps bare prose out.
 *   - Negation phrases like "No Execution evidence:" do NOT qualify.
 *   - The marker must be followed by non-whitespace content (inline or on a
 *     subsequent line before the next heading).
 *
 * Detection strategy:
 *   1. Find a line that matches one of the accepted marker forms above.
 *   2. Verify the heading line itself does NOT start with "No " (negation guard).
 *   3. Require that there is at least one non-empty line of content after the
 *      heading and before the next Markdown heading or end-of-string.
 */
export function hasExecutionEvidence(prBody: string): boolean {
  return extractExecutionEvidenceRecords(prBody).length > 0;
}

/**
 * One `Execution evidence:` record: the marker line, plus the text belonging to it.
 *
 * The BODY is what a per-CLAIM provenance check needs (mt#4236). `Execution
 * evidence:` names a BLOCK, not a claim — one block routinely asserts a test run,
 * a typecheck, a lint pass and a format check at once — so a boolean cannot say
 * WHICH check a reader is being asked to believe, and the join that consumed the
 * boolean discharged all four of them on any test run in the session.
 *
 * {@link hasExecutionEvidence} is now a wrapper over this, so the two cannot
 * drift: the accepted forms, the fence rule, the negation guard and the
 * content requirement are stated ONCE. Same move mt#4044 made on the
 * negative-control matcher, for the same reason — a second matcher is how a
 * widening on one surface silently fails to reach the other, which is the
 * mt#4070 hazard by name.
 */
export interface ExecutionEvidenceRecord {
  /** The marker line, verbatim, as the matcher saw it. */
  label: string;
  /** Inline content on the marker line plus the lines beneath, up to the next real heading. */
  body: string;
}

/**
 * Every execution-evidence record in `prBody`, in document order.
 *
 * Carries the behavior {@link hasExecutionEvidence} used to implement inline;
 * that function's docblock above remains the statement of the accepted forms.
 */
export function extractExecutionEvidenceRecords(prBody: string): ExecutionEvidenceRecord[] {
  // Strip HTML comments before scanning. A marker inside <!-- ... --> is invisible
  // in rendered Markdown and must not count as evidence.
  const strippedBody = prBody.replace(/<!--[\s\S]*?-->/g, "");

  // Matches lines in one of two forms (mt#2648, widened mt#3968):
  //   A. Markdown heading (any level 1-6) + "execution evidence" with an
  //      OPTIONAL trailing colon — e.g. "## Execution evidence",
  //      "### Execution evidence:".
  //   B. Plain label line — "execution evidence:" with a REQUIRED colon (no
  //      heading marker). Keeping the colon required here preserves the
  //      original true-negative behavior for bare prose mentions. The label
  //      may carry an optional leading `-`/`*`/`+` bullet and optional
  //      `**`/`__` emphasis wrapping either the whole "phrase:" span (mt#3968
  //      AT1: `**Execution evidence:**`) or just the phrase with the colon
  //      outside (mt#3968 AT2 shape: `**Execution evidence**:`).
  // Anchored at start-of-line via the `m` flag — the bullet/emphasis
  // decoration is adjacency-anchored immediately before "execution evidence",
  // so a negation like "**No execution evidence:**" still cannot match: "No "
  // sits where the pattern requires the literal phrase, same as the plain
  // "No execution evidence:" case already did. Group 1 (heading hashes, form
  // A only) is unused downstream; the final group captures trailing inline
  // content. Up to 3 leading spaces before a heading marker, per CommonMark
  // (spaces only — not \s, which would let the match skip across blank lines).
  const BULLET_PREFIX = "(?: {0,3}[-*+]\\s+)?";
  const EMPHASIS = "(?:\\*\\*|__)?";
  const headingPattern = new RegExp(
    `^(?: {0,3}(#{1,6})\\s+execution evidence\\s*:?|${BULLET_PREFIX}${EMPHASIS}execution evidence${EMPHASIS}\\s*:${EMPHASIS})\\s*(.*)$`,
    "im"
  );

  const lines = strippedBody.split("\n");
  // Fence-aware (mt#3530). A marker whose only occurrence is inside a code fence is
  // QUOTED TEXT — a PR showing reviewers the expected shape — not a record. Before
  // this, such a body SATISFIED this blocking gate: `hasExecutionEvidence` imported
  // `computeFenceInternalLines` for its heading-collection helper below but never
  // applied it here, so a quoted example counted as real evidence.
  //
  // This aligns the gate with the two scanners that already do it
  // (`test-first-evidence.ts`, `success-criteria-coverage.ts`) and with the accepted-
  // forms class its siblings' doc comments claim to mirror.
  //
  // Blast radius measured before flipping, per the mt#3530 spec: replayed over the 100
  // most recently merged PRs — 0 verdict changes. The fenced CONTENT beneath a real
  // marker still counts, so the normal shape (label outside, output fenced under it) is
  // unaffected; only a marker with NO unfenced occurrence changes verdict.
  const fenceInternal = computeFenceInternalLines(lines);
  const records: ExecutionEvidenceRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || fenceInternal[i]) continue;
    const match = line.match(headingPattern);
    if (!match) continue;

    // Negation guard: skip lines like "No Execution evidence:" or
    // "## No Execution evidence:" where the word before the marker is "No".
    // We check the full line up to "execution" for "no ".
    const beforeMarker = line.slice(0, line.toLowerCase().indexOf("execution")).toLowerCase();
    if (/\bno\b/.test(beforeMarker)) continue;

    // Also reject template placeholders where the heading line itself contains
    // the full text on the same line — allow only if there's content on the same
    // line OR content follows on subsequent lines.
    const inlineContent = (match[2] ?? "").trim();

    // The lines belonging to this marker: everything up to the next REAL heading.
    //
    // Only a REAL heading ends the section (PR #2533 R1). An evidence block IS a
    // pasted shell transcript, so a `# revert the fix first` comment inside the
    // fence looks like a heading and would truncate the scan — a false NEGATIVE,
    // and one that contradicts this function's own claim that fenced content
    // beneath a real marker still counts. Matches `collectHeadingSections` below
    // and `test-first-evidence.ts`, which both already gate on the fence.
    const following: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (nextLine === undefined) break;
      if (!fenceInternal[j] && /^ {0,3}#{1,6}\s/.test(nextLine)) break;
      following.push(nextLine);
    }

    // Inline content on the marker line counts as evidence on its own; otherwise
    // the section must carry at least one non-empty line. A marker with neither
    // yields NO record — keep looking, in case there is another block further
    // down. (This is the pre-mt#4236 `return true` / `keep looking` split,
    // restated as a push.)
    if (inlineContent.length > 0 || following.some((l) => l.trim().length > 0)) {
      records.push({
        label: line,
        body: [inlineContent, ...following].filter((l) => l !== "").join("\n"),
      });
    }
  }

  return records;
}

/**
 * Returns true when the PR title contains the bypass marker `[unverified-tests]`
 * anywhere in the title (case-insensitive).
 *
 * The marker is bracket-delimited, so it must appear as `[unverified-tests]` and
 * not merely as a substring embedded inside another word. Bracket delimiters provide
 * natural word-boundary semantics without requiring regex word boundaries (which do
 * not apply to `[`/`]` characters).
 *
 * Rationale: the sibling skill mt#1460 tells agents to put `[unverified-tests]` at
 * the start of their *input* title, but the `prepare-pr` tool then composes the
 * visible PR title as `feat(mt#X): <input title>`, placing the marker in the middle
 * (e.g. `feat(mt#1459): [unverified-tests] real title`). A startsWith check would
 * silently miss this common case.
 */
export function hasBypassPrefix(prTitle: string): boolean {
  return /\[unverified-tests\]/i.test(prTitle);
}

// ---------------------------------------------------------------------------
// Core check logic (pure / injectable)
// ---------------------------------------------------------------------------

/**
 * Run the execution-evidence check given PR files and metadata.
 * This is the pure core of the hook — injectable for unit tests.
 */
export function checkExecutionEvidence(
  prFiles: PrFile[],
  prTitle: string,
  prBody: string
): ExecutionEvidenceCheckResult {
  const warnings: string[] = [];
  const newTestFiles = findNewTestFiles(prFiles);
  const newScripts = findNewOperationalScripts(prFiles);
  const requiring = [...newTestFiles, ...newScripts];

  // No evidence-requiring files (new test files OR new operational scripts) → hook is silent
  if (requiring.length === 0) {
    return { blocked: false, newTestFiles: [], newScripts: [], bypassDetected: false, warnings };
  }

  // Bypass prefix present → allow with warning
  const bypassDetected = hasBypassPrefix(prTitle);
  if (bypassDetected) {
    warnings.push(
      `[unverified-tests] bypass detected: merge proceeding without execution evidence for ` +
        `${requiring.length} evidence-requiring file(s) (${newTestFiles.length} test, ` +
        `${newScripts.length} script). File a follow-up verification task.`
    );
    return { blocked: false, newTestFiles, newScripts, bypassDetected: true, warnings };
  }

  // Execution evidence present → allow
  if (hasExecutionEvidence(prBody)) {
    return { blocked: false, newTestFiles, newScripts, bypassDetected: false, warnings };
  }

  // No evidence, no bypass → block
  const fileList = requiring.map((f) => `  - ${f}`).join("\n");
  const classes: string[] = [];
  if (newTestFiles.length > 0) classes.push(`${newTestFiles.length} new test file(s)`);
  if (newScripts.length > 0) classes.push(`${newScripts.length} new operational script(s)`);
  const scriptNote =
    newScripts.length > 0
      ? `\n\nA newly-added operational script (backfill/migration/sweep/probe) is a ` +
        `behavior-effecting artifact that must be run before merge — and for a dual-mode ` +
        `script, EACH production branch (dry-run AND a bounded \`--execute\` — single item / ` +
        `\`--limit 1\` / scratch target), not just the safe mode (mt#2776).`
      : "";
  const reason =
    `Merge blocked: PR adds ${classes.join(" + ")} but PR body has no ` +
    `execution-evidence block.${scriptNote}\n\n` +
    `Accepted marker forms (case-insensitive): \`Execution evidence:\` (plain label, colon ` +
    `required) OR a Markdown heading of any level with an optional trailing colon ` +
    `(e.g. \`## Execution evidence\`, \`### Execution evidence:\`). The label may also be ` +
    `\`**bold**\` (\`**Execution evidence:**\` or \`**Execution evidence**:\`) and/or preceded ` +
    `by a leading Markdown bullet (\`-\`, \`*\`, or \`+\`) — the colon is still required either ` +
    `way.\n\n` +
    `Evidence-requiring files:\n${fileList}\n\n` +
    `To unblock, choose one of:\n` +
    `  1. Run the artifact and paste output under an \`Execution evidence\` section ` +
    `(any accepted form above) in ` +
    `the PR body (use mcp__minsky__session_pr_edit to update the body).\n` +
    `  2. Prefix the PR title with \`[unverified-tests]\` and file a follow-up ` +
    `verification task before re-attempting the merge.`;

  return { blocked: true, reason, newTestFiles, newScripts, bypassDetected: false, warnings };
}

// ---------------------------------------------------------------------------
// mt#3033: Acceptance-test cross-reference (CALIBRATION-FIRST, log-only)
// ---------------------------------------------------------------------------
//
// Everything in this section is ADDITIVE — it never influences `checkExecutionEvidence`
// above (the file-pattern BLOCKING floor), and never itself produces a `deny` decision.
// It only appends a calibration JSONL record + a WARN string when a would-be-blocking
// condition is detected, per the mt#2263 calibration ladder (measure real-world false-
// positive rate before graduating an unproven heuristic to a blocking gate).

/** One numbered item parsed from a task spec's `## Acceptance Tests` section. */
export interface AcceptanceTestItem {
  /** The list number as written in the spec (e.g. `3` for "3. Fixture: ..."). */
  number: number;
  /** The item's text, with any wrapped continuation lines joined. */
  text: string;
}

/**
 * Matches a heading that introduces a SUPERSEDING acceptance-test section (mt#3306
 * Defect 2 / mt#3059 FP-2) — `## Remaining acceptance tests`, `### Updated acceptance
 * tests`, etc.
 *
 * Why this exists: long-lived incident tasks get rescoped mid-life, and this repo's
 * convention (mt#3142, mt#3030, mt#3251) is to APPEND the new disposition while
 * PRESERVING the original `## Acceptance Tests` section as an audit trail — so a spec
 * can legitimately carry both a stale original section and a live "Remaining / Updated /
 * Revised / Current acceptance tests" section at once, in EITHER document order (a
 * rescoping preface commonly sits near the TOP of the spec, ahead of the original
 * section it supersedes, which is kept further down for history — see mt#3142's real
 * spec).
 *
 * Boundary construction (merged mt#3059 PR #2386 R1 into mt#3306's regex): the trailing
 * lookahead anchors the next-heading alternative on `^` (multiline) instead of requiring
 * a literal preceding `\n`, so a heading that immediately follows this one with ZERO AT
 * content (no blank line separating them) is still recognized as the boundary — a plain
 * `\n#{2,3}\s` lookahead cannot match there, because the `\n` that would satisfy it was
 * already consumed by THIS heading's own match, silently expanding the capture past the
 * empty section into whatever came next. Turning on multiline mode for `^` has one
 * consequence to guard against: the same flag also makes a bare `$` mean "end of every
 * line," not "end of string" — the final alternative uses `(?![\s\S])` instead (a
 * negative lookahead for "any character remains," true end-of-string regardless of the
 * `m` flag) specifically to avoid that. Verified empirically against the exact fixture
 * that caught this in PR #2386 R1 (a `## Acceptance Tests` heading immediately followed
 * by `### Covers`, zero AT content) before merging this structure — the un-patched
 * version over-captured past the subsection; this one correctly returns an empty section.
 */
const SUPERSEDING_ACCEPTANCE_TESTS_RE =
  /(?:^|\n)#{2,3}\s+(?:Remaining|Updated|Revised|Current)\s+acceptance tests\s*\n([\s\S]*?)(?=^#{2,3}\s|^---[ \t]*$|(?![\s\S]))/im;

/**
 * Global-flagged twin of {@link SUPERSEDING_ACCEPTANCE_TESTS_RE}, used with
 * `matchAll` so the LAST superseding section wins when a spec has been rescoped
 * more than once — "later supersedes earlier" is the whole premise of preferring a
 * superseding section at all, so selecting the FIRST match would reintroduce the same
 * defect one level up. Kept as a separate constant rather than adding `g` to the
 * original: a `g`-flagged regex carries mutable `lastIndex` state across calls, so
 * sharing one instance between `match` and `matchAll` call sites would make results
 * depend on call order. `matchAll` itself clones the regex internally, so this constant
 * is safe to reuse.
 */
const SUPERSEDING_ACCEPTANCE_TESTS_RE_GLOBAL = new RegExp(
  SUPERSEDING_ACCEPTANCE_TESTS_RE.source,
  "gim"
);

/**
 * Matches the ORIGINAL `## Acceptance Tests` heading and its body.
 *
 * Boundary rule (mt#3306 Defect 1 / mt#3059 FP-1): the section ends at the next heading
 * of the SAME OR DEEPER level (`##` or `###`), not just an exact `## ` sibling.
 * `work-completion.mdc §Recovery layer spec discipline` REQUIRES a `### Covers` /
 * `### Does NOT cover` pair on every spec introducing a sweeper/retry/fallback/gate —
 * exactly the infrastructure-hardening specs this check most wants to police — and a
 * `###` boundary was invisible to the old `\n##\s` lookahead (its third `#` fails the
 * `\s` check), so extraction ran straight past the subsection and swept its bullets in as
 * acceptance tests (mt#3117 / PR #2234: reported 10 "ATs" against a spec that declared 4).
 *
 * Same `^`/`(?![\s\S])` boundary construction as {@link SUPERSEDING_ACCEPTANCE_TESTS_RE}
 * above (merged mt#3059 PR #2386 R1 fix) — see that constant's doc comment for why.
 */
const ACCEPTANCE_TESTS_RE =
  /##\s*Acceptance Tests\s*\n([\s\S]*?)(?=^#{2,3}\s|^---[ \t]*$|(?![\s\S]))/im;

/**
 * Extracts the raw body of a spec's authoritative acceptance-tests section.
 *
 * Precedence (mt#3306 Defect 2 / mt#3059 FP-2): a SUPERSEDING section — matched by
 * `SUPERSEDING_ACCEPTANCE_TESTS_RE` above — always wins over the original `##
 * Acceptance Tests` section when both are present, regardless of which appears first in
 * the document. `String.prototype.match` only ever returns the FIRST literal match, so
 * without this explicit precedence check the extractor would silently keep reading a
 * stale, already-superseded section (mt#3142 / PR #2365: reported 3 of 5 "unaddressed"
 * ATs, all three satisfied and dispositioned DONE days earlier — the spec's own
 * `### Remaining acceptance tests` section, listing the 3 checks that actually still
 * applied, was never consulted). When a spec has been rescoped MORE than once, the LAST
 * superseding section wins (see `SUPERSEDING_ACCEPTANCE_TESTS_RE_GLOBAL`).
 *
 * Historical note: the original (pre-mt#3059) regex here mirrored one in
 * `require-acceptance-tests-before-done.ts`, an unregistered, never-live DONE-transition
 * hook deleted as dead code in mt#975. This hook is now the sole reader of this spec
 * convention.
 *
 * Returns `null` when neither a superseding nor an original section exists.
 */
export function extractAcceptanceTestsSection(specContent: string): string | null {
  // Take the LAST superseding section, not the first — see
  // SUPERSEDING_ACCEPTANCE_TESTS_RE_GLOBAL's doc comment.
  let lastSuperseding: RegExpMatchArray | null = null;
  for (const m of specContent.matchAll(SUPERSEDING_ACCEPTANCE_TESTS_RE_GLOBAL)) {
    lastSuperseding = m;
  }
  if (lastSuperseding) return lastSuperseding[1] ?? "";

  const original = specContent.match(ACCEPTANCE_TESTS_RE);
  return original ? (original[1] ?? "") : null;
}

/**
 * Parses a spec's `## Acceptance Tests` section into numbered items. Recognizes TWO list
 * shapes (mt#3078): an explicitly numbered list (`1. ...`) — the ORIGINAL, still-supported
 * form, whose written number is preserved verbatim — and a bare bullet list (`- ...` /
 * `* ...`), which is numbered SEQUENTIALLY in document order starting at 1. Handles
 * multi-line items by joining continuation lines (any non-empty line that doesn't itself
 * start a new TOP-LEVEL list item) onto the preceding item's text.
 *
 * Bullet support closes a real invocation-path gap, not a match-pattern tuning: the
 * CANONICAL `/create-task` skill template (`.claude/skills/create-task/SKILL.md`) writes
 * `## Acceptance Tests` as a bullet list (`- <Concrete test 1: ...>`), never a numbered
 * list — so before this fix, `checkAcceptanceTestCoverage` silently returned
 * `applicable: false` for every task spec authored via the standard, documented workflow
 * (verified against this very task's own spec, mt#3078, whose bullet-style ATs parsed to
 * `[]`). A parser that cannot read the project's own canonical spec format is
 * indistinguishable, from the calibration log's silence, from "never had an unaddressed AT
 * to report" — exactly the ambiguity this task exists to resolve.
 *
 * **Top-level-only bullet matching (PR #2207 R1 review).** A bullet line only starts a NEW
 * item when it has ZERO leading whitespace. An indented bullet — a nested/sub-bullet under
 * the current item (e.g. `- Parent\n  - child detail`) — does NOT match the bullet-item
 * branch and instead falls through to the continuation branch, folding its text onto the
 * current item (matching the reviewer's "only accept top-level bullets" request; the
 * canonical template's ATs are always written flush-left, so this doesn't regress the
 * common case). A leading GitHub-style checkbox marker (`- [ ]` / `- [x]` / `- [X]`) is
 * stripped from the item text rather than left as literal `[ ]` noise, so a spec authored
 * with task-list-style ATs (as `## Success Criteria` sections in this very file's spec
 * convention already are) parses identically to a plain bullet.
 *
 * Returns `[]` when the section is absent or contains no list items of either shape.
 */
export function parseAcceptanceTests(specContent: string): AcceptanceTestItem[] {
  const section = extractAcceptanceTestsSection(specContent);
  if (!section) return [];

  const items: AcceptanceTestItem[] = [];
  let current: AcceptanceTestItem | null = null;

  for (const rawLine of section.split("\n")) {
    const numberedMatch = rawLine.match(/^\s*(\d+)\.\s+(.*)$/);
    if (numberedMatch) {
      if (current) items.push(current);
      const num = parseInt(numberedMatch[1] ?? "", 10);
      current = {
        number: Number.isFinite(num) ? num : items.length + 1,
        text: (numberedMatch[2] ?? "").trim(),
      };
      continue;
    }
    // Top-level only: zero leading whitespace. An indented `-`/`*` line is a
    // nested/sub-bullet, not a new AT — it falls through to the continuation
    // branch below. Optional `[ ]`/`[x]`/`[X]` checkbox marker is stripped.
    const bulletMatch = rawLine.match(/^[-*]\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (bulletMatch) {
      if (current) items.push(current);
      current = {
        number: items.length + 1,
        text: (bulletMatch[1] ?? "").trim(),
      };
      continue;
    }
    if (current && rawLine.trim().length > 0) {
      current.text = `${current.text} ${rawLine.trim()}`.trim();
    }
  }
  if (current) items.push(current);

  return items;
}

/**
 * Findings-shaped acceptance-test language — an AT written this way describes a
 * DISCOVERY or RECORD (an audit conclusion, a decision write-up) rather than a
 * verifiable code behavior. Matching ATs are excluded from the executable set so a
 * state-ops-flavored or research/analysis task doesn't false-positive-trigger the
 * coverage check (spec requirement: conservative, false-positive-averse — calibration
 * is measuring FP rate, so under-flagging is the safe failure direction here).
 */
const FINDINGS_SHAPED_AT_PATTERN =
  /\b(audit produces|decision (?:is |was )?recorded|record(?:ed)? in (?:memory|notion|the task)|documented (?:in|as)|written up|captured (?:as|in)|no code change|non-code|informational only|research (?:finding|report)|investigation (?:finding|concludes)|analysis (?:shows|concludes)|memory (?:entry|record) (?:is |was )?(?:created|saved)|finding(?:s)? (?:are|is) (?:documented|recorded|written))\b/i;

/** True when an AT's text reads as a findings/record-shaped conclusion, not executable behavior. */
export function isFindingsShapedAcceptanceTest(text: string): boolean {
  return FINDINGS_SHAPED_AT_PATTERN.test(text);
}

/**
 * True when an AT should be treated as "executable" (verifiable pre-merge behavior) for
 * the coverage check below. Conservative by design (per mt#3033 requirement 4):
 *   - A `state-ops` task (per `docs/task-kinds.md`) has no code workspace — its ATs are
 *     never executable code-behavior checks, so the whole task is excluded.
 *   - Findings-shaped text (see above) is excluded.
 *   - Empty/whitespace-only text is excluded.
 * Everything else defaults to executable — the calibration log is exactly the mechanism
 * for discovering when this default is too liberal for a given task shape.
 */
export function isExecutableAcceptanceTest(text: string, taskKind?: string): boolean {
  if (taskKind === "state-ops") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return !isFindingsShapedAcceptanceTest(trimmed);
}

/**
 * Extracts the CONTENT of a PR body's `Execution evidence:` block(s) — everything
 * between an accepted marker (mirrors `hasExecutionEvidence`'s accepted forms) and the
 * next heading or end-of-string. Used as the search text for AT-coverage matching. If
 * multiple evidence blocks exist, all are concatenated. Returns `""` when no evidence
 * marker is present — this is a plain text-extraction helper whose code is separate from
 * `hasExecutionEvidence` (which stays byte-for-byte unchanged, so this module's fix cannot
 * regress a BLOCKING gate's test suite). Separate code, NOT separate accepted forms: the two
 * sets are pinned equal by the parity test, for the reason `buildEvidenceMarkerPattern` below
 * records. Reading the separation as licence to let the forms diverge is what shipped mt#4054.
 *
 * **mt#3316 FP-3 fix (originating incident: mt#3174 / PR #2264).** The scan ALSO covers
 * any PR-body section whose heading names "acceptance test(s)" — e.g. `### Acceptance
 * tests (mt#3174 spec, by number)` — in addition to the literal `Execution evidence:`
 * block. Before this fix, an AT-by-number reference living in a SIBLING section (a
 * heading immediately following the Execution evidence content) was invisible to the
 * scan, which stops at the next heading of any level: `checkAcceptanceTestCoverage`
 * would then report a genuinely-addressed AT as unaddressed — recorded as FP-3 in
 * mt#3059's `## Observed false positives` running log. `/implement-task` §7 item 7(c)'s
 * "three authoring requirements" (mt#3200) now tells authors to keep AT references
 * INSIDE the Execution evidence block going forward; this widening is the scanner-side
 * complement, covering evidence written before that convention existed (like PR #2264
 * itself) and PR bodies that reasonably split a dedicated AT-by-number section out for
 * readability. Deliberately narrow — matches only on heading TEXT containing "acceptance
 * test(s)", not arbitrary PR-body prose, to keep the false-negative surface small (per
 * `checkAcceptanceTestCoverage`'s existing false-positive-averse design).
 *
 * **Fence-aware scanning (PR #2410 R1 BLOCKING #1).** Both heading-detection passes
 * below (the pre-existing Execution-evidence scan AND the acceptance-tests widening —
 * same bug class, fixed together per class-not-instance) skip lines that sit INSIDE a
 * fenced code block when deciding whether a line is a real Markdown heading. A PR body
 * legitimately pastes example Markdown or terminal output inside ``` fences; a
 * heading-looking line in there (e.g. an illustrative `### Acceptance tests` snippet, or
 * a test-failure message starting with `# `) must not be misread as a real section
 * boundary — it would either wrongly widen the acceptance-tests scan into unrelated
 * pasted content, or wrongly truncate a real Execution-evidence block early. This
 * REUSES the fence-delimiter recognition already centralized in `elision.ts`'s
 * `elideQuotedContexts` (backtick OR tilde, 3+ markers) as a per-line predicate — not
 * that module's whole-string blank-and-replace transform, which would incorrectly blank
 * real pasted test-run output that legitimately lives inside a fence (exactly what an
 * `Execution evidence:` block usually contains).
 */
const ACCEPTANCE_TESTS_HEADING_LINE_PATTERN = /^ {0,3}#{1,6}\s+.*\bacceptance tests?\b/i;

/**
 * Builds the accepted-marker pattern for the extractor below. Recognizes the same forms
 * `hasExecutionEvidence` does: a Markdown heading with an optional colon, or a plain label
 * with a REQUIRED colon, the label optionally `**bold**`/`__bold__` (colon inside or outside)
 * and optionally preceded by a `-`/`*`/`+` bullet.
 *
 * **Why this is a second construction rather than a shared one (mt#4054).** mt#3033 requires
 * `hasExecutionEvidence` — a BLOCKING gate — to stay byte-for-byte unchanged, so its pattern
 * is built inline in its own body and cannot be hoisted here without editing it. The forms
 * therefore live in two places, and the thing that keeps them from drifting is the parity test
 * (`ACCEPTED_MARKER_FORMS` in this module's test file), which asserts both functions against
 * ONE table and fails if either accepts a form the other rejects. Do not add a form here
 * without adding it to that table.
 *
 * That divergence is exactly what mt#4054 fixed: mt#3968 widened the blocking check to accept
 * bold and bulleted labels and left the extractor's regex behind, so a PR body using
 * `**Execution evidence:**` — a form the gate itself accepts — extracted to the empty string.
 * Every executable acceptance test in such a PR then read as unaddressed no matter where its
 * evidence sat, including correctly inside the block, and the gate's own prescribed remedy
 * (move the references INSIDE the block) could not work. Retiring the duplication altogether
 * is mt#4070.
 */
function buildEvidenceMarkerPattern(): RegExp {
  const BULLET_PREFIX = "(?: {0,3}[-*+]\\s+)?";
  const EMPHASIS = "(?:\\*\\*|__)?";
  return new RegExp(
    `^(?: {0,3}(#{1,6})\\s+execution evidence\\s*:?|${BULLET_PREFIX}${EMPHASIS}execution evidence${EMPHASIS}\\s*:${EMPHASIS})\\s*(.*)$`,
    "im"
  );
}

export function extractExecutionEvidenceText(prBody: string): string {
  const strippedBody = prBody.replace(/<!--[\s\S]*?-->/g, "");
  const headingPattern = buildEvidenceMarkerPattern();
  const lines = strippedBody.split("\n");
  const fenceInternal = computeFenceInternalLines(lines);
  const collected: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || fenceInternal[i]) continue;
    const match = line.match(headingPattern);
    if (!match) continue;

    const beforeMarker = line.slice(0, line.toLowerCase().indexOf("execution")).toLowerCase();
    if (/\bno\b/.test(beforeMarker)) continue;

    const inlineContent = (match[2] ?? "").trim();
    if (inlineContent.length > 0) collected.push(inlineContent);

    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (nextLine === undefined) break;
      if (!fenceInternal[j] && /^ {0,3}#{1,6}\s/.test(nextLine)) break;
      collected.push(nextLine);
    }
  }

  // mt#3316 FP-3: widen the scan to also cover any "acceptance test(s)" heading's
  // section, in addition to the literal Execution evidence block collected above.
  collected.push(
    ...collectHeadingSections(lines, fenceInternal, (line) =>
      ACCEPTANCE_TESTS_HEADING_LINE_PATTERN.test(line)
    )
  );

  return collected.join("\n");
}

const AT_COVERAGE_STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "before",
  "being",
  "block",
  "doesn",
  "should",
  "their",
  "there",
  "these",
  "those",
  "which",
  "while",
]);

/** Extracts lowercase, length>=5, non-stopword tokens from AT text for loose keyword matching. */
function extractSignificantKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 5 && !AT_COVERAGE_STOPWORDS.has(word));
}

/** True when the evidence text references this AT by number (any of a few common forms). */
export function isAtReferencedByNumber(at: AcceptanceTestItem, evidenceText: string): boolean {
  const n = at.number;
  const patterns = [
    new RegExp(`\\bAT\\s*#?${n}\\b`, "i"),
    new RegExp(`\\bacceptance test\\s*#?${n}\\b`, "i"),
    new RegExp(`\\bat-${n}\\b`, "i"),
  ];
  return patterns.some((p) => p.test(evidenceText));
}

/** True when the evidence text shares a distinctive keyword with the AT's own text. */
export function isAtReferencedByKeyword(at: AcceptanceTestItem, evidenceText: string): boolean {
  const evidenceLower = evidenceText.toLowerCase();
  return extractSignificantKeywords(at.text).some((keyword) => evidenceLower.includes(keyword));
}

/**
 * Extracts the deferral target (e.g. `mt#1234`) from a `[atN-deferred: mt#NNNN]` marker
 * for the given AT number, anywhere in the PR body (not scoped to the evidence block —
 * a deferral marker documenting a tracked follow-up is legitimate wherever it's placed).
 * Returns `null` when no such marker is present for this AT number.
 */
export function extractAtDeferralMarker(prBody: string, atNumber: number): string | null {
  const match = prBody.match(new RegExp(`\\[at${atNumber}-deferred:\\s*([^\\]]+)\\]`, "i"));
  return match ? (match[1] ?? "").trim() : null;
}

/** True when a `[atN-deferred: ...]` marker exists for this AT number. */
export function isAtDeferred(prBody: string, atNumber: number): boolean {
  return extractAtDeferralMarker(prBody, atNumber) !== null;
}

/** Result of cross-referencing a task's executable ATs against a PR body. */
export interface AtCoverageResult {
  /** False when the task has zero executable ATs — the check does not apply. */
  applicable: boolean;
  /** ATs classified as executable (after the state-ops / findings-shaped filter). */
  executableAts: AcceptanceTestItem[];
  /** Executable ATs neither referenced in the evidence block nor deferred. */
  unaddressedAts: AcceptanceTestItem[];
  /**
   * The subset of `unaddressedAts` that IS referenced by number somewhere in the PR body,
   * just not inside the block the scanner reads (mt#3339, FP-4).
   *
   * Splits the flagged population into two kinds that were previously indistinguishable:
   * an AT with NO evidence anywhere (a real gap), and one whose evidence lives under a
   * heading the extractor has no notion of (a LOCATION gap). Both looked identical in the
   * calibration log, so "N of M unaddressed" could not be argued about — the FP-4
   * re-measurement produced "28 of 52 pairs still flagged" with no way to tell how many
   * were real gaps. That number is the input to mt#3059's 0-known-FP graduation bar, so
   * partitioning it is a precondition for the graduation decision, not a nicety.
   *
   * Directly mirrors `negativeControlUnmatched` on the sibling test-first surface
   * (`test-first-evidence.ts`, mt#3511), which shipped the same present-but-unmatched
   * split for the same reason.
   *
   * **Log-only.** Nothing branches on this field: an AT classified `present-elsewhere` is
   * still counted unaddressed and still warned about. Widening the extractor to ACCEPT
   * these locations is deliberately NOT done here — the whole point is to measure the rate
   * first, because widening carries a false-negative risk (an AT number mentioned in a
   * `### Does NOT cover` bullet is not evidence) that must be argued from data.
   */
  presentElsewhereAts: AcceptanceTestItem[];
}

/**
 * Core AT-coverage check (pure, injectable — mirrors `checkExecutionEvidence`'s shape).
 * For each executable AT, considers it addressed when EITHER:
 *   - a `[atN-deferred: mt#NNNN]` marker exists for it anywhere in the PR body, OR
 *   - the Execution-evidence block references it by number, OR
 *   - the Execution-evidence block shares a distinctive keyword with its text.
 * Any executable AT satisfying none of these is "unaddressed".
 *
 * Each unaddressed AT is then CLASSIFIED (mt#3339) as absent vs present-elsewhere — see
 * `AtCoverageResult.presentElsewhereAts`. The classification never changes the addressed/
 * unaddressed verdict; it only records WHY the AT is flagged.
 */
export function checkAcceptanceTestCoverage(
  specContent: string,
  taskKind: string | undefined,
  prBody: string
): AtCoverageResult {
  const allAts = parseAcceptanceTests(specContent);
  const executableAts = allAts.filter((at) => isExecutableAcceptanceTest(at.text, taskKind));

  if (executableAts.length === 0) {
    return { applicable: false, executableAts: [], unaddressedAts: [], presentElsewhereAts: [] };
  }

  const evidenceText = extractExecutionEvidenceText(prBody);
  const unaddressedAts = executableAts.filter((at) => {
    if (isAtDeferred(prBody, at.number)) return false;
    if (isAtReferencedByNumber(at, evidenceText)) return false;
    if (isAtReferencedByKeyword(at, evidenceText)) return false;
    return true;
  });

  // The loose probe is number-reference-only, NOT number-plus-keyword (mt#3566's design
  // note 1, absorbed into mt#3339). Running the KEYWORD matcher over the whole body would
  // be near-certainly all-positive — a PR body reliably mentions its own subject matter and
  // `extractSignificantKeywords` accepts any >=5-char non-stopword token — so it would
  // classify substantially everything as a location gap and carry no signal at all.
  //
  // Quoted/code contexts are elided first (PR #2610 R1): a PR body that PASTES the gate's own
  // warning text, or quotes a spec excerpt, mentions `AT3` without that being a reference to
  // real evidence — counting it would inflate the location-gap rate this field exists to
  // measure. Measured against the full 52-pair corpus before adopting: raw 24,
  // elided 24, with ZERO ATs referenced only inside a quoted/code span — so on today's corpus
  // the elision changes nothing and is adopted purely to bound the inflation vector going
  // forward. Recorded because the reverse risk is real too: an evidence block IS usually
  // fenced, so if a future corpus shows the two counts diverging, check which direction before
  // assuming this elision is still the conservative choice.
  const proseOnlyBody = elideQuotedContexts(prBody);
  const presentElsewhereAts = unaddressedAts.filter((at) =>
    isAtReferencedByNumber(at, proseOnlyBody)
  );

  return { applicable: true, executableAts, unaddressedAts, presentElsewhereAts };
}

/** Override env var (mt#1788 `HOOK_ONLY_ENV_VARS`) — skips the AT-coverage check entirely. */
export const AT_COVERAGE_SKIP_ENV_VAR = "MINSKY_SKIP_AT_COVERAGE";

/** Stream name — the SINGLE source of truth (mt#4755); the path below is DERIVED from it. */
export const AT_COVERAGE_STREAM = "execution-evidence-at-coverage";

/** Calibration log path (mt#2263 ladder) — repo-root relative, derived from the stream name. */
export const AT_COVERAGE_CALIBRATION_LOG = `.minsky/${AT_COVERAGE_STREAM}-calibration.jsonl`;

/** True when the AT-coverage check is skipped via env var. */
export function isAtCoverageSkipped(): boolean {
  const v = process.env[AT_COVERAGE_SKIP_ENV_VAR];
  return isTruthyEnvValue(v);
}

/**
 * Appends an acceptance-test calibration record. Thin wrapper naming its own STREAM.
 *
 * mt#4755: the local `appendCalibrationRecord(record, repoRootDir, logRelPath)` that used to sit
 * here is GONE, and with it the `logRelPath` parameter. It resolved against the repo root, which
 * made this ladder the last group still depositing telemetry into whatever Minsky-managed project
 * the agent was in — the condition mt#4748's SC2 forbids — and four of its five streams were
 * observed still writing there a day after that merge.
 *
 * Dropping the path PARAMETER rather than merely re-pointing it is the other half, and it is
 * `gate-walk-provenance`'s reasoning applied five modules over (mt#4752): a path-taking parameter
 * is the degree of freedom that let a sibling's filename be misspelled (mt#2492). PR #2432 R1 had
 * already removed this parameter's DEFAULT for a related reason — a caller who forgot the argument
 * silently wrote into the acceptance-test log, corrupting both corpora with no failing test. The
 * parameter itself is now gone, so neither failure has anywhere left to occur: every call site
 * names a stream constant, and `logCalibrationRecord` derives the filename from it.
 *
 * mt#4885: `repoRootDir` goes in the `fallbackCwd` tier, NOT `projectDir`. This docblock
 * previously claimed it was "authoritative here — the caller resolved it, it is not a raw shell
 * cwd". That was false: the caller resolves it as `findRepoRoot(input.cwd)`, so it IS a raw shell
 * cwd walked up to a repo root. In a session workspace `findRepoRoot` returns the CLONE — a real
 * repo root, and the wrong project — which is why `calibrationLogPath`'s docblock reserves the top
 * tier for an ALREADY-RESOLVED authoritative directory and says passing a cwd there "would preserve
 * the bug through the migration". Demoting it lets `CLAUDE_PROJECT_DIR` outrank it.
 *
 * TIER only. With `CLAUDE_PROJECT_DIR` unset the ladder still falls through to this value and still
 * keys to the clone — a separate defect, tracked as mt#4954.
 */
export function appendAtCoverageCalibration(
  record: Record<string, unknown>,
  repoRootDir: string
): void {
  logCalibrationRecord(AT_COVERAGE_STREAM, record, { fallbackCwd: repoRootDir });
}

/** Result of fetching a task's spec for the AT-coverage check. */
export interface TaskSpecFetchResult {
  ok: boolean;
  content?: string;
  kind?: string;
}

/**
 * Fetches the bound task's spec via the `minsky` CLI (same shelling-out pattern as
 * `ask-verification.ts`'s `verifyApprovedAsk` and `pr-context.ts`'s
 * `fetchCheckRunsViaForgeCli` — reach the server through the CLI rather than importing
 * `packages/domain` directly, per `.claude/hooks/SPEC.md`). Verified CLI shape (2026-07-22):
 * `minsky tasks spec get <taskId> --json` returns `{ success, task: { kind, ... },
 * content }`, where `content` is the full spec markdown.
 *
 * Fails CLOSED to `{ ok: false }` on ANY error (non-zero exit, timeout, unparseable JSON,
 * missing `content` field) — per mt#3033 constraint 3, a spec-fetch failure must be
 * silent, never a WARN and never a block.
 */
export function fetchTaskSpecForAtCoverage(
  task: string,
  cwd: string,
  exec: ExecFn = execWithPath
): TaskSpecFetchResult {
  try {
    const result = exec(["minsky", "tasks", "spec", "get", task, "--json"], {
      cwd,
      timeout: 15000,
    });
    if (result.exitCode !== 0) return { ok: false };
    const parsed = JSON.parse(result.stdout) as {
      success?: boolean;
      content?: string;
      task?: { kind?: string };
    };
    if (typeof parsed.content !== "string") return { ok: false };
    return { ok: true, content: parsed.content, kind: parsed.task?.kind };
  } catch {
    return { ok: false };
  }
}

/** Result of running the AT-coverage calibration surface for one merge attempt. */
export interface AtCoverageCalibrationRunResult {
  /** True when the check actually ran (spec fetched, not skipped). */
  ranCheck: boolean;
  /** A WARN string to surface via `additionalContext`, if any executable AT is unaddressed. */
  warning?: string;
}

/**
 * AT-coverage calibration against an ALREADY-FETCHED spec.
 *
 * Split out from {@link runAtCoverageCalibration} by PR #2432 R2. The entry point fetches the
 * spec once and drives BOTH calibration surfaces from it, so the acceptance-test and
 * success-criteria checks are genuinely independent: each honors only its own override. The
 * previous shape had the entry point read the spec back out of this function's result, which
 * silently coupled them — `MINSKY_SKIP_AT_COVERAGE=1` returned early with no spec, so it
 * disabled the success-criteria surface too, contradicting the separate
 * `MINSKY_SKIP_SC_COVERAGE` override those two are documented to have.
 */
export function runAtCoverageCalibrationWithSpec(
  task: string,
  prNumber: number,
  prBody: string,
  specFetch: TaskSpecFetchResult,
  repoRootDir: string
): AtCoverageCalibrationRunResult {
  if (isAtCoverageSkipped()) return { ranCheck: false };
  if (!specFetch.ok || typeof specFetch.content !== "string") return { ranCheck: false };

  let coverage: AtCoverageResult;
  try {
    coverage = checkAcceptanceTestCoverage(specFetch.content, specFetch.kind, prBody);
  } catch {
    return { ranCheck: false };
  }

  if (!coverage.applicable || coverage.unaddressedAts.length === 0) {
    return { ranCheck: true };
  }

  const presentElsewhereNumbers = new Set(coverage.presentElsewhereAts.map((at) => at.number));
  const unaddressedList = coverage.unaddressedAts
    .map(
      (at) =>
        `  - AT${at.number}${presentElsewhereNumbers.has(at.number) ? " [present elsewhere in the PR body — location gap, not a missing test]" : ""}: ${at.text}`
    )
    .join("\n");

  try {
    appendAtCoverageCalibration(
      {
        timestamp: new Date().toISOString(),
        task,
        prNumber,
        surface: "execution-evidence-at-coverage",
        // mt#3607: this verdict is computed from two MUTABLE artifacts — the PR
        // body and the bound task's spec — and carried neither, so a
        // retrospective re-check had to re-fetch whatever they say NOW. Both are
        // routinely edited between the fire and the review (a spec gains a
        // planning audit; a PR body gains the evidence block the gate asked
        // for), which is the mt#3584 class: the record cannot be re-classified
        // and the miss becomes invisible. Neither is elided — matching here
        // depends on fenced-block structure (the gate scans INSIDE the
        // `Execution evidence:` block and nowhere else), so blanking fences
        // would destroy what a re-derivation needs.
        [CAPTURE_SCHEMA_FIELD]: CAPTURE_SCHEMA_VERSION,
        judgedPrBody: captureArtifact(prBody),
        judgedSpec: captureArtifact(specFetch.content),
        executableAtCount: coverage.executableAts.length,
        unaddressedAts: coverage.unaddressedAts.map((at) => ({ number: at.number, text: at.text })),
        // mt#3339 (FP-4): the absent-vs-present-elsewhere partition. Additive — every
        // pre-existing field keeps its shape, so `scripts/at-coverage-reclassify.ts` and any
        // other reader of this log are unaffected by the addition.
        presentElsewhereAts: coverage.presentElsewhereAts.map((at) => ({
          number: at.number,
          text: at.text,
        })),
      },
      repoRootDir
    );
  } catch {
    // appendAtCoverageCalibration already fail-safes internally; this catch is
    // belt-and-suspenders against any error in building the record itself.
  }

  const locationGapNote =
    coverage.presentElsewhereAts.length === 0
      ? ""
      : `${coverage.presentElsewhereAts.length} of these IS referenced by number elsewhere in ` +
        `the PR body, just not inside the \`Execution evidence:\` block the gate reads — a ` +
        `LOCATION gap, not a missing test. Fix by moving the reference (and its evidence) ` +
        `INSIDE the block, per the three authoring requirements in \`/implement-task\` §7 ` +
        `item 7(c).\n\n`;

  const warning =
    `[execution-evidence-at-coverage] CALIBRATION (log-only, mt#3033 — would block if ` +
    `graduated): ${coverage.unaddressedAts.length} of ${coverage.executableAts.length} ` +
    `executable acceptance test(s) for ${task} not addressed by the \`Execution evidence:\` ` +
    `block (no number/keyword reference, and no \`[atN-deferred: mt#NNNN]\` marker found):\n` +
    `${unaddressedList}\n\n` +
    `${locationGapNote}` +
    `Merge is NOT blocked by this — it is a calibration signal only. Override: set ` +
    `${AT_COVERAGE_SKIP_ENV_VAR}=1 to skip this check.`;

  return { ranCheck: true, warning };
}

/**
 * Runs the full AT-coverage calibration surface for one merge attempt: fetch spec, parse
 * ATs, classify, check coverage, log on a would-be-block, and return a WARN string (never
 * a deny). Fully guarded — this function must never throw and must never, by itself,
 * cause the hook process to exit non-zero or emit `permissionDecision: "deny"`.
 */
export function runAtCoverageCalibration(
  task: string,
  prNumber: number,
  prBody: string,
  cwd: string,
  repoRootDir: string,
  exec: ExecFn = execWithPath
): AtCoverageCalibrationRunResult {
  if (isAtCoverageSkipped()) return { ranCheck: false };
  const specFetch = fetchTaskSpecForAtCoverage(task, cwd, exec);
  return runAtCoverageCalibrationWithSpec(task, prNumber, prBody, specFetch, repoRootDir);
}

// ---------------------------------------------------------------------------
// A file list GitHub did not give
// ---------------------------------------------------------------------------

/** The hook's registered timeout in `.claude/settings.json`. */
const HOOK_LIMIT_MS = 60_000;
/** The warn-only checks can take 15s and 20s, so they start no later than this. */
const WARN_CHECKS_START_LIMIT_MS = 20_000;

/** Whether some file list would make the check refuse a PR with this title and body. */
function couldBlockUnreadList(prTitle: string, prBody: string): boolean {
  const newTest: PrFile = { filename: "unread.test.ts", status: "added" };
  return checkExecutionEvidence([newTest], prTitle, prBody).blocked;
}

function buildCouldNotLookDenyMessage(prNumber: number, reason: string): string {
  return (
    `Merge blocked: the execution-evidence gate could not look at which files PR #${prNumber} ` +
    `changes, so it does not know whether the PR adds tests or scripts.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `Merge again once GitHub answers. A PR body with an \`Execution evidence:\` block, or the ` +
    `\`[unverified-tests]\` title tag with its follow-up task, passes without the list.`
  );
}

function buildCouldNotLookUpDenyMessage(task: string, reason: string): string {
  return (
    `Merge blocked: the execution-evidence gate could not look up the pull request of ${task}, ` +
    `so it does not know whether the PR adds tests or scripts.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `The only way through is that GitHub answers: this gate has no override, and it cannot ` +
    `read an \`Execution evidence:\` block or an \`[unverified-tests]\` title tag without the ` +
    `pull request. Merge again once GitHub answers (\`gh auth status\` shows whether gh can ask).`
  );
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

  // mt#3355: `session_pr_merge` takes EITHER `task` or `sessionId`, both optional. This
  // used to read `tool_input.task` alone and exit `allow` when it was empty, so every
  // `sessionId`-invoked merge silently skipped the whole gate (11.6% of recorded
  // invocations). Resolve through the shared resolver, record which source produced the
  // id, and WARN rather than allow when neither does.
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

  // Derive owner/repo from the git remote so the hook works on forks and
  // non-edobry/minsky remotes. Fail-open with a warning if derivation fails.
  const repo = deriveRepoFromGit(repoDir);
  if (!repo) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext:
          "⚠️ [execution-evidence] Could not derive owner/repo from git remote — check skipped.",
      },
    });
    // mt#3920: `crashed` — repo derivation failed, so the gate could not run. The warn is
    // a fail-open on a broken probe, not a verdict (same call as the sibling gates).
    recordAndExit("warn", undefined, "crashed");
  }

  // mt#2617: ONE consolidated fetch (PR-number resolution + title/body/files)
  // instead of the previous resolvePrNumber (1-2 calls) + fetchPrMeta (1
  // call) + fetchPrFiles (1 call) = up to 4 calls.
  const options = { task, headBranch, cwd: repoDir, include: { files: true } };
  const first = fetchPrContext(repo, options);
  const context = retryUnansweredLookup(repo, options, first);
  const lookupAskedTwice = context !== first;

  // mt#2617 R1 BLOCKING #2 (class-not-instance fix — same pattern flagged in
  // require-deploy-verification-before-merge.ts): surface BOTH the primary
  // resolution warning AND any accumulated per-call warnings instead of only
  // `context.warning`, so operator visibility matches the pre-refactor
  // behavior where `topLevelWarnings` (e.g. a fetchPrFiles warning) preceded
  // the terminal "could not fetch" message.
  if (!context.ok) {
    // No answer is not "no pull request": the gate has seen neither its body nor its files.
    if (context.lookupFailure !== undefined) {
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: buildCouldNotLookUpDenyMessage(task, context.lookupFailure),
        },
      });
      recordAndExit("deny", undefined, "crashed");
    }
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: formatContextFailureWarnings(context)
          .map((w) => `⚠️ ${w}`)
          .join("\n"),
      },
    });
    // mt#3920: `crashed` — there was no pull request to check. GitHub said so, and the review
    // gate on the same call refuses that merge.
    recordAndExit("warn", undefined, "crashed");
  }

  // An unread list holds no new test file either, so it is asked for again before the check.
  const askedTwice = context.filesFailure !== undefined;
  const listed = retryUnreadFiles(repo, context, {
    cwd: repoDir,
    timeout: secondAskLimitMs(startMs, HOOK_LIMIT_MS),
  });
  const { title: prTitle, body: prBody, files: prFiles, warnings: topLevelWarnings } = listed;
  const unread = listed.filesFailure;
  if (unread && couldBlockUnreadList(prTitle, prBody)) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: buildCouldNotLookDenyMessage(context.prNumber, unread),
      },
    });
    recordAndExit("deny", undefined, "crashed");
  }
  // `crashed`: the check did not see the files it judges, so this is not a clean run.
  const outcome = unread ? "crashed" : "decided";

  const result = checkExecutionEvidence(prFiles, prTitle, prBody);

  // Combine top-level warnings (e.g. fetchPrFiles warning) with check-level warnings
  const allWarnings = [...topLevelWarnings, ...result.warnings];
  if (unread) {
    allWarnings.push(
      `[execution-evidence] The files of PR #${context.prNumber} could not be read (${unread}). ` +
        `Allowed: the title or body already meets what this gate asks of any file list.`
    );
  }
  // The warn-only checks below ask GitHub and Minsky again. After a second ask they run only
  // while there is time for them: a hook stopped at its limit would lose the answer above.
  if ((askedTwice || lookupAskedTwice) && Date.now() - startMs > WARN_CHECKS_START_LIMIT_MS) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        ...(result.blocked
          ? { permissionDecision: "deny", permissionDecisionReason: result.reason }
          : {}),
        additionalContext: [
          ...allWarnings,
          "[execution-evidence] The warn-only checks were skipped: not enough time was left.",
        ]
          .map((w) => `⚠️ ${w}`)
          .join("\n"),
      },
    });
    recordAndExit(result.blocked ? "deny" : "warn", undefined, outcome);
  }

  // mt#3033 / mt#3350: TWO additive, calibration-first cross-reference checks, driven from ONE
  // spec fetch. Both run regardless of the file-pattern trigger's outcome above — they are
  // SEPARATE, log-only signals, never a deny, and neither suppresses or alters
  // `result.blocked` in any way.
  //
  // The fetch is deliberately OUTSIDE both surfaces (PR #2432 R2). Reading the spec back out of
  // the AT result coupled them: `MINSKY_SKIP_AT_COVERAGE=1` returned early with no spec, which
  // silently disabled the success-criteria surface too, despite the two having separate
  // documented overrides.
  // The shell's folder on purpose: it only says where calibration records go when
  // CLAUDE_PROJECT_DIR is not set. The named workspace is removed after the merge.
  const repoRootDir = findRepoRoot(input.cwd);
  const specFetch = fetchTaskSpecForAtCoverage(task, repoDir);

  const atCoverage = runAtCoverageCalibrationWithSpec(
    task,
    context.prNumber,
    prBody,
    specFetch,
    repoRootDir
  );
  if (atCoverage.warning) {
    allWarnings.push(atCoverage.warning);
  }

  if (specFetch.ok && typeof specFetch.content === "string") {
    const scCoverage = runScCoverageCalibration(
      task,
      context.prNumber,
      specFetch.content,
      prBody,
      extractExecutionEvidenceText(prBody)
    );
    if (scCoverage.calibrationRecord) {
      logCalibrationRecord(SC_COVERAGE_STREAM, scCoverage.calibrationRecord, {
        fallbackCwd: repoRootDir,
      });
    }
    if (scCoverage.warning) {
      allWarnings.push(scCoverage.warning);
    }
  }

  // mt#3244: THIRD additive calibration surface, driven from the same spec fetch. Unlike the
  // two above it also reads the PR's FILE LIST and TITLE, because its trigger is the shape of
  // the change (a bugfix modifying an existing test), not a section of the spec. Log-only:
  // never influences `result.blocked`.
  const testFirst = runTestFirstCalibration(
    task,
    context.prNumber,
    prFiles,
    prTitle,
    // Full body, not the extracted evidence block (mt#3584): this surface matches
    // the negative-control label anywhere in the PR. Its AT/SC siblings above still
    // pass the block, which is correct for them.
    prBody,
    specFetch.ok && typeof specFetch.content === "string" ? specFetch.content : null
  );
  if (testFirst.calibrationRecord) {
    logCalibrationRecord(TEST_FIRST_STREAM, testFirst.calibrationRecord, {
      fallbackCwd: repoRootDir,
    });
  }
  if (testFirst.warning) {
    allWarnings.push(testFirst.warning);
  }

  // mt#2421: FOURTH additive calibration surface. Like the test-first surface it is driven by
  // the PR's FILE LIST rather than a spec section — its trigger is that the change touches a
  // user-facing render path — but unlike every sibling it needs no spec at all, so it runs
  // unconditionally rather than under the `specFetch.ok` guard. Log-only: never influences
  // `result.blocked`.
  const renderPath = runRenderPathCalibration(task, context.prNumber, prFiles, prBody);
  if (renderPath.calibrationRecord) {
    logCalibrationRecord(RENDER_PATH_STREAM, renderPath.calibrationRecord, {
      fallbackCwd: repoRootDir,
    });
  }
  if (renderPath.warning) {
    allWarnings.push(renderPath.warning);
  }

  // mt#4493: FIFTH additive calibration surface — "this diff removes a signal a consumer
  // depended on, and the body never names the consumer." It is the only surface here that
  // needs the diff HUNKS rather than the file list, so it pays for a second `gh api` call
  // — and only on a PR that could possibly fire. `hasInScopeFiles` is a prefilter over the
  // file list already in hand, so a docs/rules/tests-only PR makes no extra call at all.
  // Log-only: never influences `result.blocked`.
  if (context.prNumber !== null && repo && hasInScopeFiles(prFiles.map((f) => f.filename))) {
    const { patches, warning: patchWarning } = fetchPrFilePatches(repo, context.prNumber, {
      cwd: repoDir,
    });
    if (patchWarning) {
      allWarnings.push(patchWarning);
    }
    const consumerAccount = runConsumerAccountCalibration(
      task,
      context.prNumber,
      patches,
      prTitle,
      // Full body, like the test-first surface: the marker is matched anywhere in the PR,
      // not only inside the extracted evidence block.
      prBody
    );
    if (consumerAccount.calibrationRecord) {
      logCalibrationRecord(CONSUMER_ACCOUNT_STREAM, consumerAccount.calibrationRecord, {
        fallbackCwd: repoRootDir,
      });
    }
    if (consumerAccount.warning) {
      allWarnings.push(consumerAccount.warning);
    }
  }
  // mt#3084: MINSKY_SKIP_AT_COVERAGE is a documented escape hatch
  // (`isAtCoverageSkipped`, consulted inside `runAtCoverageCalibration`) —
  // `ranCheck: false` is how the skip surfaces back here without threading a
  // second override signal through the function's return shape. This
  // sub-check never denies (mt#3033: log-only), so the override is attached
  // to whichever decision below actually fires rather than assumed to be
  // "allow".
  const atCoverageOverrideFields = !atCoverage.ranCheck
    ? {
        overrideEnvVar: AT_COVERAGE_SKIP_ENV_VAR,
        overrideClassification: classifyOverride(AT_COVERAGE_SKIP_ENV_VAR),
      }
    : undefined;

  if (result.blocked) {
    // Blocked: aggregate warnings + deny into a single writeOutput call.
    // Multiple JSON objects on stdout violate the single-JSON contract.
    // Resolves BLOCKING #1 from PR #909 round 1 review.
    const warningContext =
      allWarnings.length > 0 ? `${allWarnings.map((w) => `⚠️ ${w}`).join("\n")}\n\n` : "";
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${warningContext}${result.reason}`,
      },
    });
    // mt#3920: the three exits below are all downstream of `checkExecutionEvidence` — the
    // gate exercised its check and reached a verdict, so each is clean-run evidence.
    // `atCoverageOverrideFields` does NOT change that: those overrides neutralize the
    // log-only AT/SC cross-reference sub-checks and the gate keeps running.
    recordAndExit("deny", atCoverageOverrideFields, outcome);
  } else if (allWarnings.length > 0) {
    // Allowed but with warnings: single writeOutput with aggregated context.
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: allWarnings.map((w) => `⚠️ ${w}`).join("\n"),
      },
    });
    recordAndExit("warn", atCoverageOverrideFields, outcome);
  }
  recordAndExit("allow", atCoverageOverrideFields, outcome);
}
