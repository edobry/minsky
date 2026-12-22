/**
 * Puts the question about database cost right behind the diff (mt#5943).
 *
 * As one of 23 failure modes in the system prompt it had no effect with
 * `claude-sonnet-4-6`: the July change that writes 250 times too many rows was missed in
 * 2 of 2 replays with and without it. So code finds the statements in the added lines,
 * and the reviewer has to say how often they run.
 *
 * Finds Drizzle calls and SQL text by their wording. It does not find a query behind a
 * repository call; the reviewer still has the general instruction for that.
 *
 * The section stands outside the fence for untrusted content, so it must not quote the
 * diff: it holds line numbers, a fixed word per statement, and paths of plain characters.
 */
import { parseUnifiedDiff } from "@minsky/domain/utils/parse-diff";

const STATEMENTS: readonly [kind: string, pattern: RegExp][] = [
  ["upsert", /\.onConflictDoUpdate\(|\bDO UPDATE\b/],
  ["insert", /\.insert\(|\bINSERT INTO\b/],
  ["update", /\bUPDATE\s+\S+\s+SET\b|\.update\(\w*[Tt]able\w*\)/],
  ["delete", /\bDELETE FROM\b|\.delete\(\w*[Tt]able\w*\)/],
  ["read", /\.select(?:Distinct)?\(/],
  ["raw SQL", /\.execute\(/],
];
/** Service code with a path of plain characters. Scripts are started by hand. */
const CODE_FILE = /^[\w./@-]+\.(?:ts|tsx|js|mjs)$/;
const OTHER_FILE = /\.(?:test|spec)\.|(?:^|\/)(?:tests?|scripts|evals|__fixtures__|eslint-rules)\//;
const COMMENT = /^\s*(?:\/\/|\*|\/\*)/;
const MAX_LISTED = 20;

export interface DatabaseStatement {
  file: string;
  line: number;
  kind: string;
}

/** The added lines of a unified diff that start a database statement. */
export function findAddedDatabaseStatements(diff: string): DatabaseStatement[] {
  const found: DatabaseStatement[] = [];
  for (const { path, hunks } of parseUnifiedDiff(diff)) {
    if (!CODE_FILE.test(path) || OTHER_FILE.test(path)) continue;
    for (const { newLine, side, content } of hunks.flatMap((hunk) => hunk.lines)) {
      if (side !== "RIGHT" || newLine === null || COMMENT.test(content)) continue;
      const kind = STATEMENTS.find(([, pattern]) => pattern.test(content))?.[0];
      if (kind) found.push({ file: path, line: newLine, kind });
    }
  }
  return found;
}

/** Null when the diff adds no database statement. */
export function buildDatabaseAccessSection(diff: string): string | null {
  const statements = findAddedDatabaseStatements(diff);
  if (statements.length === 0) return null;
  const listed = statements
    .slice(0, MAX_LISTED)
    .map(({ file, line, kind }) => `- ${file}:${line}: ${kind}`);
  const rest = statements.length - listed.length;
  if (rest > 0) listed.push(`- and ${rest} more`);

  return `## Database statements added in this diff

${listed.join("\n")}

Before you conclude, answer two questions for each statement. Use \`read_file\` if you have it.

1. Who runs it, and how often: once per user action, or again and again (an ingest, a sync, a sweep, a poll)?
2. If again and again: what does one more run cost when almost nothing is new? Count the statements, the rows written and the rows read. One statement per item, stored rows written again unchanged, or everything read again is "Right rows, needless database work" from your instructions, and it is BLOCKING. "Safe to run again" and "idempotent" do not answer this question.

Put the answer in your conclusion in one sentence, also when nothing is wrong.`;
}
