#!/usr/bin/env bun
// PreToolUse hook: block PR merges when the PR body documents a coupled
// out-of-band coordination step that may not have been completed.
//
// ## Origin
//
// mt#1681 / PR #1013 (2026-05-09) merged code that required a Railway service-config
// flip (rootDirectory + dockerfilePath) to complete the deploy. The PR body explicitly
// documented this as "out-of-band, post-merge." After merge, the auto-mode classifier
// denied the GraphQL mutation. The codebase + Railway entered a half-shipped state:
// current deploy was alive but the next push to main triggered a failed build because
// Railway used the old build context with the new Dockerfile.
//
// The cognitive failure: treating "documented in the PR body" as equivalent to
// "addressed." Documentation in the PR body is read by reviewers AFTER merge — it's
// not a pre-merge gate. This hook IS that gate.
//
// ## Sibling structural fix
//
// mt#1626 added a /plan-task gate (criterion h) for "contract-propagation enumeration"
// — the planning-time complement. This hook is the merge-time complement; both fire
// independently. mt#1626 catches at task-planning, this catches at the actual merge.
//
// ## Scope
//
// Matches on `mcp__minsky__session_pr_merge` AND on every shell tool
// (`SHELL_COMMAND_TOOL_NAMES`) when invoking `gh api PUT .../pulls/N/merge` (the bypass path).
//
// Reads the PR body via `gh pr view <number> --json body`. Greps for trigger phrases
// that historically have indicated coupled out-of-band steps. On match, blocks with
// a structured message naming the matched phrases and the override mechanism.
//
// ## Override
//
// Set `MINSKY_ACK_OOB_MERGE=1` to acknowledge that the out-of-band step has been
// completed (or is intentionally deferred). The override emits an audit-log line
// to stdout naming the PR, matched phrases, and timestamp.
//
// ## Fail-open posture
//
// If the PR body cannot be fetched (network error, gh auth issue, PR not found), the
// hook emits a warning and ALLOWS the merge. This is the same pattern as
// `check-branch-fresh.ts` — the hook should never block a merge for reasons unrelated
// to its own concern.
//
// @see mt#1695 — tracking task
// @see feedback memory ecc83f8d-585f-4fe2-bf43-d1409dd7e2e5 — bridge memory this hook retires
// @see mt#1626 — sibling planning-time gate (DONE)
// @see mt#1681 — originating incident (DONE; PR #1013)
// @see require-review-before-merge.ts — sibling hook on session_pr_merge (PR-context fetch pattern)
// @see block-subagent-bypass-merge.ts — sibling hook on Bash gh-api PUT merge (command parsing pattern)

import {
  readInput,
  writeOutput,
  readHostCap,
  deriveBudgets,
  runsShellCommand,
  ignoresHarnessFolder,
} from "./types";
import { findGhApiPutMergeSegment } from "./block-subagent-bypass-merge";
import type { ToolHookInput } from "./types";
import { deriveRepoFromGit, resolvePrBodyFromTask, fetchPrBody } from "./pr-context";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";
import type { MergeGateFireLogContext } from "./merge-gate-fire-log";
import { resolveMergeGateTaskId, unresolvedMergeOutcome } from "./merge-gate-task-resolution";
import { classifyOverride } from "./fire-log";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "block-out-of-band-merge";

// ---------------------------------------------------------------------------
// Budget derivation (mt#1546 pattern)
// ---------------------------------------------------------------------------
//
// Single gh call per hook invocation (PR body fetch). The session_pr_merge
// path collapses the PR-number lookup and body fetch into one `gh pr list`
// call (returns both fields). The bash bypass path extracts the PR number
// from the URL and makes one `gh pr view` call. Either way: one gh call.
//
// Per-call budget = 70% of overall budget (60% of host cap) ≈ 6.3s on the
// 15s host cap, well within typical gh API latency.

const GH_CALL_BUDGET_RATIO = 0.7;

function deriveGhTimeoutMs(): number {
  const { hostCapSec } = readHostCap("block-out-of-band-merge.ts");
  const { overallBudgetMs } = deriveBudgets(hostCapSec);
  return Math.floor(overallBudgetMs * GH_CALL_BUDGET_RATIO);
}

// ---------------------------------------------------------------------------
// Trigger phrases — case-insensitive, derived from mt#1681 PR #1013 body
// (and the mt#1624 SESSIONDB env-var class).
// ---------------------------------------------------------------------------
//
// Two trigger categories (mt#2002):
//
// 1. STANDALONE — phrases that fire on any occurrence in bare prose. These
//    describe coordination shapes with no benign use pattern. Originally the
//    entire trigger list; narrowed in mt#2002 to just the phrases that
//    cannot reasonably appear as field-name references or historical-incident
//    descriptors. Narrowed further in mt#2019 to drop "out-of-band" as a
//    standalone trigger (too broad — fires on architectural prose like
//    "out-of-band consumers" describing module callers, originating incident
//    mt#2010 PR #1217). The Railway/config-specific phrases cover the true-
//    positive class without the broad phrase.
//
// 2. PAIR-REQUIRED — phrases that fire only when a PAIR_PARTNER appears in
//    the SAME PARAGRAPH (CommonMark paragraph: separated by a blank line).
//    Pair-required phrases are Railway/config-field identifiers that
//    legitimately appear in PR bodies as:
//      - test-plan documentation ("set rootDirectory to empty in dashboard")
//      - synthesizer-shipping descriptions ("the dockerfilePath synthesizer")
//      - historical-incident cross-references ("mt#1681 PR #1013 (rootDirectory
//        + dockerfilePath flip ...)")
//    None of these is an out-of-band coordination instruction; firing on bare
//    occurrence produced systematic false positives (originating sample:
//    mt#1707 PR #1028 self-fire; mt#1964 PR #1204 self-fire).
//
// PAIR_PARTNER phrases signal that a coordination instruction is being given.
// When a pair-required phrase appears in the same paragraph as a partner,
// the combination is the strong signal; when it appears alone, it's likely a
// reference.
//
// "out-of-band" as a PAIR_PARTNER: the phrase remains meaningful as a
// coordination signal when it appears alongside Railway/config field names
// (e.g., "out-of-band, flip rootDirectory on Railway"). Keeping it as a
// PAIR_PARTNER while removing it from STANDALONE preserves the true-positive
// contribution without firing on standalone architectural prose.
//
// Adding new phrases: prefer narrow, observed phrases (from real incidents)
// over speculative ones. If a future incident introduces a new coupled-step
// shape, add the concrete phrase observed in that PR's body — don't add
// speculative generic terms.

const STANDALONE_TRIGGER_PHRASES: ReadonlyArray<string> = [
  "post-merge config",
  "serviceInstanceUpdate",
];

const PAIR_REQUIRED_PHRASES: ReadonlyArray<string> = [
  "Railway config change",
  "rootDirectory",
  "dockerfilePath",
];

/**
 * Phrases that, when present in the same paragraph as a PAIR_REQUIRED
 * phrase, cause the pair-required phrase to fire. "out-of-band" and
 * "post-merge" are the partners. Including the bare "post-merge" form
 * (without "config") also matches phrasings like "After merge (post-merge),
 * flip rootDirectory". "out-of-band" is kept here as a partner even though
 * it is no longer a standalone trigger — it still signals coordination
 * context when it co-appears with Railway/config field names (mt#2019).
 */
const PAIR_PARTNER_PHRASES: ReadonlyArray<string> = ["out-of-band", "post-merge"];

/**
 * All phrases the scanner reports on — used by tests and by older callers
 * that want a complete listing. Order is preserved (standalone first, then
 * pair-required) for stable output formatting.
 */
export const TRIGGER_PHRASES: ReadonlyArray<string> = [
  ...STANDALONE_TRIGGER_PHRASES,
  ...PAIR_REQUIRED_PHRASES,
];

// ---------------------------------------------------------------------------
// Phrase scanning
// ---------------------------------------------------------------------------

export interface PhraseMatch {
  phrase: string;
  /** ~120-char excerpt of the surrounding text for operator context */
  excerpt: string;
}

/**
 * Replace markdown contexts that carry textual references (not coordination
 * instructions) with same-length whitespace.
 *
 * **MOVED to `packages/domain/src/text/prose-elision.ts` by mt#4454** and re-exported
 * here, so this hook's existing importers are unchanged. It moved because DOMAIN
 * modules needed it — `packages/domain/src/memory/staleness.ts` is the first — and a
 * domain module importing from the hooks tree inverts the layering (hooks adapt the
 * domain, not the reverse). Re-exporting rather than copying keeps exactly one
 * implementation; see that module's docblock for the full CommonMark coverage notes,
 * the lazy-continuation limitation, and why same-length blanking is load-bearing.
 *
 * Imported-then-re-exported rather than a bare `export … from`: this module CALLS it too
 * (`scanForTriggerPhrases`), and a pass-through re-export would not bind the local name.
 *
 * **The deep relative path is deliberate (mt#4898).** PR #3498's review flagged it as
 * non-blocking tidiness; it was checked and declined. The `.claude/hooks/SPEC.md`
 * dependency-free invariant it rested on was retired by ADR-028's amendment ("Hook modules may
 * import `packages/domain`"), and `docs/architecture/hook-module-inventory.md` measures 35 hook
 * modules already importing domain. `prose-elision` is a LEAF, so this resolution pulls in no
 * transitive graph — the same reasoning `packages/domain/src/validation/negative-constraint.ts`
 * records for its own import of it — and three sibling hooks (`elision.ts`,
 * `claim-provenance-scan.ts`, `actionables-block.ts`) reach it by this exact path. Converting
 * one of four call sites would split the convention, not tidy it.
 */
import { elideMarkdownNonProse } from "../../packages/domain/src/text/prose-elision";

export { elideMarkdownNonProse };

/**
 * Split a body into CommonMark-style paragraphs separated by blank lines.
 * Returns the lowercase text of each paragraph alongside its starting
 * character offset in the input string so callers can re-anchor matches
 * back to the original body for excerpt extraction.
 *
 * Used by {@link scanForTriggerPhrases} to implement mt#2002's
 * pair-requirement: a pair-required phrase only fires when a partner
 * phrase appears in the same paragraph.
 */
function splitIntoParagraphs(text: string): Array<{ text: string; offset: number }> {
  const paragraphs: Array<{ text: string; offset: number }> = [];
  // CommonMark paragraph boundary: one or more blank lines.
  // Use a regex with global flag to walk the text and capture both
  // the paragraph content AND its starting offset.
  const paragraphBoundaryRe = /\r?\n\s*\r?\n/g;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = paragraphBoundaryRe.exec(text)) !== null) {
    const content = text.slice(lastEnd, m.index);
    if (content.length > 0) {
      paragraphs.push({ text: content, offset: lastEnd });
    }
    lastEnd = paragraphBoundaryRe.lastIndex;
  }
  // Final paragraph (no trailing blank line).
  if (lastEnd < text.length) {
    const content = text.slice(lastEnd);
    if (content.length > 0) {
      paragraphs.push({ text: content, offset: lastEnd });
    }
  }
  return paragraphs;
}

/**
 * Scan a PR body for trigger phrases (case-insensitive). Returns one match
 * per distinct phrase that appears at least once. Each match includes a
 * short excerpt of the surrounding text so the operator can see the context.
 *
 * Returns an empty array when no triggers are present.
 *
 * Two-stage scan (mt#2002, refined mt#2019):
 *
 *   1. STANDALONE phrases ("post-merge config", "serviceInstanceUpdate") fire
 *      on any bare-prose occurrence anywhere in the body. "out-of-band" was
 *      removed from this category in mt#2019 to prevent false positives on
 *      architectural prose (e.g., "out-of-band consumers" describing module
 *      callers — mt#2010 originating incident). It remains a PAIR_PARTNER so
 *      it still activates pair-required phrases when co-occurring with Railway
 *      field names.
 *
 *   2. PAIR-REQUIRED phrases ("rootDirectory", "dockerfilePath",
 *      "Railway config change") fire only when a PAIR_PARTNER ("out-of-band"
 *      or "post-merge") appears in the SAME PARAGRAPH (CommonMark
 *      paragraph: text separated by a blank line). This suppresses the
 *      false-positive class where Railway field names appear in PR bodies
 *      as test-plan documentation, synthesizer-shipping descriptions, or
 *      historical-incident cross-references without an actual coordination
 *      instruction.
 *
 * Markdown contexts that carry textual references (code spans, code fences,
 * blockquotes) are filtered out before scanning via {@link elideMarkdownNonProse}
 * (mt#1707) so trigger phrases appearing as field-name references don't fire
 * the gate. Excerpts are still sliced from the ORIGINAL body so the operator
 * sees real surrounding context.
 */
export function scanForTriggerPhrases(body: string): PhraseMatch[] {
  if (!body) return [];
  // Same-length whitespace replacement preserves positions: a phrase found at
  // offset N in the elided text occupies the same offset N in the original
  // body. Excerpts slice from `body`, so they show what the operator wrote.
  const scanText = elideMarkdownNonProse(body).toLowerCase();

  // Track matches by phrase (dedup; first occurrence wins for excerpt).
  const seenPhrases = new Map<string, PhraseMatch>();
  const addMatch = (phrase: string, idx: number): void => {
    if (seenPhrases.has(phrase)) return;
    const start = Math.max(0, idx - 50);
    const end = Math.min(body.length, idx + phrase.length + 50);
    const excerpt = body.slice(start, end).replace(/\s+/g, " ").trim();
    seenPhrases.set(phrase, { phrase, excerpt });
  };

  // Stage 1: STANDALONE phrases — fire on any occurrence.
  for (const phrase of STANDALONE_TRIGGER_PHRASES) {
    const idx = scanText.indexOf(phrase.toLowerCase());
    if (idx !== -1) addMatch(phrase, idx);
  }

  // Stage 2: PAIR-REQUIRED phrases — fire only when paired with a
  // PAIR_PARTNER in the same paragraph.
  const paragraphs = splitIntoParagraphs(scanText);
  const lowerPartners = PAIR_PARTNER_PHRASES.map((p) => p.toLowerCase());
  for (const { text: paragraphText, offset } of paragraphs) {
    const hasPartner = lowerPartners.some((partner) => paragraphText.includes(partner));
    if (!hasPartner) continue;
    for (const phrase of PAIR_REQUIRED_PHRASES) {
      const idxInParagraph = paragraphText.indexOf(phrase.toLowerCase());
      if (idxInParagraph !== -1) {
        addMatch(phrase, offset + idxInParagraph);
      }
    }
  }

  // Preserve declaration order: standalone first, then pair-required.
  const ordered: PhraseMatch[] = [];
  for (const phrase of [...STANDALONE_TRIGGER_PHRASES, ...PAIR_REQUIRED_PHRASES]) {
    const m = seenPhrases.get(phrase);
    if (m) ordered.push(m);
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// PR-number extraction
// ---------------------------------------------------------------------------

/**
 * The merge a `gh api PUT .../pulls/<N>/merge` command string asks for: the first one in it.
 *
 * Matches the same `/pulls/<N>/merge` pattern as block-subagent-bypass-merge.ts. Returns null if
 * no PR number is found (the merge command isn't the bypass-merge shape, or it uses an env-var
 * URL where the PR number isn't visible at parse time).
 *
 * `repo` is the `owner/repo` named in that same path, or null when it names none: gh's own
 * `{owner}/{repo}` placeholders and shell variables are not names, and the folder's repository
 * stands for them. Both values come from ONE match, so that in a chained command the number of
 * one call is never paired with the repository of another (mt#6007).
 */
export function extractMergeFromGhApiCommand(
  command: string
): { repo: string | null; prNumber: number } | null {
  const m = /(?:\brepos\/([\w.-]+)\/([\w.-]+))?\/pulls\/(\d+)\/merge\b/.exec(command);
  if (!m) return null;
  const prNumber = parseInt(m[3] as string, 10);
  if (!Number.isFinite(prNumber)) return null;
  return { repo: m[1] && m[2] ? `${m[1]}/${m[2]}` : null, prNumber };
}

/** The PR number of {@link extractMergeFromGhApiCommand}, or null. */
export function extractPrNumberFromGhApiCommand(command: string): number | null {
  return extractMergeFromGhApiCommand(command)?.prNumber ?? null;
}

// ---------------------------------------------------------------------------
// Override + audit
// ---------------------------------------------------------------------------

const OVERRIDE_ENV_VAR = "MINSKY_ACK_OOB_MERGE";

/**
 * True when the operator has explicitly acknowledged the out-of-band step.
 */
export function isOverrideSet(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[OVERRIDE_ENV_VAR] === "1";
}

/**
 * Emit an audit-log line for an override. Writes to stdout (visible in the
 * session transcript) so the override is recoverable from the session log.
 */
export function emitOverrideAuditLog(prNumber: number | null, matches: PhraseMatch[]): void {
  const ts = new Date().toISOString();
  const phrases = matches.map((m) => m.phrase).join(", ");
  const prRef = prNumber === null ? "(unknown PR)" : `PR #${prNumber}`;

  console.log(
    `[block-out-of-band-merge] OVERRIDE ${OVERRIDE_ENV_VAR}=1 — ${prRef} — phrases: [${phrases}] — ts: ${ts}`
  );
}

// ---------------------------------------------------------------------------
// Denial message construction
// ---------------------------------------------------------------------------

export function buildDenialReason(prNumber: number | null, matches: PhraseMatch[]): string {
  const prRef = prNumber === null ? "this PR" : `PR #${prNumber}`;
  const phraseList = matches.map((m) => `  - "${m.phrase}" — ...${m.excerpt}...`).join("\n");
  return (
    `${prRef}'s body documents a coupled out-of-band step. ` +
    `Confirm the step is completed (or pre-authorized) BEFORE merging.\n\n` +
    `Matched trigger phrases:\n${phraseList}\n\n` +
    `If the out-of-band step has been completed (or is intentionally deferred with ` +
    `acknowledgment), set ${OVERRIDE_ENV_VAR}=1 in your environment and retry. ` +
    `The override is audit-logged.\n\n` +
    `Originating incident: mt#1681 PR #1013 — Railway service-config flip never ` +
    `executed post-merge, leaving the next deploy in a failure state. ` +
    `Tracking task: mt#1695. ` +
    `Sibling planning-time gate: mt#1626.`
  );
}

// ---------------------------------------------------------------------------
// Repo-derivation failure warning (mt#2617 R1 BLOCKING #1)
// ---------------------------------------------------------------------------

/**
 * Build the stderr warning emitted when `deriveRepoFromGit` cannot resolve
 * an owner/repo slug (misconfigured remote, missing `origin`, transient git
 * failure). Pre-mt#2617, this hook never attempted repo derivation at all
 * (it hardcoded `edobry/minsky`), so there was no equivalent failure path.
 * Post-mt#2617, a silent `process.exit(0)` here would fail-open WITHOUT the
 * audit signal every other fail-open path in this hook provides — this
 * function is the fix: same "WARNING: ... — gate did not run" shape as the
 * transport-error fail-open paths below, so the operator sees the gate
 * skipped instead of assuming it ran and passed.
 */
export function buildRepoDerivationFailureWarning(cwd: string): string {
  return (
    `[block-out-of-band-merge] WARNING: could not derive owner/repo from git remote ` +
    `(cwd: ${cwd}) — gate did not run.`
  );
}

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The decision, once the PR body is in hand
// ---------------------------------------------------------------------------

export type OutOfBandMergeDecision =
  | { decision: "allow"; why: "no-trigger-phrases" }
  | { decision: "allow"; why: "override"; matches: PhraseMatch[] }
  | { decision: "deny"; matches: PhraseMatch[]; reason: string };

/**
 * Everything the gate decides AFTER the PR body has been fetched: scan for the
 * trigger phrases, honour the operator override, and compose the denial. Pure
 * — the env is a parameter and nothing here fetches or writes. The entry point
 * below calls this once it has `body`; the guard's canary (mt#5080) calls it
 * with a body that documents a coupled step and observes the deny. The fetch
 * and repo-derivation paths above it are the fail-open plumbing this
 * deliberately excludes.
 */
export function decideOutOfBandMerge(
  prNumber: number | null,
  body: string,
  env: NodeJS.ProcessEnv = process.env
): OutOfBandMergeDecision {
  const matches = scanForTriggerPhrases(body);
  if (matches.length === 0) {
    return { decision: "allow", why: "no-trigger-phrases" };
  }
  if (isOverrideSet(env)) {
    return { decision: "allow", why: "override", matches };
  }
  return { decision: "deny", matches, reason: buildDenialReason(prNumber, matches) };
}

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
  const toolName = input.tool_name;
  const ghTimeoutMs = deriveGhTimeoutMs();

  // mt#3355: this gate used to read `tool_input.task` alone and pass `""` downstream.
  // `resolvePrBodyFromTask` returns `null` on an empty task, and the `null` case below is
  // treated as "no PR exists for this branch — legitimate, allow silently" — so a
  // `sessionId`-invoked merge bypassed this gate through a path indistinguishable from a
  // genuine no-PR result. Resolve first, and WARN when nothing resolves.
  const target =
    toolName === "mcp__minsky__session_pr_merge" ? resolveMergeGateTaskId(input) : null;
  if (target) {
    fireLogContext.taskResolutionSource = target.source;
    // Before the repository: an unreadable `origin` ends in `allow` below, and must not
    // swallow the refusal.
    if (target.taskId === null) {
      const { decision, output } = unresolvedMergeOutcome(GUARD_NAME, target);
      writeOutput(output);
      // mt#3920: UNSET, deliberately — no pull request resolved, so the gate never ran its
      // check. Neither a clean decision nor a crash: nothing broke, there was simply
      // nothing to check against.
      recordAndExit(decision);
    }
  }
  const repoDir = target ? target.repoDir : input.cwd;

  // A `gh api` merge can name a repository other than the one the shell stands in, and that
  // is the one it merges into (mt#6007).
  const command = target ? "" : ((input.tool_input.command as string | undefined) ?? "");

  // mt#2617: otherwise derive owner/repo from the git remote instead of hardcoding
  // "edobry/minsky" (consistent with the other three merge gates — no gh
  // call was ever attempted before repo resolution, so this adds no calls).
  const named = extractMergeFromGhApiCommand(command);

  // A terminal or `Monitor` command names its repository itself or has none: the harness's
  // folder may belong to another one, whose pull request body says nothing about this merge.
  if (!target && ignoresHarnessFolder(toolName) && !named?.repo) {
    if (named === null || findGhApiPutMergeSegment(command) === null) recordAndExit("allow");
    if (isOverrideSet(process.env)) {
      console.error(`[block-out-of-band-merge] OVERRIDE: ${OVERRIDE_ENV_VAR}, no repository named`);
      recordAndExit("allow", {
        overrideEnvVar: OVERRIDE_ENV_VAR,
        overrideClassification: classifyOverride(OVERRIDE_ENV_VAR),
      });
    }
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "[block-out-of-band-merge] This merge command names no repository, and the folder it " +
          "runs in is not known, so the pull request body cannot be read. Write the path as " +
          `repos/<owner>/<repo>/pulls/<number>/merge. Override: ${OVERRIDE_ENV_VAR}=1.`,
      },
    });
    recordAndExit("deny", undefined, "decided");
  }

  const repo = named?.repo ?? deriveRepoFromGit(repoDir);
  if (!repo) {
    // mt#2617 R1 BLOCKING #1: fail-open WITH an audit signal, matching the
    // transport-error fail-open paths below, instead of a silent exit.
    console.error(buildRepoDerivationFailureWarning(repoDir));
    // mt#3920: `crashed`, not `decided` — the gate did not run. An `allow` here is a
    // fail-open, and counting it as clean-run evidence would let guard-health report a
    // guard that cannot resolve its own repo as recovered.
    recordAndExit("allow", undefined, "crashed");
  }

  // Single gh call per invocation (unchanged from PR #1020 R1 BLOCKING #1
  // fix — mt#2617 only moves the fetch into the shared ./pr-context module).
  // The two tool surfaces fetch differently:
  //   - session_pr_merge: combined `gh pr list --json number,body` — one call
  //   - bash bypass: extract PR number from URL (no gh call) + `gh pr view` — one call
  let prNumber: number | null = null;
  let body: string | null = null;

  if (target) {
    const resolved = resolvePrBodyFromTask(repo, target.taskId, {
      headBranch: target.headBranch,
      cwd: repoDir,
      timeout: ghTimeoutMs,
    });
    // null = no PR exists for branch (legitimate; allow silently)
    // mt#3920: UNSET — the scan never ran, so this allow is not clean-run evidence.
    if (resolved === null) recordAndExit("allow");
    if (!resolved.ok) {
      // Fail-open: emit a warning to stderr (the conventional channel for
      // operator warnings; matches check-branch-fresh.ts) so the operator
      // sees that the gate could not run, then allow the merge.
      console.error(
        `[block-out-of-band-merge] WARNING: could not fetch PR body — gate did not run. ` +
          `Reason: ${resolved.error}`
      );
      // mt#3920: the message says it — "gate did not run". Fail-open, so `crashed`.
      recordAndExit("allow", undefined, "crashed");
    }
    prNumber = resolved.prNumber;
    body = resolved.body;
  } else if (runsShellCommand(toolName)) {
    const extractedPrNumber = named?.prNumber ?? null;
    // If no PR-merge endpoint in the command, this isn't a merge — allow silently.
    if (extractedPrNumber === null) recordAndExit("allow");
    const resolved = fetchPrBody(repo, extractedPrNumber, { cwd: input.cwd, timeout: ghTimeoutMs });
    if (!resolved.ok) {
      console.error(
        `[block-out-of-band-merge] WARNING: could not fetch PR body — gate did not run. ` +
          `Reason: ${resolved.error}`
      );
      // mt#3920: same fail-open as the sibling branch above — `crashed`.
      recordAndExit("allow", undefined, "crashed");
    }
    prNumber = extractedPrNumber;
    body = resolved.body;
  } else {
    // Hook ran on an unrelated tool — allow.
    recordAndExit("allow");
  }

  if (prNumber === null || body === null) {
    // Unreachable in practice (every path above either sets both or exits) —
    // this satisfies TS control-flow narrowing below without a non-null
    // assertion.
    recordAndExit("allow");
  }

  const decision = decideOutOfBandMerge(prNumber, body, process.env);

  // `recordAndExit` is typed `never` — it writes the fire-log row and exits the
  // process — so each branch below is terminal; the if/else makes that legible
  // without knowing the type (PR #3739 R1).
  if (decision.decision === "allow") {
    if (decision.why === "override") {
      emitOverrideAuditLog(prNumber, decision.matches);
      recordAndExit("allow", {
        overrideEnvVar: OVERRIDE_ENV_VAR,
        overrideClassification: classifyOverride(OVERRIDE_ENV_VAR),
      });
    } else {
      // No coupled-step language in PR body — allow.
      // mt#3920: the fetch succeeded and the scan ran — a clean bill of health is a
      // verdict on real data, so this is clean-run evidence (unlike the no-PR /
      // not-a-merge exits above, where the scan never ran).
      recordAndExit("allow", undefined, "decided");
    }
  }

  // Block the merge with a structured message.
  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  });
  recordAndExit("deny", undefined, "decided");
}
