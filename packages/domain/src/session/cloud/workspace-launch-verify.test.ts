import { describe, expect, test } from "bun:test";
import type { ConfirmedCloudWorkspace } from "./workspace-launch";
import {
  BASE_REVISION,
  COMMIT_2,
  MODIFIED_WORKTREE,
  RUN_2,
  STAGED_INDEX,
  firstAssignmentContinuityFixture,
  makeLaunchVerifyFirstExpectation,
  makeLaunchVerifyObservation,
  makeLaunchVerifyPriorState,
  makeLaunchVerifyResumeExpectation,
} from "./workspace-launch-verify.fixtures";
import { verifiedAssignmentFromCheckoutContinuity } from "./workspace-launch-verify";

const BRIEF = "assignment brief marker";
const WORKSPACE: ConfirmedCloudWorkspace = {
  provider: "codex-cloud",
  workspaceId: "workspace-one",
  environmentId: "env-one",
  initialLaunchId: "setup-one",
  conversationId: "11111111-2222-4333-8444-555555555555",
};
const LAUNCH_ID = "assignment-one";

describe("verifiedAssignmentFromCheckoutContinuity", () => {
  test("returns a frozen assignment for a verified first checkout", () => {
    const assignment = verifiedAssignmentFromCheckoutContinuity(
      WORKSPACE,
      LAUNCH_ID,
      makeLaunchVerifyFirstExpectation(),
      makeLaunchVerifyObservation(),
      BRIEF
    );
    expect(assignment).toEqual({ workspace: WORKSPACE, launchId: LAUNCH_ID, brief: BRIEF });
    if (!assignment) throw new Error("expected assignment");
    expect(Object.isFrozen(assignment)).toBe(true);
    expect(Object.isFrozen(assignment.workspace)).toBe(true);
  });

  test("returns an assignment for verified resume continuity", () => {
    const prior = makeLaunchVerifyPriorState();
    const assignment = verifiedAssignmentFromCheckoutContinuity(
      WORKSPACE,
      LAUNCH_ID,
      makeLaunchVerifyResumeExpectation(),
      makeLaunchVerifyObservation({
        runId: RUN_2,
        version: "live-v2",
        revision: COMMIT_2,
        index: STAGED_INDEX,
        worktree: MODIFIED_WORKTREE,
        clean: false,
      }),
      BRIEF
    );
    expect(assignment?.brief).toBe(BRIEF);
    expect(prior.revision).toBe(COMMIT_2);
  });

  test("withholds when continuity conflicts or is unavailable", () => {
    const expectation = makeLaunchVerifyFirstExpectation();
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        expectation,
        makeLaunchVerifyObservation({ revision: COMMIT_2 }),
        BRIEF
      )
    ).toBeNull();

    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(
      verifiedAssignmentFromCheckoutContinuity(WORKSPACE, LAUNCH_ID, expectation, proxy, BRIEF)
    ).toBeNull();
  });

  test("withholds on blank briefs and never echoes observation text", () => {
    const observation = makeLaunchVerifyObservation();
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        makeLaunchVerifyFirstExpectation(),
        observation,
        "   "
      )
    ).toBeNull();
    expect(JSON.stringify(observation)).not.toContain(BRIEF);
    expect(firstAssignmentContinuityFixture().observation.checkout.revision).toBe(BASE_REVISION);
  });
});
