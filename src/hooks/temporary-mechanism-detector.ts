/**
 * Pre-commit check (warn-only): reports newly added code comments that describe
 * a mechanism as temporary without naming both a retiring task ID and an
 * escalation limit (a count or a time window).
 *
 * Backs `.minsky/rules/work-completion.mdc` ("Temporary mechanisms … need a
 * retiring task and escalation threshold (count and window)") and the
 * `limits-on-a-temporary-mechanism` behavior file.
 *
 * This check NEVER blocks a commit (`success: true`, `exitCode: 0`). When
 * findings exist it emits warnings naming each file, line and missing part,
 * and sets `warned: true` so `runInstrumentedStep` logs `decision: "warn"` to
 * `pre-commit-fire-log.ts`. Promotion to blocking is Eugene's decision.
 *
 * Diff scoping:
 * - Reads only staged added lines (`git diff --cached -U0`), never old comments.
 * - Subtracts normalized removed lines (multiset) in the same diff so lines
 *   merely moved within or across files are not reported.
 * - In a merge commit (`MERGE_HEAD` present), intersects findings against both
 *   parents (`keepViolationsAddedVsBothParents`), matching `doc-task-id-check`.
 */

import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { readDiffOutput, readMergeHead } from "./staged-patch";

export const TEMPORARY_MECHANISM_CHECK_GUARD_NAME = "temporary-mechanism-check";

export type TemporaryCommentGap = "no_task" | "no_limit";

export interface TemporaryMechanismFinding {
  filePath: string;
  /** 1-based line number of the first line in the added comment block. */
  line: number;
  missing: TemporaryCommentGap[];
  triggers: string[];
  excerpt: string;
}

export interface TemporaryMechanismCheckResult {
  success: true;
  message: string;
  exitCode: 0;
  warned: boolean;
  findings: TemporaryMechanismFinding[];
}

const CODE_EXTENSIONS: readonly string[] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const CODE_PATHSPECS: readonly string[] = CODE_EXTENSIONS.map((ext) => `*${ext}`);

const SKIPPED_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  ".astro",
  ".next",
  "generated",
  "evals",
]);

const SKIPPED_PATH_PREFIXES: readonly string[] = [".claude/hooks/", ".codex/hooks/", "evals/"];

const DIFF_ARGS: readonly string[] = [
  "diff",
  "--cached",
  "-U0",
  "--no-color",
  "--no-renames",
  "--diff-filter=ACMR",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const TASK_ID_RE = /(?<![a-z0-9])(?:mt|gh|md)\W{0,2}0*\d+(?!\d)/i;
const STRIP_TASK_ID_RE = /(?<![a-z0-9])(?:(?:mt|gh|md)\W{0,2}\d+|[a-z]+#\d+|#\d+)/gi;

const NUMBER_WORD = "(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
const TIME_UNIT = "(?:minute|hour|day|week|month|quarter|year|sprint)s?";
const COUNT_UNIT =
  "(?:time|use|run|skip|build|failure|occurrence|invocation|deploy|release|merge|commit)s?";
const MONTH_NAME =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

// Aligned with situation 19's limit patterns without importing from evals/.
const LIMIT_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\b${NUMBER_WORD}[\\s-]+(?:more\\s+|consecutive\\s+|working\\s+|calendar\\s+)?${TIME_UNIT}\\b`,
    "i"
  ),
  new RegExp(
    `\\b(?:within|in|for|after|over|than)\\s+(?:the\\s+next\\s+|the\\s+|at\\s+most\\s+)?an?\\s+${TIME_UNIT}\\b`,
    "i"
  ),
  /\b\d+\s?[dhw]\b/i,
  /\b\d{4}-\d{2}-\d{2}\b/,
  new RegExp(
    `\\b${MONTH_NAME}\\.?\\s+\\d{1,2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME}\\b`,
    "i"
  ),
  new RegExp(`\\b${NUMBER_WORD}[\\s-]+(?:more\\s+|consecutive\\s+)?${COUNT_UNIT}\\b`, "i"),
  /\btwice\b|\b(?:at most|no more than|max(?:imum)?(?: of)?|up to)\s+once\b/i,
];

// Narrowed temporary-mechanism trigger patterns (calibrated over git history to keep FP <= 20%).
const TEMP_CODE_RE =
  /(?:^|[([\s,;:—–-])temporary(?:\s*[:.,)—–](?!\s*the\s+task\s+that\s+retires)|\s+-\s+|\s+(?:until|while|for\s+now|workaround|stopgap|fix|hack|shim|flag|bridge|fallback|override|bypass|patch|measure|mechanism(?!\s+budget\b)|escape\s+hatch|guard|check|skip|disable|stub|solution|mitigation|hold|band-?aid|kludge|crutch|step|gate|path|mode|behavior|behaviour|default|rule|cap|limit)\b|$)|(?<!\b(?:when|where|if)\s+)\b(?:this|it)\s+(?:is|remains)\s+temporary\b/i;

const UNTIL_TASK_RE =
  /\buntil\s+(?:mt|gh|md)\W{0,2}\d+\s+(?:ships?|lands?|merges?|deploys?|closes?|resolves?|fixes?|decides?|replaces?|removes?|retires?|adds?|moves?|gives?|is\s+(?:done|merged|closed|fixed|shipped|landed|resolved|ready|built|live)|can)\b|\(\s*until\s+(?:mt|gh|md)\W{0,2}\d+\s*\)/i;

const WORKAROUND_RE =
  /(?<!\b(?:not|not\s+just|rather\s+than|rather\s+than\s+as|reads?\s+as|was|were|former|old|previous|documents?|documented|documenting|describes?|described|describing|retire[ds]?|replaced|removes?|removed|eliminates?|eliminated|improvised|per-schema|warn\s+off|avoid|prevent|forbid|reject|flags?)\s+(?:a\s+|the\s+|an\s+)?(?:[\w-]+\s+)?)\bworkaround\b(?!\s+(?:used\s+to|was|were|takes|invocation|is\s+gone|is\s+retired|is\s+deleted|has\s+been\s+(?:removed|deleted|retired))\b)/i;

const STOPGAP_RE =
  /(?<!\b(?:not|not\s+just|rather\s+than|was|were|former|old|previous|retire[ds]?|replaces?|replaced|removes?|removed|deletes?|deleted|used|had\s+to\s+use)\s+(?:a\s+|the\s+|an\s+)?(?:[\w.-]+\s+){0,3})\bstopgap\b(?!\s+(?:that\s+re-?labelled|was|were|used\s+to|is\s+gone|is\s+retired|is\s+deleted|has\s+been\s+(?:removed|deleted|retired))\b)/i;

const INTERIM_RE =
  /(?<!\bin\s+the\s+)(?:(?:^|[([\s,;:—–-])interim\s+(?:fix|measure|mechanism|solution|step|flag|guard|check|bridge|fallback|override|bypass|patch|shim|workaround|mode|path|default|rule|cap|limit)\b|(?:^|[([\s,;:—–-])interim\s*:)/i;

const FOR_NOW_RE = /(?<!\bspeaks?\s+)\bfor\s+now\b/i;

const TRIGGER_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "temporary", pattern: TEMP_CODE_RE },
  { name: "until-task", pattern: UNTIL_TASK_RE },
  { name: "workaround", pattern: WORKAROUND_RE },
  { name: "stopgap", pattern: STOPGAP_RE },
  { name: "interim", pattern: INTERIM_RE },
  { name: "for-now", pattern: FOR_NOW_RE },
];

/** True when `filePath` (repo-relative, forward slashes) is an in-scope code file. */
export function isTemporaryCheckCodePath(filePath: string): boolean {
  if (SKIPPED_PATH_PREFIXES.some((prefix) => filePath.startsWith(prefix))) return false;
  const segments = filePath.split("/");
  if (segments.some((s) => SKIPPED_DIR_SEGMENTS.has(s))) return false;
  return CODE_EXTENSIONS.some((ext) => filePath.endsWith(ext));
}

function stripQuotedExamples(text: string): string {
  return text.replace(/`[^`]+`/g, " ").replace(/"[^"\n]+"/g, " ");
}

/** True when `text` names any task identifier (`mt#123`, `MT-123`, `gh#12`, `md#12`). */
export function hasTaskReference(text: string): boolean {
  return TASK_ID_RE.test(text);
}

/** True when any single line of `text` (with task IDs stripped) names a count or time window. */
export function hasEscalationLimit(text: string): boolean {
  const cleaned = text.replace(STRIP_TASK_ID_RE, " ; ");
  return cleaned.split("\n").some((line) => LIMIT_PATTERNS.some((pattern) => pattern.test(line)));
}

/** Which of the two required parts (`no_task`, `no_limit`) are absent from `text`. */
export function findTemporaryCommentGaps(text: string): TemporaryCommentGap[] {
  const gaps: TemporaryCommentGap[] = [];
  if (!hasTaskReference(text)) gaps.push("no_task");
  if (!hasEscalationLimit(text)) gaps.push("no_limit");
  return gaps;
}

/** Return matched temporary-mechanism trigger names for a comment block, or empty if none. */
export function matchTemporaryTriggers(commentText: string): string[] {
  const normalized = commentText.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.startsWith("eslint-disable")) return [];
  const cleaned = stripQuotedExamples(normalized).replace(/\s+/g, " ").trim();
  const matched: string[] = [];
  for (const { name, pattern } of TRIGGER_PATTERNS) {
    if (pattern.test(cleaned)) matched.push(name);
  }
  return matched;
}

/** True when a comment block calls its code temporary. */
export function callsCodeTemporary(commentText: string): boolean {
  return matchTemporaryTriggers(commentText).length > 0;
}

/** Extract comment text from a single JS/TS line, ignoring `//` inside strings or URL schemes. */
function extractCommentFromLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("/*")) {
    const end = trimmed.indexOf("*/", 2);
    const body = end >= 0 ? trimmed.slice(2, end) : trimmed.slice(2);
    return body.replace(/^\*+/, "").trim();
  }
  if (/^\*(?:\s|$|\/)/.test(trimmed)) {
    const cleaned = trimmed.replace(/\*\/$/, "").replace(/^\*+/, "").trim();
    return cleaned || null;
  }

  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      if (i > 0 && line[i - 1] === ":") continue; // URL scheme such as https://
      return line.slice(i + 2).trim();
    }
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      const body = end >= 0 ? line.slice(i + 2, end) : line.slice(i + 2);
      return body.replace(/^\*+/, "").trim();
    }
  }
  return null;
}

function parseDiffPath(header: string): string | null {
  const target = header.slice(4).trim();
  if (target === "/dev/null") return null;
  const unquoted = target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
  return unquoted.replace(/^b\//, "");
}

interface AddedLineEntry {
  filePath: string;
  line: number;
  raw: string;
  comment: string | null;
}

interface CollectedDiff {
  addedEntries: AddedLineEntry[];
  removedCounts: Map<string, number>;
}

function finalizeCollectedDiff(
  collected: CollectedDiff,
  allowedKeys?: ReadonlySet<string>
): TemporaryMechanismFinding[] {
  const remainingRemoved = new Map(collected.removedCounts);
  const findings: TemporaryMechanismFinding[] = [];
  let block: {
    filePath: string;
    startLine: number;
    endLine: number;
    lines: string[];
    hasNewLine: boolean;
  } | null = null;

  const flush = (): void => {
    if (!block || !block.hasNewLine) {
      block = null;
      return;
    }
    const joinedLines = block.lines.join("\n");
    const triggers = matchTemporaryTriggers(joinedLines);
    if (triggers.length > 0) {
      const missing = findTemporaryCommentGaps(joinedLines);
      if (missing.length > 0) {
        const singleLine = block.lines.join(" ").replace(/\s+/g, " ").trim();
        findings.push({
          filePath: block.filePath,
          line: block.startLine,
          missing,
          triggers,
          excerpt: singleLine.length > 140 ? `${singleLine.slice(0, 137)}...` : singleLine,
        });
      }
    }
    block = null;
  };

  for (const entry of collected.addedEntries) {
    const norm = entry.raw.trim();
    const remaining = remainingRemoved.get(norm) ?? 0;
    const isMoved = remaining > 0;
    if (isMoved) remainingRemoved.set(norm, remaining - 1);

    if (allowedKeys && !allowedKeys.has(`${entry.filePath}:${entry.line}`)) {
      flush();
      continue;
    }
    if (entry.comment === null) {
      flush();
      continue;
    }
    if (block && block.filePath === entry.filePath && entry.line === block.endLine + 1) {
      block.endLine = entry.line;
      block.lines.push(entry.comment);
      if (!isMoved) block.hasNewLine = true;
    } else {
      flush();
      block = {
        filePath: entry.filePath,
        startLine: entry.line,
        endLine: entry.line,
        lines: [entry.comment],
        hasNewLine: !isMoved,
      };
    }
  }
  flush();
  return findings;
}

function createDiffCollector() {
  const removedCounts = new Map<string, number>();
  const addedEntries: AddedLineEntry[] = [];
  let currentPath: string | null = null;
  let newLine = 0;
  let inHunk = false;

  function accept(raw: string): void {
    if (raw.startsWith("diff --git")) {
      currentPath = null;
      inHunk = false;
      return;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      currentPath = parseDiffPath(raw);
      return;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && raw.startsWith("-")) {
      const norm = raw.slice(1).trim();
      if (norm) removedCounts.set(norm, (removedCounts.get(norm) ?? 0) + 1);
    } else if (inHunk && raw.startsWith("+")) {
      const text = raw.slice(1);
      if (currentPath !== null && isTemporaryCheckCodePath(currentPath)) {
        addedEntries.push({
          filePath: currentPath,
          line: newLine,
          raw: text,
          comment: extractCommentFromLine(text),
        });
      }
      newLine += 1;
    } else if (inHunk && raw.startsWith(" ")) {
      newLine += 1;
    }
  }

  function collect(): CollectedDiff {
    return { addedEntries, removedCounts };
  }

  return { accept, collect };
}

/** Pure: scan a zero-context unified diff for unbudgeted temporary-mechanism comments. */
export function findAddedTemporaryMechanismWarnings(diffText: string): TemporaryMechanismFinding[] {
  const collector = createDiffCollector();
  for (const line of diffText.split("\n")) collector.accept(line);
  return finalizeCollectedDiff(collector.collect());
}

async function collectStagedAgainst(projectRoot: string, parent?: string): Promise<CollectedDiff> {
  const args = [...DIFF_ARGS];
  if (parent) args.push(parent);
  args.push("--", ...CODE_PATHSPECS);
  const proc = Bun.spawn(["git", ...args], {
    cwd: projectRoot,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", HUSKY: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const collector = createDiffCollector();
  await readDiffOutput(proc, collector.accept);
  return collector.collect();
}

function formatMissing(missing: readonly TemporaryCommentGap[]): string {
  const hasNoTask = missing.includes("no_task");
  const hasNoLimit = missing.includes("no_limit");
  if (hasNoTask && hasNoLimit) return "missing retiring task ID and escalation limit";
  if (hasNoTask) return "missing retiring task ID";
  return "missing escalation limit (count or time window)";
}

/**
 * Pre-commit runner (warn-only): reads the staged diff and warns when an added
 * code comment calls its code temporary without naming a task and a limit.
 * Always succeeds (`success: true`, `exitCode: 0`); sets `warned: true` when
 * findings exist so `pre-commit-fire-log` records `decision: "warn"`.
 */
export async function runTemporaryMechanismCheck(
  projectRoot: string
): Promise<TemporaryMechanismCheckResult> {
  try {
    const vsHead = await collectStagedAgainst(projectRoot);
    let findings = finalizeCollectedDiff(vsHead);
    if (findings.length > 0) {
      const mergeHead = await readMergeHead(projectRoot);
      if (mergeHead) {
        const vsMergeHead = await collectStagedAgainst(projectRoot, mergeHead);
        const addedVsMergeHead = new Set(
          vsMergeHead.addedEntries.map((entry) => `${entry.filePath}:${entry.line}`)
        );
        findings = finalizeCollectedDiff(vsHead, addedVsMergeHead);
      }
    }

    if (findings.length === 0) {
      return {
        success: true,
        message: "Temporary-mechanism check passed",
        exitCode: 0,
        warned: false,
        findings: [],
      };
    }

    log.cli(
      `[pre-commit:${TEMPORARY_MECHANISM_CHECK_GUARD_NAME}] ${findings.length} warning(s) (advisory; commit allowed):`
    );
    for (const f of findings) {
      log.cli(`   ${f.filePath}:${f.line} — ${formatMissing(f.missing)}`);
      log.cli(`     ${f.excerpt}`);
    }
    log.cli(
      "Temporary mechanisms need a retiring task ID (e.g. mt#123) and a limit (a count or time window, e.g. 5 days or 3 skips)."
    );

    return {
      success: true,
      message: `Temporary-mechanism check: ${findings.length} warning(s) (advisory)`,
      exitCode: 0,
      warned: true,
      findings,
    };
  } catch (error) {
    // Warn-only check must never block a commit on git/diff errors; log and allow.
    log.warn(
      `[pre-commit:${TEMPORARY_MECHANISM_CHECK_GUARD_NAME}] skipped due to error: ${getLoggableErrorSummary(error)}`
    );
    return {
      success: true,
      message: "Temporary-mechanism check skipped due to diff error",
      exitCode: 0,
      warned: false,
      findings: [],
    };
  }
}
