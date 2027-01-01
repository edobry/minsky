import {
  checkCloudCheckoutContinuity,
  type CloudCheckoutContinuityExpectation,
} from "./checkout-continuity";
import type { ConfirmedCloudWorkspace } from "./workspace-launch";

export interface CloudWorkspaceVerifiedAssignment {
  readonly workspace: ConfirmedCloudWorkspace;
  readonly launchId: string;
  readonly brief: string;
}

function assignmentBrief(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0");
}

/**
 * Map a trusted continuity expectation and an independent worker observation to a
 * launcher assignment, or withhold when continuity is not verified.
 *
 * The caller must build `expectation` for this exact `workspace` and `launchId`
 * (including matching `checkout.runId` and controller session identity). The helper
 * does not re-bind identifiers beyond continuity verification.
 */
export function verifiedAssignmentFromCheckoutContinuity(
  workspace: ConfirmedCloudWorkspace,
  launchId: string,
  expectation: CloudCheckoutContinuityExpectation,
  observation: unknown,
  brief: string
): CloudWorkspaceVerifiedAssignment | null {
  if (!assignmentBrief(brief)) return null;
  let result;
  try {
    result = checkCloudCheckoutContinuity(expectation, observation);
  } catch {
    // intentional-swallow: untrusted observation input must never abort dispatch orchestration
    return null;
  }
  if (result.status !== "verified") return null;
  return Object.freeze({
    workspace: Object.freeze({ ...workspace }),
    launchId,
    brief,
  });
}
