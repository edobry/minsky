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
 * - Reads staged diffs including deletions (`--diff-filter=ACMRD`) so lines
 *   moved out of a deleted file are subtracted from added lines.
 * - Uses a JS/TS-aware lexical scanner over the staged file blob (via
 *   `readStagedFileContent`) so multiline template literals are never misread
 *   as comments and unstarred lines inside `/* ... *\/` blocks are caught.
 * - In a merge commit (`MERGE_HEAD` present), intersects added lines against
 *   both parents BEFORE grouping and scoring so merge-inherited comments cannot
 *   hide or trigger warnings on conflict-resolution edits.
 */

import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { readStagedFileContent } from "./staged-file-reader";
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

// Include D (deleted) so cross-file moves out of a deleted file populate removedCounts.
const DIFF_ARGS: readonly string[] = [
  "diff",
  "--cached",
  "-U0",
  "--no-color",
  "--no-renames",
  "--diff-filter=ACMRD",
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

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "case",
  "throw",
  "yield",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "else",
  "do",
  "await",
]);

const REGEX_PRECEDING_PUNCTUATION = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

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

function hasTaskReference(text: string): boolean {
  return TASK_ID_RE.test(text);
}

function hasEscalationLimit(text: string): boolean {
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

function matchTemporaryTriggers(commentText: string): string[] {
  const normalized = commentText.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.startsWith("eslint-disable")) return [];
  const cleaned = stripQuotedExamples(normalized).replace(/\s+/g, " ").trim();
  const matched: string[] = [];
  for (const { name, pattern } of TRIGGER_PATTERNS) {
    if (pattern.test(cleaned)) matched.push(name);
  }
  return matched;
}

/**
 * JS/TS-aware lexical scanner returning extracted comment text per 1-based line
 * number. Tracks strings, multiline template literals (including `${...}`
 * expressions), regex literals, `//` line comments, and `/* ... *\/` block
 * comments (including unstarred body lines).
 */
export function extractCommentsByLine(source: string): Map<number, string> {
  const byLine = new Map<number, string[]>();
  const addFragment = (lineNum: number, raw: string, isBlock: boolean): void => {
    const cleaned = isBlock ? raw.trim().replace(/^\*+/, "").trim() : raw.trim();
    if (!cleaned) return;
    const list = byLine.get(lineNum);
    if (list) list.push(cleaned);
    else byLine.set(lineNum, [cleaned]);
  };

  type Mode =
    | "code"
    | "single"
    | "double"
    | "template"
    | "regex"
    | "line-comment"
    | "block-comment";
  let mode: Mode = "code";
  let line = 1;
  let commentBuf = "";
  let inRegexClass = false;
  let escaped = false;
  let canStartRegex = true;
  let identBuf = "";
  const templateBraceDepths: number[] = [];

  const flushIdent = (): void => {
    if (identBuf.length > 0) {
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(identBuf);
      identBuf = "";
    }
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (mode === "line-comment") {
      if (ch === "\n") {
        addFragment(line, commentBuf, false);
        commentBuf = "";
        line += 1;
        mode = "code";
      } else {
        commentBuf += ch;
      }
      continue;
    }

    if (mode === "block-comment") {
      if (ch === "*" && next === "/") {
        addFragment(line, commentBuf, true);
        commentBuf = "";
        i += 1;
        mode = "code";
      } else if (ch === "\n") {
        addFragment(line, commentBuf, true);
        commentBuf = "";
        line += 1;
      } else {
        commentBuf += ch;
      }
      continue;
    }

    if (mode === "single" || mode === "double") {
      if (ch === "\n") {
        line += 1;
        escaped = false;
        mode = "code";
      } else if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if ((mode === "single" && ch === "'") || (mode === "double" && ch === '"')) {
        mode = "code";
        canStartRegex = false;
      }
      continue;
    }

    if (mode === "template") {
      if (ch === "\n") {
        line += 1;
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "`") {
        mode = "code";
        canStartRegex = false;
      } else if (ch === "$" && next === "{") {
        templateBraceDepths.push(0);
        i += 1;
        mode = "code";
        canStartRegex = true;
      }
      continue;
    }

    if (mode === "regex") {
      if (ch === "\n") {
        line += 1;
        inRegexClass = false;
        escaped = false;
        mode = "code";
      } else if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (inRegexClass) {
        if (ch === "]") inRegexClass = false;
      } else if (ch === "[") {
        inRegexClass = true;
      } else if (ch === "/") {
        mode = "code";
        canStartRegex = false;
      }
      continue;
    }

    // mode === "code"
    if (/[A-Za-z0-9_$]/.test(ch)) {
      identBuf += ch;
      continue;
    }
    flushIdent();

    if (ch === "\n") {
      line += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") continue;

    if (ch === "/" && next === "/") {
      mode = "line-comment";
      commentBuf = "";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      mode = "block-comment";
      commentBuf = "";
      i += 1;
      continue;
    }
    if (ch === "'") {
      mode = "single";
      escaped = false;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      escaped = false;
      continue;
    }
    if (ch === "`") {
      mode = "template";
      escaped = false;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      mode = "regex";
      inRegexClass = false;
      escaped = false;
      continue;
    }
    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] =
        (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
      canStartRegex = true;
      continue;
    }
    if (ch === "}" && templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1] ?? 0;
      if (top === 0) {
        templateBraceDepths.pop();
        mode = "template";
        escaped = false;
      } else {
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
        canStartRegex = false;
      }
      continue;
    }

    canStartRegex = REGEX_PRECEDING_PUNCTUATION.has(ch);
  }

  if (mode === "line-comment" && commentBuf) addFragment(line, commentBuf, false);
  else if (mode === "block-comment" && commentBuf) addFragment(line, commentBuf, true);

  const result = new Map<number, string>();
  for (const [lineNum, fragments] of byLine) {
    result.set(lineNum, fragments.join(" "));
  }
  return result;
}

function parseDiffPath(header: string, prefix: "a/" | "b/"): string | null {
  const target = header.slice(4).trim();
  if (target === "/dev/null") return null;
  const unquoted = target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

interface AddedLineEntry {
  filePath: string;
  line: number;
  raw: string;
}

interface CollectedDiff {
  addedEntries: AddedLineEntry[];
  removedCounts: Map<string, number>;
}

interface FinalizeDiffOptions {
  allowedKeys?: ReadonlySet<string>;
  stagedContents?: ReadonlyMap<string, string>;
}

function fallbackCommentsForEntries(entries: readonly AddedLineEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  let hunkFile: string | null = null;
  let hunkLines: AddedLineEntry[] = [];

  const flushHunk = (): void => {
    if (hunkLines.length === 0 || !hunkFile) {
      hunkLines = [];
      return;
    }
    const source = hunkLines.map((e) => e.raw).join("\n");
    const parsed = extractCommentsByLine(source);
    for (let idx = 0; idx < hunkLines.length; idx++) {
      const text = parsed.get(idx + 1);
      const entry = hunkLines[idx];
      if (text !== undefined && entry) {
        out.set(`${entry.filePath}:${entry.line}`, text);
      }
    }
    hunkLines = [];
  };

  for (const entry of entries) {
    const prev = hunkLines[hunkLines.length - 1];
    if (prev && entry.filePath === hunkFile && entry.line === prev.line + 1) {
      hunkLines.push(entry);
    } else {
      flushHunk();
      hunkFile = entry.filePath;
      hunkLines = [entry];
    }
  }
  flushHunk();
  return out;
}

function finalizeCollectedDiff(
  collected: CollectedDiff,
  options: FinalizeDiffOptions = {}
): TemporaryMechanismFinding[] {
  const { allowedKeys, stagedContents } = options;
  const remainingRemoved = new Map(collected.removedCounts);
  const parsedByFile = new Map<string, Map<number, string>>();
  const fallbackComments = fallbackCommentsForEntries(collected.addedEntries);

  const commentForEntry = (entry: AddedLineEntry): string | null => {
    if (stagedContents?.has(entry.filePath)) {
      let fileMap = parsedByFile.get(entry.filePath);
      if (!fileMap) {
        fileMap = extractCommentsByLine(stagedContents.get(entry.filePath) ?? "");
        parsedByFile.set(entry.filePath, fileMap);
      }
      return fileMap.get(entry.line) ?? null;
    }
    return fallbackComments.get(`${entry.filePath}:${entry.line}`) ?? null;
  };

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
    const comment = commentForEntry(entry);
    if (comment === null) {
      flush();
      continue;
    }
    if (block && block.filePath === entry.filePath && entry.line === block.endLine + 1) {
      block.endLine = entry.line;
      block.lines.push(comment);
      if (!isMoved) block.hasNewLine = true;
    } else {
      flush();
      block = {
        filePath: entry.filePath,
        startLine: entry.line,
        endLine: entry.line,
        lines: [comment],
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
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let newLine = 0;
  let inHunk = false;

  function accept(raw: string): void {
    if (raw.startsWith("diff --git")) {
      oldPath = null;
      newPath = null;
      inHunk = false;
      return;
    }
    if (!inHunk && raw.startsWith("--- ")) {
      oldPath = parseDiffPath(raw, "a/");
      return;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      newPath = parseDiffPath(raw, "b/");
      return;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && raw.startsWith("-")) {
      if (oldPath !== null && isTemporaryCheckCodePath(oldPath)) {
        const norm = raw.slice(1).trim();
        if (norm) removedCounts.set(norm, (removedCounts.get(norm) ?? 0) + 1);
      }
    } else if (inHunk && raw.startsWith("+")) {
      const text = raw.slice(1);
      if (newPath !== null && isTemporaryCheckCodePath(newPath)) {
        addedEntries.push({
          filePath: newPath,
          line: newLine,
          raw: text,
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
export function findAddedTemporaryMechanismWarnings(
  diffText: string,
  stagedContents?: ReadonlyMap<string, string>
): TemporaryMechanismFinding[] {
  const collector = createDiffCollector();
  for (const line of diffText.split("\n")) collector.accept(line);
  return finalizeCollectedDiff(collector.collect(), { stagedContents });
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

async function loadStagedContents(
  projectRoot: string,
  entries: readonly AddedLineEntry[],
  allowedKeys?: ReadonlySet<string>
): Promise<Map<string, string>> {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (!allowedKeys || allowedKeys.has(`${entry.filePath}:${entry.line}`)) {
      paths.add(entry.filePath);
    }
  }
  const contents = new Map<string, string>();
  await Promise.all(
    [...paths].map(async (filePath) => {
      try {
        contents.set(filePath, await readStagedFileContent(projectRoot, filePath));
      } catch (error) {
        log.warn(
          `[pre-commit:${TEMPORARY_MECHANISM_CHECK_GUARD_NAME}] could not read staged blob ${filePath}: ${getLoggableErrorSummary(error)}`
        );
      }
    })
  );
  return contents;
}

function formatMissing(missing: readonly TemporaryCommentGap[]): string {
  const hasNoTask = missing.includes("no_task");
  const hasNoLimit = missing.includes("no_limit");
  if (hasNoTask && hasNoLimit) return "missing retiring task ID and escalation limit";
  if (hasNoTask) return "missing retiring task ID";
  return "missing escalation limit (count or time window)";
}

/**
 * Pre-commit runner (warn-only): reads the staged diff and staged blobs,
 * intersects against MERGE_HEAD before grouping on merges, and warns when an
 * added code comment calls its code temporary without naming a task and limit.
 * Always succeeds (`success: true`, `exitCode: 0`); sets `warned: true` when
 * findings exist so `pre-commit-fire-log` records `decision: "warn"`.
 */
export async function runTemporaryMechanismCheck(
  projectRoot: string
): Promise<TemporaryMechanismCheckResult> {
  try {
    const vsHead = await collectStagedAgainst(projectRoot);
    if (vsHead.addedEntries.length === 0) {
      return {
        success: true,
        message: "Temporary-mechanism check passed",
        exitCode: 0,
        warned: false,
        findings: [],
      };
    }

    // Filter merge-inherited lines BEFORE grouping/scoring so an inherited
    // limit line cannot suppress a newly written temporary comment beside it.
    const mergeHead = await readMergeHead(projectRoot);
    let allowedKeys: Set<string> | undefined;
    if (mergeHead) {
      const vsMergeHead = await collectStagedAgainst(projectRoot, mergeHead);
      allowedKeys = new Set(
        vsMergeHead.addedEntries.map((entry) => `${entry.filePath}:${entry.line}`)
      );
    }

    const stagedContents = await loadStagedContents(projectRoot, vsHead.addedEntries, allowedKeys);
    const findings = finalizeCollectedDiff(vsHead, { allowedKeys, stagedContents });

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
