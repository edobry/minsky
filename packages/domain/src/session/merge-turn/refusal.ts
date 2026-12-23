/** What somebody reads when a merge was refused: what fails, who takes part, what to do. */
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { MergeTarget } from "../../repository/index";
import type { CheckFailure, Verdict } from "./combination-check";
import { MergeRefusedError, NOTHING_MERGED } from "./patience";

const MOST_FAILURES = 10;
const MOST_DETAILS = 5;
const MOST_COMMITS = 5;
const LONGEST_LINE = 300;

const MORE = "More: docs/merge-check.md";

function shorten(line: string): string {
  return line.length <= LONGEST_LINE ? line : `${safeTruncate(line, LONGEST_LINE)}...`;
}

/** The first `most` lines, and how many more there are. */
function firstOf(lines: string[], most: number, indent: string): string[] {
  const shown = lines.slice(0, most).map((line) => `${indent}${shorten(line)}`);
  const left = lines.length - most;
  return left > 0 ? [...shown, `${indent}and ${left} more`] : shown;
}

function describeFailure({ check, what, details, baseCommits }: CheckFailure): string {
  return [
    `- ${check}: ${shorten(what)}`,
    ...firstOf(details, MOST_DETAILS, "    "),
    ...(baseCommits.length > 0
      ? ["  Takes part on the other side:", ...firstOf(baseCommits, MOST_COMMITS, "    ")]
      : []),
  ].join("\n");
}

/** The refusal that a verdict asks for, or undefined when the merge may go on. */
export function describeRefusal(
  verdict: Verdict,
  pullRequest: number,
  { baseRef, baseSha }: MergeTarget
): MergeRefusedError | undefined {
  const base = `${baseRef} (${baseSha.slice(0, 9)})`;
  if (verdict.outcome === "failed") {
    const failures = verdict.failures.slice(0, MOST_FAILURES).map(describeFailure);
    const left = verdict.failures.length - failures.length;
    return new MergeRefusedError(
      "combination-fails",
      [
        `PR #${pullRequest} would break ${base}. These fail with both together, and not without it:`,
        ...failures,
        ...(left > 0 ? [`and ${left} more`] : []),
        ...verdict.notes.map((note) => `Note: ${shorten(note)}`),
        `${NOTHING_MERGED} Bring ${baseRef} into the branch (session_update), repair it there, ` +
          `push, and merge again. ${MORE}`,
      ].join("\n")
    );
  }
  if (verdict.outcome === "did-not-run") {
    return new MergeRefusedError(
      "check-did-not-run",
      `The check of PR #${pullRequest} together with ${base} has no result: ${verdict.reason}\n` +
        `That is not a pass. ${NOTHING_MERGED} Try again. If it stays like this, bring ${baseRef} ` +
        `into the branch (session_update): a branch that has all of it needs no check. ` +
        `If no merge gets through, tell the person who runs this machine, who can switch the ` +
        `check off. ${MORE}`
    );
  }
  return undefined;
}
