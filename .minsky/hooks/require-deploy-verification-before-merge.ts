#!/usr/bin/env bun
// PreToolUse hook (mt#2353): block session_pr_merge when a PR touches a DEPLOY
// SURFACE (infra-as-code / per-service deploy+build config / deploy workflows)
// but the PR body has no `Deploy verification:` section committing to post-merge
// deploy-health verification.
//
// Why: the mt#1459 "Execution evidence:" gate fires ONLY when a PR adds test
// files. A PR that changes DEPLOYED BEHAVIOR but adds no tests (config-as-code,
// Dockerfile, railway.json, deploy workflow) skips it entirely. mt#2345
// (2026-06-08) merged infra/index.ts + services/reviewer/railway.json, applied
// them to prod, and was reported DONE on `pulumi up` exit-0 while the reviewer
// service crash-looped for ~30 min. This gate closes that hole at the merge
// boundary.
//
// Architectural note: DONE is set ATOMICALLY at merge (applyPostMergeStateSync),
// and the deploy happens AFTER merge — so this gate cannot require deploy-SUCCESS
// EVIDENCE pre-merge (the deploy doesn't exist yet). It requires a `Deploy
// verification:` PLAN/commitment in the PR body; the sibling PostToolUse hook
// (deploy-verification-after-merge.ts) then injects the MANDATORY post-merge
// reminder to actually run it. Together they are the deploy-surface analog of the
// mt#1459 gate + drive-pr-to-convergence pair.
//
// Escape hatches:
//   1. PR title contains `[no-deploy-impact]` — the surface match is a false
//      positive (e.g. a comment-only edit to a deploy-config file). Allows with a
//      warning.
//   2. PR body contains a `Deploy verification:` section — the commitment.
//   3. MINSKY_SKIP_DEPLOY_VERIFY=1 — operator override, audit-logged.
//
// @see mt#2353 — this hook
// @see mt#1459 / require-execution-evidence-before-merge.ts — sibling gate (test-file surface)
// @see deploy-verification-after-merge.ts — sibling PostToolUse post-merge reminder
//
// Gap A extension (mt#2545): a SECOND, independent condition added to this same
// hook — a BUILD-SURFACE PR (cockpit-tray/src-tauri/**, the LOCAL-APP deploy
// surface from packages/domain/src/deployment/deploy-surface.ts) whose body
// asserts altitude-4 usability ("you can use it now" / "ready to use" / "it's
// live") WITHOUT an explicit rebuild + reinstall acknowledgment is HARD-BLOCKED.
// Per claim-confidence.mdc's Axis A (delivery state): a Build/install-class
// deliverable has `deployed < usable` with NO agent-observable transition into
// `usable` — the tray's own Rust binary is not auto-rebuilt, so a merged change
// stays invisible until the principal rebuilds + reinstalls (mt#2528 incident).
// This condition is independent of the Railway deploy-verification check above
// (different surface, different override var) but shares this hook's PR-body
// fetch, parsing conventions, and override plumbing rather than standing up a
// parallel hook. See `checkUsabilityClaim` below.
// @see mt#2923 — sibling chat-seam injection (same surface detection, different
//   enforcement point: chat-prose vs this PR-body pre-merge gate)

import { readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import {
  deriveRepoFromGit,
  fetchPrContext,
  formatContextFailureWarnings,
  retryUnansweredLookup,
  retryUnreadFiles,
  secondAskLimitMs,
} from "./pr-context";
import type { PrFile } from "./pr-context";
import { findDeploySurfaceFiles, findLocalAppDeploySurfaceFiles } from "./deploy-surface-detector";
import { classifyAndRecordMergeDeploySurface } from "../../packages/domain/src/deployment/merge-deploy-surface-record";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";
import type { MergeGateFireLogContext } from "./merge-gate-fire-log";
import { resolveMergeGateTaskId, unresolvedMergeOutcome } from "./merge-gate-task-resolution";
import { classifyOverride } from "./fire-log";
import { computeFenceInternalLines } from "./markdown-sections";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "require-deploy-verification-before-merge";

// ---------------------------------------------------------------------------
// Override env var (single source of truth — also registered in HOOK_ONLY_ENV_VARS)
// ---------------------------------------------------------------------------

/** Operator override: skip the deploy-verification gate. Audit-logged when set. */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_DEPLOY_VERIFY";

/** True when the override env var is set to a truthy value (1/true/yes). */
export function isOverrideSet(): boolean {
  const v = process.env[OVERRIDE_ENV_VAR];
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Operator override for the Gap A usability-claim gate ONLY (mt#2545) — separate
 * from {@link OVERRIDE_ENV_VAR} so an operator can skip just the build-surface
 * usability-claim block without also disabling the Railway deploy-verification
 * check above (and vice versa). Audit-logged when set.
 */
export const USABILITY_CLAIM_OVERRIDE_ENV_VAR = "MINSKY_SKIP_USABILITY_CLAIM_CHECK";

/** True when {@link USABILITY_CLAIM_OVERRIDE_ENV_VAR} is set to a truthy value (1/true/yes). */
export function isUsabilityClaimOverrideSet(): boolean {
  const v = process.env[USABILITY_CLAIM_OVERRIDE_ENV_VAR];
  return v === "1" || v === "true" || v === "yes";
}

// ---------------------------------------------------------------------------
// PR body / title parsing
// ---------------------------------------------------------------------------

/**
 * Markdown marker for the deploy-verification commitment section (mt#2648 —
 * same accepted-forms class as the sibling `hasExecutionEvidence` marker in
 * `require-execution-evidence-before-merge.ts`). Accepts, case-insensitive:
 *   A. A Markdown heading (any level 1-6) + "deploy verification" with an
 *      OPTIONAL trailing colon — e.g. "## Deploy verification",
 *      "### Deploy verification:".
 *   B. A plain label line — "deploy verification:" with a REQUIRED colon (no
 *      heading marker) — keeping the colon required here preserves the
 *      original true-negative behavior for bare prose mentions.
 * `m`+`i` flags. Group 1 (heading hashes, form A only) is unused downstream;
 * group 2 captures trailing inline content for the inline-content check.
 */
// Up to 3 leading spaces before a heading marker, per CommonMark (spaces
// only — not \s, which would let the match skip across blank lines).
const DEPLOY_VERIFICATION_MARKER =
  /^(?: {0,3}(#{1,6})\s+deploy verification\s*:?|deploy verification\s*:)\s*(.*)$/im;

/** The same literal tag is a title bypass or a claim in the PR body. */
const NO_DEPLOY_IMPACT_TAG = /\[no-deploy-impact\]/i;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

// The pinned bun-types 1.2.12 predates Bun 1.5's built-in Markdown renderer.
type MarkdownRenderer = {
  render(
    source: string,
    callbacks: Record<"code" | "codespan" | "link", (text: string) => string>
  ): string;
};

/** Read the claim anywhere outside code, even when another section commits to a check. */
function bodyClaimsNoDeployImpact(body: string): boolean {
  if (!NO_DEPLOY_IMPACT_TAG.test(body)) return false;

  // Let Markdown pair delimiters before removing comments. An example containing
  // `<!--` must not hide the prose after its closing fence or inline span.
  const { markdown } = Bun as typeof Bun & { markdown: MarkdownRenderer };
  const prose = markdown.render(body, {
    code: () => " ",
    codespan: () => " ",
    // Keep the brackets when Markdown reads the tag as a link label.
    link: (label) => `[${label}]`,
  });
  return NO_DEPLOY_IMPACT_TAG.test(prose.replace(HTML_COMMENT, ""));
}

/**
 * Put-off language (mt#2353 Recurrence 3): "deferred to §10", "will verify
 * later", "not yet deployed", "to be verified". A `Deploy verification:` section
 * that only says this is NOT a commitment. Since mt#5869 these words do not
 * refuse a section by themselves: a section that uses them must also name a
 * concrete check in a sentence without them (see {@link isConcreteCheck}). Runs
 * only against the matched section's own text, never the rest of the PR body.
 */
const DEFERRAL_PATTERN =
  /\b(?:defer(?:red|ring|s)?|will\s+verify(?:\s+it)?\s+later|verify(?:\s+it)?\s+later|not[\s-]?yet[\s-]?deployed|to\s+be\s+verified|pending\s+deploy(?:ment)?|verify\s+post-?merge)\b/i;

/**
 * Clauses that DISCLAIM deferral — elided before {@link DEFERRAL_PATTERN} runs.
 *
 * `DEFERRAL_PATTERN` matches the bare word `defer` with no notion of polarity,
 * so a section that COMMITS to the verification was rejected whenever it said
 * what it would NOT do. That is how a careful author writes the commitment,
 * because this guard's own deny message says "a tool/auth flake is a BLOCKER …
 * NOT a license to defer" — an author echoing that framing wrote the exact
 * sentence the gate refuses. Four merges were blocked that way across two
 * sessions (PR #2916 twice, and the mt#4022 session twice, mem#981) before
 * anyone read the pattern.
 *
 * Elision rather than a smarter single regex, following
 * `block-out-of-band-merge.ts`'s `elideMarkdownNonProse` (the shipped pattern
 * ADR-024 rung 1 generalizes): remove the spans that cannot be evidence of a
 * punt, then run the unchanged reject-list on the residual. That keeps the
 * reject-list readable and makes the negation handling independently testable.
 *
 * Bounded to at most three words between the negator and the verb, so it
 * cannot swallow a whole sentence and launder a real deferral sitting later in
 * it. "deferred to §10 because not-yet-deployed" is untouched by this pattern —
 * its `deferred` has no negator before it — and stays rejected.
 */
const NEGATED_DEFERRAL_PATTERN =
  /\b(?:not|never|no|rather\s+than|instead\s+of|won'?t|will\s+not|cannot|can'?t|isn'?t|is\s+not)\s+(?:\w+[\s-]+){0,3}?defer(?:red|ring|s|ral)?\b/gi;

/**
 * The deny message's own guidance sentence, exported so the test suite can
 * assert the gate ACCEPTS the phrasing the gate RECOMMENDS.
 *
 * Kept as one constant rather than inline prose because the two must not drift:
 * a message that steers authors into the trip-wire is what turned a narrow
 * pattern bug into four blocked merges (mem#719 — a detector whose correct
 * output gets dismissed has lost the thing it exists for).
 */
export const FLAKE_IS_A_BLOCKER_GUIDANCE =
  "A tool/auth flake is a BLOCKER (reconnect /mcp and retry), NOT a license to defer; " +
  '"applied" / "pulumi up exit-0" is the ACTION, not the OUTCOME.';

/**
 * Blank out disclaimed-deferral spans so the reject-list sees only ASSERTED
 * deferral. Exported for the test suite, which pins both directions.
 *
 * Replaces with a space rather than the empty string so two words either side
 * of an elided span cannot fuse into a third that then matches something else.
 */
export function elideNegatedDeferrals(content: string): string {
  return content.replace(NEGATED_DEFERRAL_PATTERN, " ");
}

/**
 * The marker the execution-evidence gate asks for when an acceptance test or
 * criterion can only run after the merge, e.g. `[at3-deferred: mt#12]`. It
 * contains the word "deferred" but is a reference, so it is removed before the
 * section is read (mt#5869). It is never itself a commitment.
 */
const TRACKED_DEFERRAL_MARKER = /\[[a-z0-9-]+-deferred:\s*mt#\d+\]/gi;

// The three parts of a concrete check, and what disqualifies a sentence. These
// apply ONLY to a section that uses put-off words or the marker above, and are
// narrow on purpose: a wrong refusal costs a body edit, a wrong pass merges.
const CHECK_TARGET =
  /deployment[_ ](?:wait-for-latest|status|logs)|verify-deploy|\/health\b|\/\.well-known\/|https?:\/\/|\bhealth\s+(?:endpoint|body|check)|\bchecks?\s+health\b|\bbuild\s+identity\b|\bdeploy(?:s|ments?)?\b[^.]{0,80}\bmerge\s+(?:commit|time)\b/i;
const CHECK_ACTION =
  /\b(?:run|runs|ran|check|checks|confirm|confirms|confirmed|verify|verifies|wait|waits|read|reads|call|calls|assert|asserts|asserting|require|requires|after\s+(?:the\s+)?merge)\b/i;
const NOT_A_COMMITMENT =
  /\b(?:not|no|never|none|nothing|nobody|without|unable|cannot|won'?t|can'?t|isn'?t|aren'?t|wasn'?t|don'?t|doesn'?t|didn'?t|may|might|could|should|maybe|possibly|optional(?:ly)?|if\s+possible|time\s+permitting|later|eventually|some\s?(?:time|point)|follow[\s-]?up|tbd|todo|(?:another|separate)\s+(?:pr|task))\b/i;

/**
 * What opens a list item or a table row: a bullet, a number or letters with `.` or `)`, a
 * checkbox, `|`. Bold numbers count too. A form this misses is read as a paragraph, and of
 * those only the first one below a line belongs to it.
 */
const ITEM_START = /^\s*(?:\*\*)?(?:[-*+•]|\(?(?:\d+|[a-z]|[ivx]+)[.)]|\[[ x]\]|\|)(?:\*\*)?\s/i;

/** A dash opens an item only after a blank line; otherwise it is a sentence that wrapped. */
const DASH_START = /^\s*[–—]\s/;

/**
 * What puts off the list below a line. Narrower than the words that disqualify a sentence:
 * "After merge (not before):" and "What cannot run before the merge:" introduce a real plan.
 */
const PUTS_OFF_WHAT_FOLLOWS =
  /\bdefer(?:red|ring|s)?\b|\bverif(?:y|ied)(?:\s+it)?\s+later\b|\bto\s+be\s+verified\b|\b(?:another|separate|follow[\s-]?up)\s+(?:pr|task)\b|\b(?:will\s+not|won'?t)\s+(?:be\s+)?(?:do|done|run|check|checked|verify|verified|confirm|confirmed)\b/i;

/**
 * A put-off sentence with no subject of its own: "Deferred to mt#1.", "The verification is
 * deferred." It can only mean what stands below it, so it needs no colon. "Acceptance test 3 is
 * deferred to mt#1." speaks of something else and does not match.
 */
const PUT_OFF_LABEL =
  /^\W*(?:(?:the|this|these|all|both|following|deploy(?:ment)?|post-?merge|live|verification|checks?|steps?|it|everything|is|are|was|were|will|be|still)\s+)*(?:deferred|verif(?:y|ied)(?:\s+it)?\s+later|to\s+be\s+verified)(?=\W*$|\s*[(.!]|[\s,;–—]+(?:to|until|till|for|because|since|as|in|on|at|with|when|once|per|see|by|after)\b)/i;

/** Only `.`, `!` and `?` end a sentence, so "Deferred: run X" stays one. */
const SENTENCE_BREAK = /(?<![\s(](?:e\.g|i\.e|cf|vs)\.)(?<=[.!?])\s+(?=[A-Z0-9[`(*])/;

/** A paragraph, a list item or a table row, with its wrapped lines joined. */
interface Block {
  text: string;
  isItem: boolean;
  indent: number;
}

/** The first line is what follows the section's marker, so a dash there opens no list. */
function blocksOf(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  for (const [index, line] of lines.entries()) {
    const text = line.trim().replace(/\s+/g, " ");
    const isItem = index > 0 && (ITEM_START.test(line) || (!current && DASH_START.test(line)));
    if (text === "") {
      current = undefined;
    } else if (current && !isItem) {
      current.text += ` ${text}`;
    } else {
      current = { text, isItem, indent: line.search(/\S/) };
      blocks.push(current);
    }
  }
  return blocks;
}

/** One sentence, and the text of the lines that introduce the block it stands in. */
interface Statement {
  sentence: string;
  leadIn: string;
}

/**
 * Split a section into sentences and note what introduces each one (mt#6067).
 *
 * "Deferred to mt#1:" above a list puts every item off, the same as on one line.
 * The last sentence of a block introduces what follows:
 *   - with a colon: the list below it, or the one paragraph below it;
 *   - as a {@link PUT_OFF_LABEL}: the list below it;
 *   - in a list item: always the list nested under it, and without a colon only that,
 *     because the next item is no part of it.
 * A list ends at the first block that is indented less, or at a paragraph that
 * is not indented under it.
 */
function statementsOf(lines: string[]): Statement[] {
  const statements: Statement[] = [];
  let lists: { leadIn: string; indent: number }[] = [];
  let open: (Block & { colon: boolean }) | undefined;
  for (const block of blocksOf(lines)) {
    lists = lists.filter((list) => block.indent >= list.indent + (block.isItem ? 0 : 1));
    let above = "";
    if (open && block.isItem) {
      const nested = open.isItem && block.indent > open.indent;
      const below = block.indent >= open.indent;
      const labels = !open.isItem && PUT_OFF_LABEL.test(open.text);
      if (nested || (below && (open.colon || labels))) {
        lists.push({ leadIn: open.text, indent: block.indent });
      }
    } else if (open?.colon) {
      above = open.text;
    }
    const leadIn = [...lists.map((list) => list.leadIn), above].join(" ");
    const sentences = block.text.split(SENTENCE_BREAK);
    for (const sentence of sentences) statements.push({ sentence, leadIn });

    const last = sentences[sentences.length - 1] ?? "";
    const colon = /:(?:[*_]|<[^>]*>)*$/.test(last);
    open = { ...block, text: `${above} ${last}`.trim(), colon };
  }
  return statements;
}

/**
 * True when one sentence names what will be checked and does not put it off, and
 * the line that introduces it does not either. The introducing line can only
 * disqualify: the target and the action must stand in the sentence itself.
 */
function isConcreteCheck({ sentence, leadIn }: Statement): boolean {
  const read = (text: string) => elideNegatedDeferrals(text.replace(TRACKED_DEFERRAL_MARKER, " "));
  const text = read(sentence);
  return (
    CHECK_TARGET.test(text) &&
    CHECK_ACTION.test(text) &&
    !DEFERRAL_PATTERN.test(text) &&
    !NOT_A_COMMITMENT.test(text) &&
    !PUTS_OFF_WHAT_FOLLOWS.test(read(leadIn))
  );
}

/**
 * The put-off words in one section, or `[]` when the section satisfies the gate.
 * `outsideFences` is the section without fenced lines: a fenced command may be a
 * quoted example, so it never counts as the concrete check.
 */
function putOffWords(content: string, outsideFences: string[]): string[] {
  const markers = content.match(TRACKED_DEFERRAL_MARKER) ?? [];
  const rest = elideNegatedDeferrals(content.replace(TRACKED_DEFERRAL_MARKER, " "));
  const words = rest.match(new RegExp(DEFERRAL_PATTERN.source, "gi")) ?? [];
  if (words.length === 0 && markers.length === 0) return [];
  if (statementsOf(outsideFences).some(isConcreteCheck)) return [];
  return words.length > 0 ? words : markers;
}

export interface DeployVerificationSection {
  /** `missing`: no section with content. `put-off`: found, refused for wording. */
  status: "committed" | "missing" | "put-off" | "claims-no-impact";
  /** The words that caused a `put-off` status, verbatim and without repeats. */
  putOffWords: string[];
}

/** True when {@link assessDeployVerification} finds a committing section. */
export function hasDeployVerification(prBody: string): boolean {
  return assessDeployVerification(prBody).status === "committed";
}

/**
 * Judge the PR body's `Deploy verification:` block(s): non-empty
 * content following the marker. Mirrors the mt#1459 `hasExecutionEvidence`
 * discipline: HTML comments stripped first; a `No Deploy verification:` negation
 * does NOT qualify; content must follow the heading (inline or on subsequent
 * lines before the next heading).
 */
export function assessDeployVerification(prBody: string): DeployVerificationSection {
  if (bodyClaimsNoDeployImpact(prBody)) {
    return { status: "claims-no-impact", putOffWords: [] };
  }
  const refused = new Set<string>();
  const lines = prBody.replace(HTML_COMMENT, "").split("\n");
  // Fence-aware (mt#3530). Same defect as `hasExecutionEvidence` had, found by
  // sweeping the family rather than reported: a `Deploy verification:` marker whose
  // only occurrence is inside a code fence is a QUOTED EXAMPLE, and it satisfied this
  // blocking gate. The doc comment above already says this function "mirrors the
  // mt#1459 hasExecutionEvidence discipline" — the accepted-forms half was mirrored,
  // the fence half was not, which is how the gap reached a second gate with nobody
  // deciding it should.
  //
  // Blast radius measured before flipping: 0 verdict changes across the 100 most
  // recently merged PRs. Fenced content BENEATH a real marker still counts.
  const fenceInternal = computeFenceInternalLines(lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || fenceInternal[i]) continue;
    const match = line.match(DEPLOY_VERIFICATION_MARKER);
    if (!match) continue;

    // Negation guard: "No Deploy verification:" / "## No Deploy verification:".
    const beforeMarker = line.slice(0, line.toLowerCase().indexOf("deploy")).toLowerCase();
    if (/\bno\b/.test(beforeMarker)) continue;

    // Collect this section's content: inline (heading line) + following lines
    // until the next heading or EOF.
    const parts: string[] = [];
    const inlineContent = (match[2] ?? "").trim();
    if (inlineContent.length > 0) parts.push(inlineContent);
    const outsideFences: string[] = [inlineContent];
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (nextLine === undefined) break;
      // Only a REAL heading ends the section (PR #2533 R1) — a `#` comment inside a
      // pasted transcript is content, not a boundary. Same fix as the sibling
      // execution-evidence gate; without it, fenced deploy output containing a
      // heading-like line truncates the scan and produces a false negative.
      if (!fenceInternal[j] && /^ {0,3}#{1,6}\s/.test(nextLine)) break;
      if (nextLine.trim().length > 0) parts.push(nextLine.trim());
      outsideFences.push(fenceInternal[j] ? "" : nextLine);
    }
    const content = parts.join(" ").trim();
    if (content.length === 0) continue; // empty section — keep looking

    // Deferral-text-is-not-evidence (mt#2353 Recurrence 3): a section that only
    // puts the check off does NOT satisfy the gate. Keep scanning in case a
    // later, genuine section exists. Disclaimers such as "not a license to
    // defer" are elided first (mt#4041).
    const words = putOffWords(content, outsideFences);
    if (words.length === 0) return { status: "committed", putOffWords: [] };
    for (const word of words) refused.add(word);
  }
  return refused.size > 0
    ? { status: "put-off", putOffWords: [...refused] }
    : { status: "missing", putOffWords: [] };
}

/** True when the PR title carries the `[no-deploy-impact]` bypass tag. */
export function hasNoDeployImpactTag(prTitle: string): boolean {
  return NO_DEPLOY_IMPACT_TAG.test(prTitle);
}

// ---------------------------------------------------------------------------
// Core check (pure / injectable)
// ---------------------------------------------------------------------------

export interface DeployVerificationCheckResult {
  blocked: boolean;
  reason?: string;
  deploySurfaceFiles: string[];
  bypassDetected: boolean;
  warnings: string[];
}

/**
 * Run the deploy-verification check given PR files + metadata. Pure core of the
 * hook — injectable for unit tests.
 */
export function checkDeployVerification(
  prFiles: PrFile[],
  prTitle: string,
  prBody: string
): DeployVerificationCheckResult {
  const warnings: string[] = [];
  const deploySurfaceFiles = findDeploySurfaceFiles(prFiles);

  // No deploy surface touched → hook is silent.
  if (deploySurfaceFiles.length === 0) {
    return { blocked: false, deploySurfaceFiles: [], bypassDetected: false, warnings };
  }

  // Title bypass for false-positive surface matches.
  if (hasNoDeployImpactTag(prTitle)) {
    warnings.push(
      `[no-deploy-impact] bypass: merge proceeding without a \`Deploy verification:\` ` +
        `section for ${deploySurfaceFiles.length} deploy-surface file(s). Confirm the ` +
        `change truly has no deploy impact.`
    );
    return { blocked: false, deploySurfaceFiles, bypassDetected: true, warnings };
  }

  // Commitment present → allow.
  const section = assessDeployVerification(prBody);
  if (section.status === "committed") {
    return { blocked: false, deploySurfaceFiles, bypassDetected: false, warnings };
  }

  if (section.status === "claims-no-impact") {
    // The detector returns current filenames. A rename may match only its old path.
    const matches = new Set(deploySurfaceFiles);
    const paths = prFiles
      .filter((file) => matches.has(file.filename))
      .map(({ filename, previous_filename: from }) =>
        from ? `  - ${from} → ${filename}` : `  - ${filename}`
      )
      .join("\n");
    const reason =
      `Merge blocked. The PR body claims [no-deploy-impact], but these files affect deployment.\n` +
      `${paths}\n\nRemove the claim and include a \`Deploy verification:\` commitment. ` +
      `Use backticks or a code fence when discussing the tag.`;
    return { blocked: true, reason, deploySurfaceFiles, bypassDetected: false, warnings };
  }

  // No commitment, no bypass → block. Say which of the two cases it is: an
  // author told "no section" about a section they can see cannot fix it.
  const fileList = deploySurfaceFiles.map((f) => `  - ${f}`).join("\n");
  const putOff = section.status === "put-off";
  const quoted = section.putOffWords
    .slice(0, 5)
    .map((w) => `"${w}"`)
    .join(", ");
  const finding = putOff
    ? `the PR body's deploy-verification section was found and refused: it puts the check ` +
      `off (${quoted}) and no sentence in it names a concrete check.\n\n` +
      `A concrete check is one sentence that says what is done (run, check, confirm, wait, or ` +
      `"after merge") to what (\`deployment_wait-for-latest\`, \`/health\`, a URL, the build ` +
      `identity, or the deployment of the merge commit), with no put-off word, negation, or ` +
      `"may"/"should"/"later" in it, and not under a line that puts it off ("Deferred to mt#1:" ` +
      `above a list covers every item). A tracked \`[<id>-deferred: mt#<number>]\` marker is ` +
      `allowed beside that sentence but does not replace it.`
    : `the PR body has no deploy-verification section.\n\n` +
      `Accepted marker forms (case-insensitive): \`Deploy verification:\` (plain label, colon ` +
      `required) OR a Markdown heading of any level with an optional trailing colon ` +
      `(e.g. \`## Deploy verification\`, \`### Deploy verification:\`).`;
  const remedy = putOff
    ? `Add to the section a sentence committing to run`
    : `Add a \`Deploy verification\` section (any accepted form above) to the PR body committing to run`;
  const reason =
    `Merge blocked: PR touches ${deploySurfaceFiles.length} deploy-surface file(s) but ` +
    `${finding}\n\n` +
    `Deploy-surface files:\n${fileList}\n\n` +
    `Deploy/infra changes can break the post-merge deploy (Dockerfile breakage, ` +
    `config-as-code resolution error, crash on start) in ways no pre-merge check catches ` +
    `(mt#2345). DONE is set AT merge, so you MUST verify the post-merge deploy yourself.\n\n` +
    `To unblock, choose one of:\n` +
    `  1. ${remedy} ` +
    `\`mcp__minsky__deployment_wait-for-latest\` → SUCCESS (and confirm the runtime started) ` +
    `AFTER merge. ${FLAKE_IS_A_BLOCKER_GUIDANCE} ` +
    `(use \`mcp__minsky__session_pr_edit\` to update the body.)\n` +
    `  2. If this change truly has no deploy impact (e.g. a comment-only edit), prefix the PR ` +
    `title with \`[no-deploy-impact]\`.\n` +
    `  3. Operator override: set \`${OVERRIDE_ENV_VAR}=1\` (audit-logged).`;

  return { blocked: true, reason, deploySurfaceFiles, bypassDetected: false, warnings };
}

// ---------------------------------------------------------------------------
// Gap A: build-surface usability-claim check (mt#2545)
// ---------------------------------------------------------------------------

/**
 * Altitude-4 usability-claim patterns: PR-body language asserting the merged
 * change is immediately usable by the principal — claim-confidence.mdc's
 * `usable` delivery state. Deliberately narrow (a handful of high-precision
 * phrasings) rather than a broad "sounds positive" scan — bare verbs like
 * "test it" / "use it" are deliberately EXCLUDED on their own (too generic;
 * "you should test it before merging" is a caveat, not a usability claim).
 * Phrasing anchored to the canonical mt#2545 examples ("you can use it now" /
 * "ready to use" / "it's live" / "go ahead and test") and aligned with the
 * sibling chat-seam detector's `USABILITY_CLAIM_PATTERNS`
 * (`.minsky/hooks/build-claim-injection-detector.ts`, mt#2923) for vocabulary
 * consistency across the two enforcement surfaces. Case-insensitive.
 */
export const USABILITY_CLAIM_PATTERNS: readonly RegExp[] = [
  // "you can use it now" / "you can now use it" / "you can use it"
  /\byou\s+can\s+(?:now\s+)?use\s+it(?:\s+now)?\b/i,
  // "ready to use" / "ready for use"
  /\bready\s+(?:to\s+use|for\s+use)\b/i,
  // "it's live" / "it is live"
  /\bit(?:'s|\s+is)\s+live\b/i,
  // "go ahead and test" (mt#2923 canonical phrasing) / "go ahead and use it"
  /\bgo\s+ahead\s+and\s+(?:test\b|use\s+it\b)/i,
  // "usable now"
  /\busable\s+now\b/i,
  // "feel free to use it" / "feel free to try it"
  /\bfeel\s+free\s+to\s+(?:use|try)\s+it\b/i,
];

/**
 * Negation words that void a usability claim when they appear ANYWHERE in the
 * lookback window immediately preceding a claim match (mt#2545 R1 fix). The
 * prior implementation required the negation word to be the LITERAL,
 * whitespace-only-separated prefix on the SAME LINE — which missed "not YET
 * ready to use" (the intervening word "yet" breaks an immediate-prefix
 * match), any negation separated from the claim by punctuation ("NOT, in any
 * sense, ready to use"), and a negation on the previous line of a wrapped
 * sentence. This version scans a fixed-size character window for the
 * PRESENCE of a negation word anywhere in it, independent of what's between
 * the negation and the claim.
 */
const NEGATION_WORD =
  /\b(?:not|isn'?t|aren'?t|ain'?t|wasn'?t|weren'?t|won'?t|wouldn'?t|can'?t|cannot|will\s+not|is\s+not|are\s+not|was\s+not|were\s+not)\b/i;

/** Characters of lookback scanned before a claim match for a negation word. */
const NEGATION_WINDOW_CHARS = 40;

/**
 * The text scanned for a negation word before a claim match at `matchIndex`
 * in `flat` — a lookback of up to `NEGATION_WINDOW_CHARS`, further capped at
 * the nearest preceding sentence-ending punctuation (`.`/`!`/`?`) within that
 * span. The clause-boundary cap matters: without it, a negation in an
 * EARLIER, unrelated sentence within `NEGATION_WINDOW_CHARS` characters would
 * bleed into a LATER, genuinely non-negated claim's window and wrongly
 * suppress it (e.g. "The old handler is not ready to use. The new one is
 * ready to use." — the second, real claim sits well within 40 characters of
 * the first sentence's "not"). Commas and other mid-clause punctuation are
 * NOT boundaries — "NOT, in any real sense, ready to use" must still count
 * as negated.
 */
function negationLookbackWindow(flat: string, matchIndex: number): string {
  const hardStart = Math.max(0, matchIndex - NEGATION_WINDOW_CHARS);
  const slice = flat.slice(hardStart, matchIndex);
  const lastBoundary = Math.max(
    slice.lastIndexOf("."),
    slice.lastIndexOf("!"),
    slice.lastIndexOf("?")
  );
  return lastBoundary === -1 ? slice : slice.slice(lastBoundary + 1);
}

/**
 * True when the PR body contains an altitude-4 usability claim (mt#2545). HTML
 * comments are stripped first (mirrors `hasDeployVerification`'s convention);
 * newlines are then flattened to spaces so a negation word on the PREVIOUS
 * line of a wrapped sentence is still visible in the lookback window (a
 * single flat scan replaces the prior fragile per-line loop). A claim whose
 * clause-capped lookback (see {@link negationLookbackWindow}) contains a
 * negation word is not counted — this covers same-line, intervening-word,
 * punctuation-separated, and line-wrapped negations alike, without
 * suppressing a later, unrelated, genuinely non-negated claim.
 */
export function hasUsabilityClaim(prBody: string): boolean {
  const stripped = prBody.replace(/<!--[\s\S]*?-->/g, "");
  const flat = stripped.replace(/\n/g, " ");
  for (const pattern of USABILITY_CLAIM_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = global.exec(flat)) !== null) {
      const before = negationLookbackWindow(flat, match.index);
      if (!NEGATION_WORD.test(before)) {
        return true;
      }
      if (global.lastIndex === match.index) global.lastIndex += 1; // zero-width guard
    }
  }
  return false;
}

/**
 * Rebuild-family term (rebuild/rebuilds/rebuilding/rebuilt, with or without a
 * hyphen). Anchored on the "buil" stem rather than "build" + suffix: "rebuilt"
 * is an irregular past tense (drops the trailing "d" — "built", not
 * "buildt"), so a naive `build(?:ing|s|t)?` suffix never matches it.
 */
const REBUILD_TERM = /\bre-?buil(?:d(?:s|ing)?|t)\b/i;
/** Reinstall-family term (reinstall/reinstalling/reinstalls/reinstalled, with or without a hyphen). */
const REINSTALL_TERM = /\bre-?install(?:ing|s|ed)?\b/i;

/**
 * True when the PR body contains an explicit rebuild + reinstall acknowledgment
 * (mt#2545) — the crossing step claim-confidence.mdc requires be named for a
 * Build/install-class deliverable. Requires BOTH a rebuild-family term AND a
 * reinstall-family term to appear anywhere in the body (HTML comments
 * stripped) — deliberately permissive on placement/order, since the
 * acknowledgment may be its own bullet or section separate from the usability
 * claim itself.
 */
export function hasRebuildReinstallAck(prBody: string): boolean {
  const stripped = prBody.replace(/<!--[\s\S]*?-->/g, "");
  return REBUILD_TERM.test(stripped) && REINSTALL_TERM.test(stripped);
}

export interface UsabilityClaimCheckResult {
  blocked: boolean;
  reason?: string;
  buildSurfaceFiles: string[];
  bypassDetected: boolean;
  warnings: string[];
}

/**
 * Run the Gap A usability-claim check given PR files + metadata. Pure core of
 * the hook — injectable for unit tests. Independent of
 * {@link checkDeployVerification}: this fires on the LOCAL-APP (build) surface,
 * not the Railway deploy surface, and blocks on a DIFFERENT condition (an
 * unwarranted usability claim, not a missing verification commitment).
 */
export function checkUsabilityClaim(
  prFiles: PrFile[],
  prTitle: string,
  prBody: string
): UsabilityClaimCheckResult {
  const warnings: string[] = [];
  const buildSurfaceFiles = findLocalAppDeploySurfaceFiles(prFiles);

  // No build surface touched → check is silent.
  if (buildSurfaceFiles.length === 0) {
    return { blocked: false, buildSurfaceFiles: [], bypassDetected: false, warnings };
  }

  // No `[no-deploy-impact]` title bypass here (mt#2545 R1 — deliberate, NOT an
  // oversight): a tray build-surface file IS a deploy/build surface by
  // definition (`isLocalAppDeploySurfaceFile`), so a title tag claiming "no
  // deploy impact" would be semantically wrong on this surface and would let
  // this HARD block be trivially skipped. The `[no-deploy-impact]` tag stays
  // scoped to the Railway `checkDeployVerification` check above ONLY. The two
  // intended escapes for this check are (a) adding the explicit rebuild +
  // reinstall acknowledgment (the spec's own escape — see the block below),
  // and (b) the dedicated audited `USABILITY_CLAIM_OVERRIDE_ENV_VAR` override.

  // No usability claim asserted → nothing to enforce.
  if (!hasUsabilityClaim(prBody)) {
    return { blocked: false, buildSurfaceFiles, bypassDetected: false, warnings };
  }

  // Usability claim present AND an explicit rebuild + reinstall acknowledgment → allow.
  if (hasRebuildReinstallAck(prBody)) {
    return { blocked: false, buildSurfaceFiles, bypassDetected: false, warnings };
  }

  // Usability claim present, no acknowledgment → block.
  const fileList = buildSurfaceFiles.map((f) => `  - ${f}`).join("\n");
  const reason =
    `Merge blocked: PR touches ${buildSurfaceFiles.length} build-surface (cockpit-tray native ` +
    `binary) file(s) and the PR body asserts principal-usability (e.g. "you can use it now" / ` +
    `"ready to use" / "it's live") WITHOUT an explicit rebuild + reinstall acknowledgment.\n\n` +
    `Per claim-confidence.mdc's Axis A (delivery state): this is a Build/install-class ` +
    `deliverable — \`deployed < usable\`, with NO agent-observable transition into \`usable\`. ` +
    `The tray's own Rust binary is NOT auto-rebuilt (only src/cockpit/** is), so a merged change ` +
    `stays invisible until the principal rebuilds + reinstalls. Asserting altitude-4 usability ` +
    `here is exactly the unwarranted claim the rule calls out (the mt#2528 originating ` +
    `incident) — state delivery at the altitude the class supports and name the crossing step ` +
    `instead.\n\n` +
    `Build-surface files:\n${fileList}\n\n` +
    `This is a HARD block — \`[no-deploy-impact]\` does NOT bypass it (a tray build-surface file ` +
    `IS a deploy/build surface). To unblock, choose one of:\n` +
    `  1. Add an explicit rebuild + reinstall acknowledgment to the PR body (e.g. "Merged — not ` +
    `yet usable; requires a tray rebuild + reinstall via cockpit-tray/scripts/install-local.sh ` +
    `before this is usable").\n` +
    `  2. Reword the claim to the correct delivery altitude instead of asserting usability ` +
    `(e.g. "Merged (verified-1a: cargo test green) — usable after tray rebuild + reinstall").\n` +
    `  3. Operator override: set \`${USABILITY_CLAIM_OVERRIDE_ENV_VAR}=1\` (audit-logged).`;

  return { blocked: true, reason, buildSurfaceFiles, bypassDetected: false, warnings };
}

// ---------------------------------------------------------------------------
// A file list GitHub did not give
// ---------------------------------------------------------------------------

/** The hook's registered timeout in `.claude/settings.json`. */
const HOOK_LIMIT_MS = 60_000;

/** Whether some file list would make either check refuse a PR with this title and body. */
export function couldBlockUnreadList(prTitle: string, prBody: string): boolean {
  const deploy =
    !hasNoDeployImpactTag(prTitle) && assessDeployVerification(prBody).status !== "committed";
  const usability =
    !isUsabilityClaimOverrideSet() && hasUsabilityClaim(prBody) && !hasRebuildReinstallAck(prBody);
  return deploy || usability;
}

function buildCouldNotLookDenyMessage(prNumber: number, reason: string): string {
  return (
    `Merge blocked: the deploy-verification gate could not look at which files PR #${prNumber} ` +
    `changes, so it does not know whether the PR touches deploy or build surface.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `Merge again once GitHub answers. Without the list, a \`Deploy verification:\` commitment ` +
    `can pass unless the body asserts [no-deploy-impact] or claims usability without a ` +
    `rebuild and reinstall note. ` +
    `Operator override: set \`${OVERRIDE_ENV_VAR}=1\` (audit-logged).`
  );
}

function buildCouldNotLookUpDenyMessage(task: string, reason: string): string {
  return (
    `Merge blocked: the deploy-verification gate could not look up the pull request of ${task}, ` +
    `so it does not know whether the PR touches deploy or build surface.\n\n` +
    `Reason (asked twice): ${reason}\n\n` +
    `Merge again once GitHub answers (\`gh auth status\` shows whether gh can ask). Operator ` +
    `override: set \`${OVERRIDE_ENV_VAR}=1\` in the environment the chat is started from ` +
    `(audit-logged).`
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

  // Operator override: skip with an audit line on stderr. Never stdout: Claude Code drops a
  // hook's whole output, a refusal included, when stdout holds anything besides one JSON
  // object (mt#3625, mt#6007). Mutually exclusive with the deny path below.
  // Reviewer R1 BLOCKING #2: does NOT echo the raw env value — hook output is
  // persisted to transcripts and ingested (`terminal-command-best-practices.mdc §Secret
  // handling in shell commands`); presence/name only, matching `require-growth-justification-
  // before-merge.ts` / `block-subagent-merge-without-grant.ts`.
  if (isOverrideSet()) {
    process.stderr.write(
      `[deploy-verification] override active: ${OVERRIDE_ENV_VAR} set at ` +
        `${new Date().toISOString()} — deploy-verification gate skipped (value not echoed)\n`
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

  // Derive owner/repo from the git remote (forks + non-edobry/minsky remotes).
  const repo = deriveRepoFromGit(repoDir);
  if (!repo) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext:
          "⚠️ [deploy-verification] Could not derive owner/repo from git remote — check skipped.",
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
  const context = retryUnansweredLookup(repo, options, fetchPrContext(repo, options));

  // No answer is not "no pull request": the gate has seen neither its body nor its files.
  if (!context.ok && context.lookupFailure !== undefined) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: buildCouldNotLookUpDenyMessage(task, context.lookupFailure),
      },
    });
    recordAndExit("deny", undefined, "crashed");
  }

  // GitHub answered that there is no pull request → allow with a warning. mt#2617 R1
  // BLOCKING #2: surface BOTH the primary resolution warning AND any
  // accumulated per-call warnings (e.g. a fetchPrFiles warning that fired
  // before meta resolution failed) — dropping the latter silently lost
  // operator-visible signal the pre-refactor code always surfaced.
  if (!context.ok) {
    const allFailureWarnings = formatContextFailureWarnings(context);
    const lastIndex = allFailureWarnings.length - 1;
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: allFailureWarnings
          .map((w, i) => (i === lastIndex ? `⚠️ [deploy-verification] ${w}` : `⚠️ ${w}`))
          .join("\n"),
      },
    });
    // mt#3920: `crashed` — there was nothing to check, so this is not clean-run evidence.
    recordAndExit("warn", undefined, "crashed");
  }

  // An unread list holds no deploy file either, so it is asked for again before the checks.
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
  // `crashed`: the checks did not see the files they judge, so this is not a clean run.
  const outcome = unread ? "crashed" : "decided";

  const deployResult = checkDeployVerification(prFiles, prTitle, prBody);

  // Gap A (mt#2545): independent override for the usability-claim check only —
  // does not affect the Railway deploy-verification check above. Unlike the
  // top-level MINSKY_SKIP_DEPLOY_VERIFY override above, this one does NOT
  // exit immediately — it neutralizes ONE sub-check and the hook keeps going,
  // so mt#3084 tracks it in `usabilityOverrideFields` and attaches it to
  // whichever recordAndExit call below actually fires (deny, warn, or the
  // final allow) rather than assuming the override implies an allow outcome.
  //
  // Reviewer R1 NON-BLOCKING: no simultaneous-override conflation is possible
  // here — the top-level MINSKY_SKIP_DEPLOY_VERIFY branch above calls
  // `recordAndExit` directly (process.exit(0)), so control never reaches this
  // point when it fires. Only ONE override variable (`usabilityOverrideFields`)
  // is ever live by the time the final recordAndExit calls below run.
  let usabilityResult: UsabilityClaimCheckResult;
  let usabilityOverrideFields:
    | { overrideEnvVar: string; overrideClassification: ReturnType<typeof classifyOverride> }
    | undefined;
  if (isUsabilityClaimOverrideSet()) {
    // Reviewer R1 BLOCKING #2: value not echoed — see the rationale on the
    // MINSKY_SKIP_DEPLOY_VERIFY override audit line above.
    process.stderr.write(
      `[usability-claim] override active: ${USABILITY_CLAIM_OVERRIDE_ENV_VAR} set ` +
        `at ${new Date().toISOString()} — usability-claim gate skipped (value not echoed)\n`
    );
    usabilityResult = {
      blocked: false,
      buildSurfaceFiles: [],
      bypassDetected: false,
      warnings: [],
    };
    usabilityOverrideFields = {
      overrideEnvVar: USABILITY_CLAIM_OVERRIDE_ENV_VAR,
      overrideClassification: classifyOverride(USABILITY_CLAIM_OVERRIDE_ENV_VAR),
    };
  } else {
    usabilityResult = checkUsabilityClaim(prFiles, prTitle, prBody);
  }

  // mt#3819: record this merge's deploy/build-surface verdict for the per-turn
  // consumer (`build-claim-injection-detector`), which cannot afford the forge
  // fetch we just did. Computed from `prFiles` directly rather than from
  // `usabilityResult`, so the Gap A override — which zeroes `buildSurfaceFiles`
  // to skip its own check — cannot make us under-record the local-app surface.
  // Never throws and never affects this gate's decision. An unread list records nothing: a
  // record from it would say this merge touched no deploy surface.
  if (!unread) {
    // PR #2734 R1: record under BOTH the RESOLVED task id and the RAW ids the
    // caller actually passed. `session_pr_merge` takes either `task` or
    // `sessionId` (mt#3355), and the consumer can only see what is in the
    // tool_use input — so a `sessionId`-invoked merge keyed solely by the
    // resolved task id would be permanently unfindable, silently degrading to
    // the old proxy for exactly the merges this task exists to fix.
    const rawToolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const keys = new Set<string>([task]);
    for (const field of ["task", "taskId", "sessionId", "session"]) {
      const value = rawToolInput[field];
      if (typeof value === "string" && value.length > 0) keys.add(value);
    }
    // mt#4089: classification + write moved into the shared domain helper, which
    // the domain merge path also calls. Deriving the verdict in two places is how
    // the two writers would drift; there is now one derivation.
    classifyAndRecordMergeDeploySurface(prFiles, keys);
  }

  const allWarnings = [...topLevelWarnings, ...deployResult.warnings, ...usabilityResult.warnings];
  if (unread) {
    allWarnings.push(
      `[deploy-verification] The files of PR #${context.prNumber} could not be read (${unread}). ` +
        `Allowed: the title and body already meet what this gate asks of any file list. ` +
        `This merge's deploy surface was not recorded.`
    );
  }
  const blockingReasons = [deployResult, usabilityResult]
    .filter((r) => r.blocked)
    .map((r) => r.reason)
    .filter((r): r is string => Boolean(r));

  if (blockingReasons.length > 0) {
    const warningContext =
      allWarnings.length > 0 ? `${allWarnings.map((w) => `⚠️ ${w}`).join("\n")}\n\n` : "";
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${warningContext}${blockingReasons.join("\n\n---\n\n")}`,
      },
    });
    // mt#3920: the three exits below are all downstream of `checkDeployVerification` —
    // the gate exercised its check and reached a verdict, so each is clean-run evidence.
    // `usabilityOverrideFields` does NOT change that: the Gap A override neutralizes ONE
    // sub-check and the gate keeps running, unlike a top-level override (which exits above
    // and is deliberately left UNSET).
    recordAndExit("deny", usabilityOverrideFields, outcome);
  } else if (allWarnings.length > 0) {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: allWarnings.map((w) => `⚠️ ${w}`).join("\n"),
      },
    });
    recordAndExit("warn", usabilityOverrideFields, outcome);
  }
  recordAndExit("allow", usabilityOverrideFields, outcome);
}
