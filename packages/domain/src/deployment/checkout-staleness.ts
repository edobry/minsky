/**
 * Whether a running service is behind the checkout it runs from: the checkout
 * holds a change to the service's deploy surface that the running process
 * does not.
 *
 * "Touches the service's deploy surface" is `findAffectedServices`, the
 * predicate the post-merge deploy check uses to decide that a merge must be
 * verified against the service, and the one the reviewer's own restart rule
 * uses. A process on an older commit with no such change in between is not
 * behind: restarting it would run the same code.
 */

import type { CommitContainmentCheck } from "./build-identity";
import { findAffectedServices } from "./deploy-surface";

export type CheckoutStaleness =
  /** Nothing the service is built from differs between the two commits. */
  | { state: "current" }
  /** `files` are the deploy-surface files that differ. */
  | { state: "behind"; files: string[] }
  /** The comparison could not be made; `reason` says which half was missing. */
  | { state: "unknown"; reason: string };

export interface CheckoutStalenessInput {
  /** The service's name in `services/<name>/deploy.config.ts` and the deploy-surface map. */
  service: string;
  /** The commit the running process reports, or null when it reports none. */
  runningCommit: string | null;
  /** HEAD of the checkout the service runs from, or null when git could not say. */
  checkoutHead: string | null;
  contains: CommitContainmentCheck;
  /** Files differing between two commits, or null when git could not say. */
  changedFiles: (from: string, to: string) => Promise<string[] | null>;
}

/** Same commit, allowing either side to be an abbreviated SHA. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

export async function assessCheckoutStaleness(
  input: CheckoutStalenessInput
): Promise<CheckoutStaleness> {
  const { service, runningCommit, checkoutHead } = input;
  if (runningCommit === null) {
    return { state: "unknown", reason: "the service does not report its commit" };
  }
  if (checkoutHead === null) {
    return { state: "unknown", reason: "the checkout's HEAD could not be read" };
  }
  if (sameCommit(runningCommit, checkoutHead)) return { state: "current" };

  // A process started from a commit that already contains the checkout's HEAD
  // (the checkout was moved back since) has nothing to pick up from it.
  if ((await input.contains(checkoutHead, runningCommit)) === true) return { state: "current" };

  const files = await input.changedFiles(runningCommit, checkoutHead);
  if (files === null) {
    return {
      state: "unknown",
      reason: `git could not compare ${runningCommit} with ${checkoutHead} in this checkout`,
    };
  }
  const affected = findAffectedServices(files, [service]);
  if (!affected.services.includes(service)) return { state: "current" };
  return {
    state: "behind",
    files: affected.matchedFiles.filter(
      (file) => findAffectedServices([file], [service]).services.length > 0
    ),
  };
}
