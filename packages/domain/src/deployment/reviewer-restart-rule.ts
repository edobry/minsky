/**
 * Which changed files make a reviewer run from a git checkout restart. The reviewer's own staleness
 * exit (`services/reviewer/src/staleness-exit.ts`) decides with this function, and its status card
 * and the check after a merge with the rule behind it (`restart-rule.ts`).
 */

import { filesThatRestart } from "./restart-rule";

/** The changed files the reviewer loads, by the imports in the checkout it runs from. */
export function filesThatStaleTheReviewer(changedFiles: readonly string[]): string[] {
  return filesThatRestart("reviewer", changedFiles);
}
