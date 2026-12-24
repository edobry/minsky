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
 *    `db.delete(` / `tx.delete(`.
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
 *  - Lines that are only a comment (`//`, `*`, `#`, and `--` in SQL), for the same reason.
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
const ORM_DELETE = /\b(?:db|tx|trx)\s*\.\s*delete\s*\(/;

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
  /** New path, and the old one when the file was renamed or deleted. */
  paths: string[];
  /** Each hunk's lines as the new file has them: context and added, no removed lines. */
  hunks: HunkLine[][];
}

/** `a/P b/P` gives P. A rename has two different halves and is read from its `rename` lines. */
function pathFromHeader(rest: string): string | null {
  const length = (rest.length - 5) / 2;
  if (Number.isInteger(length) && length > 0) {
    const path = rest.slice(2, 2 + length);
    if (rest === `a/${path} b/${path}`) return path;
  }
  return null;
}

function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | null = null;
  let hunk: HunkLine[] | null = null;
  const addPath = (path: string) => {
    if (file !== null && path !== "/dev/null" && !file.paths.includes(path)) file.paths.push(path);
  };
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // Inside a hunk every line begins with a space, `+`, `-` or `\`, so this is always a header.
    if (line.startsWith("diff --git ")) {
      file = { paths: [], hunks: [] };
      hunk = null;
      files.push(file);
      const path = pathFromHeader(line.slice("diff --git ".length));
      if (path !== null) addPath(path);
      continue;
    }
    if (file === null) continue;
    if (line.startsWith("@@")) {
      hunk = [];
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) {
      if (line.startsWith("+++ b/")) addPath(line.slice(6));
      else if (line.startsWith("--- a/")) addPath(line.slice(6));
      else if (line.startsWith("rename from ")) addPath(line.slice(12));
      else if (line.startsWith("rename to ")) addPath(line.slice(10));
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

/** A line that is only a comment runs nothing. `#!` is a shebang. In SQL a comment begins with `--`. */
function isCommentLine(text: string, sql: boolean): boolean {
  const trimmed = text.trim();
  if (sql) return trimmed.startsWith("--");
  return /^(?:\/\/|\/\*|\*|#(?!!))/.test(trimmed);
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
    const path = file.paths[0];
    if (path === undefined) continue;
    const inMigrations = file.paths.find((one) => MIGRATION_FOLDER.test(one));
    if (inMigrations !== undefined) add("migration-folder", inMigrations);
    if (TEST_FILE.test(path)) continue;

    const prose = PROSE_FILE.test(path);
    const sql = SQL_FILE.test(path);
    const code = CODE_FILE.test(path);
    const script = SCRIPT_PATH.test(path);

    for (const hunk of file.hunks) {
      const isCommand = prose ? commandLinesOfProse(hunk) : null;
      hunk.forEach(({ added, text }, at) => {
        if (isCommand !== null && isCommand[at] !== true) return;
        if (isCommentLine(text, sql)) return;
        if (code && fsRecursiveRemoveAt(hunk, at)) add("recursive-delete", path, text);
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
