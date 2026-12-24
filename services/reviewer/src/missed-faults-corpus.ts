/**
 * Row type, validation and loader for `eval/corpus/missed-faults-v1.jsonl`: faults
 * that the first review of a merged pull request let through, each with a checked
 * verdict. See `eval/corpus/README.md`.
 *
 * Unlike `eval-corpus.ts`, a bad row is never skipped: the loader refuses the file
 * and names the row, because a silently dropped row changes what a score means.
 *
 * No file I/O: callers read the file and pass its text in.
 */

import { z } from "zod";

export const MISSED_FAULT_VERDICTS = [
  "REAL-SERIOUS",
  "REAL-MINOR",
  "FALSE",
  "UNDECIDED",
  "PRE-EXISTING",
] as const;

export type MissedFaultVerdict = (typeof MISSED_FAULT_VERDICTS)[number];

export const MISSED_FAULT_KINDS = [
  "logic",
  "error-handling",
  "data-loss",
  "security",
  "concurrency",
  "test-does-not-test",
  "docs-or-comment-wrong",
  "config-or-deploy",
  "performance",
  "other",
] as const;

const text = z.string().min(1);
const lineNumber = z.number().int().positive();

const rowSchema = z.strictObject({
  /** Stable row id: `pr-<number>-mf<number of the case in the drawn sample>`. */
  id: text,
  corpusVersion: z.literal("v1"),
  source: z.literal("fresh-review-checked"),
  prNumber: z.number().int().positive(),
  mergeCommit: z.string().regex(/^[0-9a-f]{40}$/),
  /** Model that gave the pull request its first review, which missed this. */
  firstReviewModel: text,
  finding: z.strictObject({
    file: text,
    line: lineNumber,
    lineEnd: lineNumber.nullable(),
    summary: text,
    details: text,
  }),
  check: z.strictObject({
    verdict: z.enum(MISSED_FAULT_VERDICTS),
    kind: z.enum(MISSED_FAULT_KINDS),
    checkedAt: z.iso.datetime(),
    /** Verdict of the second check, given the claim alone; null if there was none. */
    claimOnlyVerdict: z.enum(MISSED_FAULT_VERDICTS).nullable(),
  }),
  /** The file at the merge commit, 80 lines each way around `finding.line`. */
  codeContextWindow: text,
});

export type MissedFaultRow = z.infer<typeof rowSchema>;

export type MissedFaultValidation =
  | { ok: true; row: MissedFaultRow }
  | { ok: false; error: string };

/** Validate one parsed row. A refusal names the row's id and every bad field. */
export function validateMissedFaultRow(value: unknown): MissedFaultValidation {
  const result = rowSchema.safeParse(value);
  if (result.success) return { ok: true, row: result.data };

  const id =
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
      ? value.id
      : "(no id)";
  const problems = result.error.issues
    .map((issue) => `${issue.path.join(".") || "(row)"}: ${issue.message}`)
    .join("; ");
  return { ok: false, error: `row ${id}: ${problems}` };
}

/** Parse the JSONL text of the corpus. Throws on the first bad line or repeated id. */
export function loadMissedFaults(jsonl: string): MissedFaultRow[] {
  const rows: MissedFaultRow[] = [];
  const seen = new Set<string>();
  const lines = jsonl.split("\n");

  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err: unknown) {
      throw new Error(`missed-faults corpus line ${index + 1}: not valid JSON`, { cause: err });
    }

    const validation = validateMissedFaultRow(parsed);
    if (!validation.ok) {
      throw new Error(`missed-faults corpus line ${index + 1}: ${validation.error}`);
    }
    if (seen.has(validation.row.id)) {
      throw new Error(`missed-faults corpus line ${index + 1}: repeated id ${validation.row.id}`);
    }
    seen.add(validation.row.id);
    rows.push(validation.row);
  }

  return rows;
}
