/**
 * Whether a running service is behind the checkout it runs from: the checkout
 * holds a change the running process would pick up and has not.
 *
 * Which changes count depends on how the service takes on new code, so the
 * caller says (`restartFiles`). A daemon restarted from the checkout counts
 * what restarts that daemon; a hosted service, rebuilt by a deploy, counts its
 * deploy surface (`findAffectedServices`, the default). A process on an older
 * commit with no such change in between is not behind.
 */

import type { CommitContainmentCheck } from "./build-identity";
import { findAffectedServices } from "./deploy-surface";

export type CheckoutStaleness =
  /** Nothing that counts for the service differs between the two commits. */
  | { state: "current" }
  /** `files` are the differing files that count. */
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
  /**
   * The subset of the changed files that leaves the running process behind.
   * Absent: the service's deploy surface.
   */
  restartFiles?: (changedFiles: readonly string[]) => string[] | Promise<string[]>;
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
  const counted = input.restartFiles
    ? await input.restartFiles(files)
    : files.filter((file) => findAffectedServices([file], [service]).services.length > 0);
  if (counted.length === 0) return { state: "current" };
  return { state: "behind", files: counted };
}
