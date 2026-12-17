/**
 * Git-backed {@link CommitContainmentCheck} (mt#5327), run in the current
 * working directory's checkout. Separate from `build-identity.ts` so that
 * module stays free of I/O.
 */

import { log } from "@minsky/shared/logger";
import type { CommitContainmentCheck } from "./build-identity";

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const GIT_ANCESTRY_TIMEOUT_MS = 10_000;

/**
 * `git merge-base --is-ancestor`: exit 0 = contained, 1 = not contained,
 * anything else (unknown commit, no repository) = null.
 */
export const gitCommitContains: CommitContainmentCheck = async (ancestor, descendant) => {
  if (!SHA_PATTERN.test(ancestor) || !SHA_PATTERN.test(descendant)) return null;
  const proc = Bun.spawnSync(["git", "merge-base", "--is-ancestor", ancestor, descendant], {
    stdout: "ignore",
    stderr: "pipe",
    timeout: GIT_ANCESTRY_TIMEOUT_MS,
  });
  if (proc.exitCode === 0) return true;
  if (proc.exitCode === 1) return false;
  log.debug("deployment: commit containment check failed", {
    ancestor,
    descendant,
    exitCode: proc.exitCode,
    stderr: proc.stderr.toString().trim(),
  });
  return null;
};
