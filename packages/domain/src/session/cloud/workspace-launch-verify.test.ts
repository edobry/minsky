import { describe, expect, test } from "bun:test";
import type { ConfirmedCloudWorkspace } from "./workspace-launch";
import {
  BASE_REVISION,
  COMMIT_2,
  FILE_MARKER,
  MODIFIED_WORKTREE,
  RUN_2,
  STAGED_INDEX,
  WORKER_ROOT,
  makeLaunchVerifyFirstExpectation,
  makeLaunchVerifyObservation,
  makeLaunchVerifyResumeExpectation,
} from "./workspace-launch-verify.fixtures";
import { verifiedAssignmentFromCheckoutContinuity } from "./workspace-launch-verify";

const BRIEF = "assignment brief marker";
const SENTINEL_PATH = "/private/sentinel-worker/secret-dir";
const SENTINEL_MESSAGE = "SENTINEL_SECRET_WORKER_TEXT_9918";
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
    const serialized = JSON.stringify(assignment);
    expect(serialized).not.toContain(WORKER_ROOT);
    expect(serialized).not.toContain(FILE_MARKER);
  });

  test("returns an assignment for verified resume continuity", () => {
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
  });

  test("withholds resume continuity when work was reset to base", () => {
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        makeLaunchVerifyResumeExpectation(),
        makeLaunchVerifyObservation({ runId: RUN_2, version: "live-v2", revision: BASE_REVISION }),
        BRIEF
      )
    ).toBeNull();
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

  test.each([
    ["null", null],
    ["undefined", undefined],
    ["string", "not-an-object"],
    ["number", 42],
    ["array", []],
    ["empty-object", {}],
  ] as const)("withholds malformed observation %s without throwing", (_label, observation) => {
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        makeLaunchVerifyFirstExpectation(),
        observation,
        BRIEF
      )
    ).toBeNull();
  });

  test("withholds blank briefs and never leaks worker text or getter exceptions", () => {
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        makeLaunchVerifyFirstExpectation(),
        makeLaunchVerifyObservation(),
        "   "
      )
    ).toBeNull();

    const leakyObservation = makeLaunchVerifyObservation({ root: SENTINEL_PATH });
    leakyObservation.files = {
      host: leakyObservation.checkout.host,
      root: SENTINEL_PATH,
      read: SENTINEL_MESSAGE,
    };
    expect(
      verifiedAssignmentFromCheckoutContinuity(
        WORKSPACE,
        LAUNCH_ID,
        makeLaunchVerifyFirstExpectation(),
        leakyObservation,
        BRIEF
      )
    ).toBeNull();

    const throwingObservation: Record<string, unknown> = {};
    Object.defineProperty(throwingObservation, "checkout", {
      enumerable: true,
      get() {
        throw new Error(`exploded at ${SENTINEL_PATH}: ${SENTINEL_MESSAGE}`);
      },
    });
    let threw = false;
    try {
      expect(
        verifiedAssignmentFromCheckoutContinuity(
          WORKSPACE,
          LAUNCH_ID,
          makeLaunchVerifyFirstExpectation(),
          throwingObservation,
          BRIEF
        )
      ).toBeNull();
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
  });
});
