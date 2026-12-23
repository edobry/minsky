/**
 * Allowlist shape and validation shared by the coverage-invariant scripts
 * (`test-reachability.ts`, `typecheck-coverage.ts`).
 *
 * Each script owns its own allowlist contents and its own matching semantics
 * (`isAllowlisted` differs between them); only the entry shape and the
 * "every hole records WHY" validation are common.
 */

/**
 * A path prefix deliberately, or knowingly, left out of a coverage invariant.
 *
 * `reason` is REQUIRED and must be non-empty: the point of an allowlist is
 * that a hole is a RECORDED decision rather than an oversight, so an entry that
 * does not say why is itself a failure (see `validateAllowlist`).
 */
export interface AllowlistEntry {
  /** Repo-relative path prefix. Directory prefixes should end with `/`. */
  readonly prefix: string;
  /** Why this is excluded. Must be non-empty. */
  readonly reason: string;
  /** Task that will retire the exclusion, when it is temporary rather than permanent. */
  readonly tracking?: string;
}

export interface AllowlistProblem {
  readonly index: number;
  readonly prefix: string;
  readonly problem: string;
}

/**
 * Reject allowlist entries that do not record WHY the hole exists.
 *
 * An entry with a blank reason is the exact thing the allowlist is meant to
 * prevent — an undocumented hole that reads as a decision.
 */
export function validateAllowlist(entries: readonly AllowlistEntry[]): AllowlistProblem[] {
  const problems: AllowlistProblem[] = [];
  entries.forEach((entry, index) => {
    if (entry.prefix.trim() === "") {
      problems.push({ index, prefix: entry.prefix, problem: "empty prefix" });
    }
    if (entry.reason.trim() === "") {
      problems.push({ index, prefix: entry.prefix, problem: "missing or empty reason" });
    }
  });
  return problems;
}
