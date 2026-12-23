#!/usr/bin/env bun
// Pure detector (mt#2353): does a PR's changed-file set touch a "deploy surface" —
// a file whose change alters WHAT gets deployed or HOW, such that the post-merge
// deploy can fail (Dockerfile breakage, config-as-code resolution error, crash on
// start) in a way no pre-merge check catches?
//
// Consumed by:
//   - require-deploy-verification-before-merge.ts (PreToolUse merge gate)
//   - deploy-verification-after-merge.ts          (PostToolUse post-merge reminder)
//
// The surface list is the mt#2353 spec's enumerated minimum plus deploy workflows.
// Kept as an exported constant so the trigger set lives in ONE place.
//
// @see mt#2353 — this task (close the mt#1459 execution-evidence coverage hole for
//   deploy/infra PRs that add no test files)
// @see mt#2345 — originating incident: infra/index.ts + services/reviewer/railway.json
//   were merged + applied while the reviewer service crash-looped; reported DONE on
//   `pulumi up` exit-0 (the action) rather than a verified-healthy deploy (the outcome).
//
// mt#2647: `DEPLOY_SURFACE_PATTERNS` / `isDeploySurfaceFile` moved to
// `packages/domain/src/deployment/deploy-surface.ts` (the canonical source)
// and are re-exported here so this hook and the `session.pr.drive` MCP
// tool's postMerge deploy-watch mode share ONE pattern list — they can no
// longer drift apart.

import type { PrFile } from "./require-execution-evidence-before-merge";
import {
  DEPLOY_SURFACE_PATTERNS,
  findAffectedServices,
  isDeploySurfaceFile,
  isLocalAppDeploySurfaceFile,
} from "../../packages/domain/src/deployment/deploy-surface";
import {
  listDeployableServices,
  listServicesWithDeployConfig,
} from "../../packages/domain/src/deployment/service-resolver";

// mt#5002: `findAffectedServices` and `listServicesWithDeployConfig` are re-exported
// so the post-merge reminder can NAME the services a merge affects rather than
// leaving the agent to pick one. `isDeploySurfaceFile` answers "is this file in
// the set"; only `findAffectedServices` answers "which service" — and an agent
// answering the second question by reasoning about consumers picked `cockpit`
// for a file the map attributes to `minsky-mcp`, twice (2026-09-04, 2026-09-09).
export {
  DEPLOY_SURFACE_PATTERNS,
  findAffectedServices,
  isDeploySurfaceFile,
  isLocalAppDeploySurfaceFile,
  listDeployableServices,
  listServicesWithDeployConfig,
};

/**
 * Filter a PR's changed files to the deploy-surface ones.
 *
 * TWO independent checks, either of which qualifies a file:
 *   1. `isDeploySurfaceFile(f.filename)` — runs UNCONDITIONALLY for every
 *      entry, regardless of `status` or `previous_filename`. This is what
 *      covers `removed` (and `added`/`modified`/etc.): a file's own
 *      `filename` is ALWAYS present per GitHub's PR-files API, deletion
 *      included — deleting a deploy-config file is a deploy-impacting
 *      change too, and this check alone classifies it correctly with zero
 *      dependency on `previous_filename`.
 *   2. `isDeploySurfaceFile(f.previous_filename)` — an ADDITIONAL check that
 *      only ever matters for a `renamed`/`copied` entry (the one status pair
 *      where GitHub actually populates `previous_filename` with a real
 *      path). It exists so a rename AWAY from a deploy surface — e.g.
 *      `Dockerfile` → `Dockerfile.bak` — still counts as a deploy change
 *      even though the NEW filename no longer matches.
 *
 * mt#2809 root-cause fix: check 2 used to be guarded by
 * `f.previous_filename !== undefined`. At runtime `previous_filename` is
 * `null` (not `undefined`) for every NON-renamed file — see the `PrFile` doc
 * comment in `./pr-context` for why — so `null !== undefined` evaluated to
 * `true` and fed `null` straight into `isDeploySurfaceFile`, crashing
 * `normalisePath` on ~every file in ~every PR (observed: 8/8 and 10/10
 * merges). `isDeploySurfaceFile` is now itself null-safe (returns `false`
 * for a non-string input, per `packages/domain/src/deployment/deploy-surface.ts`),
 * so the explicit presence check is no longer needed at all: calling it
 * unconditionally is both simpler and correct — a `null`/`undefined`
 * `previous_filename` (every status OTHER than renamed/copied, including
 * `removed`) naturally evaluates check 2 to `false` and falls through to
 * check 1, which is unaffected. See the "classifies via filename regardless
 * of previous_filename value" test in the sibling `.test.ts` for an explicit
 * proof this does not regress removed-file handling.
 */
export function findDeploySurfaceFiles(files: PrFile[]): string[] {
  return files
    .filter((f) => isDeploySurfaceFile(f.filename) || isDeploySurfaceFile(f.previous_filename))
    .map((f) => f.filename);
}

/**
 * Filter a PR's changed files to the LOCAL-APP (cockpit-tray binary)
 * deploy-surface ones (mt#2976). Mirrors `findDeploySurfaceFiles` exactly (same
 * two-check filename / previous_filename logic), keyed on the local-app pattern
 * set so the tray surface is detected independently of the Railway one.
 */
export function findLocalAppDeploySurfaceFiles(files: PrFile[]): string[] {
  return files
    .filter(
      (f) =>
        isLocalAppDeploySurfaceFile(f.filename) || isLocalAppDeploySurfaceFile(f.previous_filename)
    )
    .map((f) => f.filename);
}
