/**
 * Which changed files make a reviewer run from a git checkout restart. The
 * reviewer's own staleness exit (`services/reviewer/src/staleness-exit.ts`,
 * which explains the choice) and the cockpit's Reviewer card both decide with
 * this function (mt#5532).
 */

import { findAffectedServices } from "./deploy-surface";

/** This service's name in `services/<name>/deploy.config.ts` and in the deploy-surface map. */
const SERVICE_NAME = "reviewer";

/**
 * Source of any workspace package, named in the deploy-surface map or not. The
 * map lists the packages by name, and the reviewer loads whatever `@minsky/*`
 * resolves to; a package added later would be loaded before anyone listed it,
 * and the only sign would be a reviewer serving old code.
 */
const WORKSPACE_PACKAGE_SOURCE = /^packages\/[^/]+\/src\//;

/**
 * The changed files that make a running reviewer stale: everything the deploy
 * surface attributes to the reviewer, plus any workspace package's source.
 */
export function filesThatStaleTheReviewer(changedFiles: readonly string[]): string[] {
  return changedFiles.filter(
    (file) =>
      WORKSPACE_PACKAGE_SOURCE.test(file) ||
      findAffectedServices([file], [SERVICE_NAME]).services.length > 0
  );
}
