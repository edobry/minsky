/**
 * Which changes can delete files or data, or migrate a database.
 *
 * One pure function over the unified diff of a pull request. It reads paths and added lines
 * only: never the title, the description or the labels, because those are the author's word
 * and the rule exists for the cases where the author did not see the danger.
 *
 * It names four kinds of change:
 *
 *  - `migration-folder`: any file in a folder named `migrations`. This repository has two,
 *    `packages/domain/src/storage/migrations/` and `services/reviewer/migrations/`.
 *  - `destructive-sql`: an added line with SQL that drops, deletes or truncates, or a Drizzle
 *    `db.delete(` / `tx.delete(`, also when the formatter put `.delete(` on the line after
 *    the receiver.
 *  - `recursive-delete`: an added line that deletes a folder with its contents, in shell
 *    (`rm -r`, `find -delete`, `git clean`) or in TypeScript (`rm` / `rmSync` with
 *    `recursive`, `rimraf`).
 *  - `live-data-script`: an added line in a script (see `SCRIPT_PATH`) that runs a migration,
 *    talks to a database, writes rows, removes cluster or container storage, or reads the
 *    `--execute` / `--apply` flag by which this repository's scripts leave their dry run.
 *
 * What it leaves out on purpose:
 *
 *  - Removed lines. A line that goes away takes a capability away. A changed line shows up as
 *    a removed and an added line, and the added one is read.
 *  - Test files, for the three content kinds. Nearly every test that uses a temporary folder
 *    ends with a recursive delete of it, so reading them would name most pull requests, and
 *    two reviews for every change is not what this is for. A test in a migration folder is
 *    still named by its path.
 *  - Prose (`.md`, `.mdx`, `.mdc`, `.txt`, `.rst`), except lines that are a command: inside a
 *    code fence the hunk shows, or indented by four spaces, or starting with `$ `. A sentence
 *    that mentions `rm -rf` deletes nothing. A runbook step that someone will paste does.
 *  - Lines that are only a comment, for the same reason: `//`, `/*` and `* ` in files with
 *    C-style comments, `--` in SQL, `#` in the rest.
 *
 * A renamed file is read as what it is after the change: by its new path. A script that was
 * a test or a document before is a script now. The old path still counts for one thing, the
 * migration folder: a file moved out of one changes what a migration run finds.
 *
 * A file whose path cannot be read from the diff is read as if it were a script, since
 * nothing says it is not.
 *
 * A danger this does not recognize gets one review, like any other change. Being named costs
 * one more review, so in doubt a pattern is kept wide.
 */

import { safeTruncate } from "@minsky/shared/safe-truncate";

export type DiffRiskKind =
  | "migration-folder"
  | "destructive-sql"
  | "recursive-delete"
  | "live-data-script";

export interface DiffRiskReason {
  kind: DiffRiskKind;
  /** The file it was found in. */
  path: string;
  /** The added line that matched, trimmed and cut to 160 characters. Absent for a path match. */
  line?: string;
}

export interface DiffRisk {
  /** At most one per kind and file. Empty when the rule does not name the change. */
  reasons: DiffRiskReason[];
}

const MIGRATION_FOLDER = /(^|\/)migrations\//;
const PROSE_FILE = /\.(md|mdx|mdc|txt|rst)$/i;
const SQL_FILE = /\.sql$/i;
const CODE_FILE = /\.[cm]?[jt]sx?$/i;
/** Files in which `//` and `/* ... *\/` are comments, and `#` is not. */
const C_STYLE_COMMENTS =
  /\.(?:[cm]?[jt]sx?|jsonc?|json5|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|css|scss|less|php)$/i;
const TEST_FILE =
  /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(tests?|__tests__|test-helpers|fixtures|__fixtures__)\//i;
/** Files that are run by hand, by a deploy or by CI, as opposed to code a service imports. */
const SCRIPT_PATH =
  /(^|\/)scripts\/|^deploy\/|\.(sh|bash|zsh)$|^\.github\/workflows\/|(^|\/)(Makefile|justfile|package\.json|Dockerfile[^/]*)$/;

const SQL_OBJECT =
  "TABLE|SCHEMA|DATABASE|COLUMN|INDEX|VIEW|MATERIALIZED\\s+VIEW|TYPE|ROLE|USER|CONSTRAINT|TRIGGER|FUNCTION|SEQUENCE|POLICY|EXTENSION|OWNED";
const DESTRUCTIVE_SQL_SOURCE = `\\b(?:DROP\\s+(?:${SQL_OBJECT})\\b|ALTER\\s+TABLE\\b.*\\bDROP\\b|TRUNCATE\\s+(?:TABLE\\b|ONLY\\b|"?[a-z_])|DELETE\\s+FROM\\b)`;
/** Outside `.sql` files SQL keywords are read in capitals only, so that "delete from the list" is not SQL. */
const DESTRUCTIVE_SQL = new RegExp(DESTRUCTIVE_SQL_SOURCE);
const DESTRUCTIVE_SQL_ANY_CASE = new RegExp(DESTRUCTIVE_SQL_SOURCE, "i");
/**
 * What a database handle is called where `.delete(` is called on it: `db`, `this.db`, `ndb`,
 * `tx`, `executor`, `getDb()`. A `Map` or a `Set` has a `delete` too, so the receiver has to say database.
 */
const DB_RECEIVER =
  "(?:\\b\\w*[dD][bB]|\\b(?:tx|trx)|\\b\\w*(?:[dD]atabase|[eE]xecutor|[tT]ransaction))";
const ORM_DELETE = new RegExp(`${DB_RECEIVER}(?:\\(\\))?\\s*\\.\\s*delete\\s*\\(`);
/** A line that begins with `.delete(`: the second line of a wrapped chain. Captures the argument. */
const CHAINED_DELETE = /^\s*\.\s*delete\s*\(\s*([\w.$]*)/;
const DB_RECEIVER_AT_LINE_END = new RegExp(`${DB_RECEIVER}(?:\\(\\))?\\s*$`);
/** How many lines after `.delete(` its `.where(...)` may reach. */
const DELETE_CHAIN_REACH = 4;

const SHELL_RECURSIVE_DELETE: RegExp[] = [
  // rm -r, -rf, -fr, -R, also behind other flags (`rm -f -r`), and --recursive.
  /\brm\s+(?:-{1,2}[\w-]+\s+)*(?:-[a-qs-zA-QS-Z]*[rR][a-zA-Z]*|--recursive)\b/,
  /\bfind\b.*\s-delete\b/,
  /\bfind\b.*-exec\s+rm\b/,
  /\bxargs\b.*\brm\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*[fdxX]/,
  /\brimraf\b/,
  /\brmtree\b/,
  /\bemptyDir(?:Sync)?\s*\(/,
  /\bfse?\.remove(?:Sync)?\s*\(/,
  /\bRemove-Item\b.*-Recurse\b/i,
];
const FS_REMOVE_CALL = /\b(?:rm|rmSync|rmdir|rmdirSync)\s*\(/;
/** How many lines after an `rm(` call its options object may reach when a formatter splits it. */
const FS_REMOVE_OPTIONS_REACH = 4;

const LIVE_DATA_COMMAND: RegExp[] = [
  /\bpsql\b/,
  /\bpg_restore\b/,
  /\bdropdb\b/,
  /\bdrizzle-kit\s+(?:push|migrate|drop)\b/,
  /drizzle-orm\/[\w-]+\/migrator/,
  /\bpersistence[\s._]+migrate\b/,
  /\bsupabase\s+db\s+(?:push|reset)\b/,
  /\bMINSKY_AUTO_MIGRATE\b/,
  /(?:^|[\s"'`=[(,])--(?:execute|apply)\b/,
  /\bUPDATE\s+"?[a-z_][\w."]*\s+SET\b/,
  /\bINSERT\s+INTO\b/,
  /\bkubectl\s+(?:\S+\s+)*delete\b/,
  /\bminikube\s+delete\b/,
  /\bhelm\s+(?:uninstall|delete)\b/,
  /\bdocker\s+volume\s+(?:rm|prune)\b/,
  /\bdocker\s+(?:compose\s+)?down\b.*(?:\s-v\b|--volumes\b)/,
];

const MAX_LINE_CHARS = 160;

interface HunkLine {
  added: boolean;
  text: string;
}

interface ChangedFile {
  /** The path after the change. Null for a deleted file, and when the diff did not say. */
  newPath: string | null;
  /** The path before the change. Null for a new file. The same as `newPath` unless it moved. */
  oldPath: string | null;
  /** Each hunk's lines as the new file has them: context and added, no removed lines. */
  hunks: HunkLine[][];
}

const SIMPLE_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/**
 * Git writes a path with a quote, a backslash, a control character or (by default) a
 * non-ASCII character as a C string in double quotes, the bytes of the latter in octal.
 */
function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (const [, escape, plain] of raw.slice(1, -1).matchAll(/\\([0-3][0-7]{2}|.)|([^\\]+)/gsu)) {
    if (plain !== undefined) bytes.push(...encoder.encode(plain));
    else if (escape !== undefined && escape.length === 3) bytes.push(Number.parseInt(escape, 8));
    else if (escape !== undefined)
      bytes.push(
        ...(escape in SIMPLE_ESCAPES ? [SIMPLE_ESCAPES[escape] ?? 0] : encoder.encode(escape))
      );
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * The path of a `--- a/P` or `+++ b/P` line without its side. Null for `/dev/null`, undefined
 * when the line is not in a form this reads.
 */
function sidePath(rest: string, side: "a/" | "b/"): string | null | undefined {
  // After a path with a space git puts a tab. A path with a tab in it would be quoted.
  const path = rest.startsWith('"') ? unquoteGitPath(rest) : (rest.split("\t", 1)[0] ?? "");
  if (path === "/dev/null") return null;
  return path.startsWith(side) ? path.slice(side.length) : undefined;
}

/**
 * The paths of `diff --git a/P b/P`, for a file whose change has no `---` / `+++` lines (a
 * mode change, a binary file, an empty new file). A rename is read from its `rename` lines:
 * two unquoted paths that differ cannot be told apart here when one holds a space.
 */
function pathsFromHeader(rest: string): { oldPath: string; newPath: string } | null {
  const length = (rest.length - 5) / 2;
  if (Number.isInteger(length) && length > 0) {
    const path = rest.slice(2, 2 + length);
    if (rest === `a/${path} b/${path}`) return { oldPath: path, newPath: path };
  }
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted !== null) {
    const oldPath = sidePath(quoted[1] ?? "", "a/");
    const newPath = sidePath(quoted[2] ?? "", "b/");
    if (typeof oldPath === "string" && typeof newPath === "string") return { oldPath, newPath };
  }
  return null;
}

function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | null = null;
  let hunk: HunkLine[] | null = null;
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // Inside a hunk every line begins with a space, `+`, `-` or `\`, so this is always a header.
    if (line.startsWith("diff --git ")) {
      const fromHeader = pathsFromHeader(line.slice("diff --git ".length));
      file = {
        newPath: fromHeader?.newPath ?? null,
        oldPath: fromHeader?.oldPath ?? null,
        hunks: [],
      };
      hunk = null;
      files.push(file);
      continue;
    }
    if (file === null) continue;
    if (line.startsWith("@@")) {
      hunk = [];
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) {
      // These lines say more than the header: which side a path is on, and that a side is absent.
      if (line.startsWith("+++ ")) {
        const path = sidePath(line.slice(4), "b/");
        if (path !== undefined) file.newPath = path;
      } else if (line.startsWith("--- ")) {
        const path = sidePath(line.slice(4), "a/");
        if (path !== undefined) file.oldPath = path;
      } else if (line.startsWith("rename from ")) file.oldPath = unquoteGitPath(line.slice(12));
      else if (line.startsWith("rename to ")) file.newPath = unquoteGitPath(line.slice(10));
      else if (line.startsWith("copy to ")) file.newPath = unquoteGitPath(line.slice(8));
      continue;
    }
    if (line.startsWith("+")) hunk.push({ added: true, text: line.slice(1) });
    else if (line.startsWith(" ")) hunk.push({ added: false, text: line.slice(1) });
  }
  return files;
}

/**
 * Which lines of a prose hunk are commands. A fence is followed from the lines the hunk
 * shows, so a block that opened above the hunk is read as prose: the rule then misses it
 * rather than naming every document that quotes a command in a sentence.
 */
function commandLinesOfProse(hunk: HunkLine[]): boolean[] {
  let fenced = false;
  return hunk.map(({ text }) => {
    if (/^\s*(```|~~~)/.test(text)) {
      fenced = !fenced;
      return false;
    }
    return fenced || /^( {4,}|\t)\S/.test(text) || /^\s*\$ /.test(text);
  });
}

type CommentStyle = "sql" | "c" | "hash";

/**
 * A line that is only a comment runs nothing. Which lines those are depends on the file: in
 * a shell script `*) rm -rf "$dir" ;;` is the default branch of a `case` and runs, while in
 * TypeScript a line that begins with `* ` is inside a block comment. `#!` is a shebang.
 */
function isCommentLine(text: string, style: CommentStyle): boolean {
  const trimmed = text.trim();
  if (style === "sql") return trimmed.startsWith("--");
  if (style === "c") return /^(?:\/\/|\/\*|\*(?:\s|\/|$))/.test(trimmed);
  return /^#(?!!)/.test(trimmed);
}

function matchesAny(patterns: RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** `rm(dir, { recursive: true })`, also when the options are on the following lines. */
function fsRecursiveRemoveAt(hunk: HunkLine[], at: number): boolean {
  if (!FS_REMOVE_CALL.test(hunk[at]?.text ?? "")) return false;
  const end = Math.min(hunk.length - 1, at + FS_REMOVE_OPTIONS_REACH);
  let anyAdded = false;
  for (let i = at; i <= end; i++) {
    const text = hunk[i]?.text ?? "";
    // Another call began: its `recursive` is not this one's. `mkdir` is the usual neighbour.
    if (i > at && /\b(?:mkdir|mkdirSync|cp|cpSync|readdir|readdirSync)\s*\(/.test(text))
      return false;
    anyAdded = anyAdded || hunk[i]?.added === true;
    if (/\brecursive\b/.test(text)) return anyAdded;
  }
  return false;
}

/**
 * A Drizzle delete that the formatter wrapped, with the line at `at` as its `.delete(` line:
 *
 *     const deleted = await db
 *       .delete(webhookEventsTable)
 *       .where(lt(webhookEventsTable.receivedAt, cutoff));
 *
 * No single line of it says "database" and "delete" together. It is a database delete when
 * the line above ends in a database handle, or the argument is a table by its name, or the
 * next line is its `.where(`: the last two for a receiver this does not know, and for a
 * `.delete(` line with nothing above it in the hunk. It is named when one line of the
 * statement is added, from the receiver to the end of the chain or `DELETE_CHAIN_REACH` lines
 * on, so that a delete whose condition changed is read as a changed delete, as it would be
 * on one line. A hunk that ends inside the chain is read as far as it goes.
 */
function chainedOrmDeleteAt(hunk: HunkLine[], at: number): boolean {
  const call = CHAINED_DELETE.exec(hunk[at]?.text ?? "");
  if (call === null) return false;
  let above = at - 1;
  while (above >= 0 && (hunk[above]?.text ?? "").trim() === "") above--;
  const receiver = above >= 0 ? hunk[above] : undefined;
  const onDatabase =
    (receiver !== undefined && DB_RECEIVER_AT_LINE_END.test(receiver.text)) ||
    /Table$/.test(call[1] ?? "") ||
    /^\s*\.\s*where\s*\(/.test(hunk[at + 1]?.text ?? "");
  if (!onDatabase) return false;
  if (receiver?.added === true) return true;
  const end = Math.min(hunk.length - 1, at + DELETE_CHAIN_REACH);
  for (let i = at; i <= end; i++) {
    if (hunk[i]?.added === true) return true;
    if (/;\s*$/.test(hunk[i]?.text ?? "")) return false;
  }
  return false;
}

/** Shown as the path of a file whose path the diff did not give in a readable form. */
const UNREAD_PATH = "(a file whose path could not be read)";

/**
 * The reasons a diff counts as able to delete files or data or to migrate a database.
 * No reasons: the rule does not name it.
 */
export function assessDiffRisk(diff: string): DiffRisk {
  const reasons: DiffRiskReason[] = [];
  const seen = new Set<string>();
  const add = (kind: DiffRiskKind, path: string, line?: string) => {
    const key = `${kind}\n${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    const shown =
      line === undefined ? undefined : safeTruncate(line.trim(), MAX_LINE_CHARS, "head");
    reasons.push(shown === undefined ? { kind, path } : { kind, path, line: shown });
  };

  for (const file of parseDiff(diff)) {
    // The new path first, so that a file that moved within migration folders is named once.
    const inMigrations = [file.newPath, file.oldPath].find(
      (one) => one !== null && MIGRATION_FOLDER.test(one)
    );
    if (typeof inMigrations === "string") add("migration-folder", inMigrations);

    // What the file is after the change decides how its lines are read. A deleted file has
    // only its old path, and no added lines.
    const known = file.newPath ?? file.oldPath;
    const path = known ?? UNREAD_PATH;
    if (known !== null && TEST_FILE.test(known)) continue;

    const prose = known !== null && PROSE_FILE.test(known);
    const sql = known !== null && SQL_FILE.test(known);
    const code = known === null || CODE_FILE.test(known);
    const script = known === null || SCRIPT_PATH.test(known);
    const comments: CommentStyle = sql
      ? "sql"
      : known !== null && C_STYLE_COMMENTS.test(known)
        ? "c"
        : "hash";

    for (const hunk of file.hunks) {
      const isCommand = prose ? commandLinesOfProse(hunk) : null;
      hunk.forEach(({ added, text }, at) => {
        if (isCommand !== null && isCommand[at] !== true) return;
        if (isCommentLine(text, comments)) return;
        if (code && fsRecursiveRemoveAt(hunk, at)) add("recursive-delete", path, text);
        if (chainedOrmDeleteAt(hunk, at)) add("destructive-sql", path, text);
        if (!added) return;
        if ((sql ? DESTRUCTIVE_SQL_ANY_CASE : DESTRUCTIVE_SQL).test(text) || ORM_DELETE.test(text))
          add("destructive-sql", path, text);
        if (matchesAny(SHELL_RECURSIVE_DELETE, text)) add("recursive-delete", path, text);
        if ((script || prose) && matchesAny(LIVE_DATA_COMMAND, text))
          add("live-data-script", path, text);
      });
    }
  }
  return { reasons };
}

const KIND_WORDS: Record<DiffRiskKind, string> = {
  "migration-folder": "a file in a migration folder",
  "destructive-sql": "SQL that drops, deletes or truncates",
  "recursive-delete": "a recursive deletion of files",
  "live-data-script": "a script that changes live data",
};

/** How many files are named for one kind before the rest is counted. */
const MAX_PATHS_PER_KIND = 3;

/**
 * One sentence part per kind, with the files, for a review body or a log line. It holds paths
 * only: a matched line is the author's text and could carry a mention or markup.
 */
export function describeDiffRisk(risk: DiffRisk): string {
  const kinds = [...new Set(risk.reasons.map((reason) => reason.kind))];
  return kinds
    .map((kind) => {
      const paths = risk.reasons
        .filter((reason) => reason.kind === kind)
        .map((reason) => reason.path.replace(/[`\r\n]/g, ""));
      const shown = paths.slice(0, MAX_PATHS_PER_KIND).map((path) => `\`${path}\``);
      const more = paths.length - shown.length;
      return `${KIND_WORDS[kind]} (${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})`;
    })
    .join("; ");
}
