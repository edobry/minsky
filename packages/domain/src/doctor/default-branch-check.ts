/**
 * The default-branch project check (mt#6327): does the repository of the
 * project the doctor is pointed at meet the standard for its default branch?
 *
 * Called by `runProjectDoctorChecks` (`project-checks.ts`), which `config
 * doctor` runs for every project it is pointed at, so nobody has to remember
 * to look. The standard is `default-branch-standard.ts`; the read is
 * `default-branch-live.ts`, made with the configured `github.token`.
 *
 * Statuses, so that the three outcomes of a read never merge:
 *
 *   meets the standard                         → pass
 *   less than the standard, or no rule         → error
 *   … with a recorded `notProtectedReason`     → warning, showing the reason
 *   refused by GitHub on the current plan      → error (warning with a reason)
 *   could not be read                          → warning; never a pass
 *   `origin` is not on github.com              → warning; nothing is read
 *   a declaration with an unknown key          → warning; the branch is not judged
 *
 * Pure over its injected deps; nothing here writes.
 */

import { getErrorMessage } from "../errors/index";
import {
  PLAN_REFUSED_PHRASE,
  describeVerdict,
  evaluateProtection,
  type DefaultBranchRead,
  type RepositoryProfile,
} from "./default-branch-standard";
import {
  PROJECT_CHECKS,
  type Deps,
  type ProjectDoctorDiagnostic,
  type ProjectDoctorInput,
} from "./types";

export const PROTECT_COMMAND = "bun scripts/protect-default-branch.ts";
const REASON_KEY = "repository.defaultBranchProtection.notProtectedReason";

const GITHUB_ORIGIN = /(?:^|@|\/\/)github\.com[:/]/i;

/** Is this `origin` address on github.com? */
export function isGitHubOrigin(origin: string): boolean {
  return GITHUB_ORIGIN.test(origin);
}

function remedy(ownerRepo: string): string {
  return `From a Minsky checkout, \`${PROTECT_COMMAND} ${ownerRepo}\` previews and \`--execute\` applies; if this is a decision, record why under \`${REASON_KEY}\` in the project's .minsky/config.yaml.`;
}

export async function defaultBranchCheck(
  input: ProjectDoctorInput,
  deps: Pick<Deps, "readDefaultBranch" | "readOriginUrl">,
  ownerRepo: string | null
): Promise<ProjectDoctorDiagnostic> {
  const check = PROJECT_CHECKS.defaultBranch;
  const warning = (message: string): ProjectDoctorDiagnostic => ({
    check,
    status: "warning",
    scope: "project",
    message,
  });
  if (!ownerRepo) {
    return warning(
      "No repository identity to read the default branch's rules for (see Repository Identity)."
    );
  }
  // `ownerRepo` can come from an origin on any host: the same name on GitHub is another repository.
  let origin: string | null;
  try {
    origin = deps.readOriginUrl(input.workspacePath);
  } catch {
    // intentional-swallow: an unreadable origin is the same as none, as in the identity check.
    origin = null;
  }
  if (origin && !isGitHubOrigin(origin)) {
    return warning(
      `The origin of this project is not on github.com; the default branch's rules of ${ownerRepo} were not read.`
    );
  }
  const token = input.config.github?.token?.trim();
  if (!token) {
    return warning(
      `No \`github.token\` is configured; the default branch's rules of ${ownerRepo} were not read.`
    );
  }
  const profile: RepositoryProfile = input.config.repository?.defaultBranchProtection ?? {};
  let read: DefaultBranchRead;
  try {
    read = await deps.readDefaultBranch(ownerRepo, token);
  } catch (error) {
    return warning(
      `The default branch's rules of ${ownerRepo} could not be read: ${getErrorMessage(error)}`
    );
  }
  const verdict = evaluateProtection(read, profile);
  const branch = read.kind === "read" ? read.defaultBranch : null;
  const message = describeVerdict(ownerRepo, branch, verdict)
    .map((line) => line.trim())
    .join(" ");
  const reason = profile.notProtectedReason?.trim();

  switch (verdict.kind) {
    case "compliant":
      return { check, status: "pass", scope: "project", message };
    case "undetermined":
      return warning(message);
    case "drift":
    case "plan-refused":
      if (reason) return warning(`${message} Recorded reason: ${reason}`);
      return {
        check,
        status: "error",
        scope: "project",
        message,
        suggestion:
          verdict.kind === "plan-refused"
            ? `${PLAN_REFUSED_PHRASE}: change the plan, make the repository public, or record the decision under \`${REASON_KEY}\`.`
            : remedy(ownerRepo),
      };
  }
}
