import { MinskyError } from "../../errors/index";
import {
  trustedRepository,
  type CheckoutResult,
  type FallbackPin,
  type PinnedTarget,
} from "./checkout";
import {
  checkoutLocalCloveWorkspace,
  publishCloveWorkspace,
  verifyPreparedCloveWorkspace,
  type LocalCheckoutRequest,
} from "./local";
import { commitId } from "./volume";

const ORDINARY = "ordinary";
const RETAINED = "retained";
const CHECKED_OUT = "checked-out";

export interface WorkspaceIdentity {
  id: string;
  logicalPath: string;
  repository: string;
  branchName: string;
  commit: string;
}

export interface ClovePilot {
  checkout(input: LocalCheckoutRequest, referenceRepo?: string): Promise<CheckoutResult>;
  verify(input: WorkspaceIdentity): Promise<void>;
  publish(input: WorkspaceIdentity): Promise<void>;
}

export interface WorkspaceSetup {
  source: "clove" | typeof ORDINARY;
  ready: boolean;
  reason: string;
}

/** A retained reservation may exist without a database row. Keep the id for recovery. */
export class CloveStartError extends MinskyError {
  constructor(
    readonly sessionId: string,
    readonly status: "stopped" | typeof RETAINED,
    readonly reason: string
  ) {
    super(
      `Clove ${status} workspace '${sessionId}' during ${reason}. Verify its allocation before retrying.`
    );
  }
}

/** Start preconditions resolve the reference and the authenticated recovery ref first. */
export async function selectWorkspace(
  pilot: ClovePilot | undefined,
  input: LocalCheckoutRequest,
  referenceRepo?: string
) {
  const ordinary = (reason: string, pin?: FallbackPin) =>
    ({ status: ORDINARY, reason, pin }) as const;
  if (!pilot) return ordinary("disabled");
  if (input.skipInstall) return ordinary("install-disabled");
  if (input.packageManager !== "bun") return ordinary("unsupported-installer");
  if (input.recoverFromRemoteBranch && !commitId.safeParse(input.expectedRemoteCommit).success) {
    throw new CloveStartError(input.id, "stopped", "target");
  }
  let result: CheckoutResult;
  try {
    result = await pilot.checkout(input, referenceRepo);
  } catch {
    // An interrupted provider can have persisted its reservation before throwing.
    throw new CloveStartError(input.id, RETAINED, "allocation");
  }
  const matches = (target: PinnedTarget) =>
    target.id === input.id &&
    target.repository === input.repository &&
    target.branchName === input.branchName &&
    target.recoverFromRemoteBranch === input.recoverFromRemoteBranch &&
    commitId.safeParse(target.main).success &&
    commitId.safeParse(target.commit).success &&
    target.commit === (input.recoverFromRemoteBranch ? input.expectedRemoteCommit : target.main);
  if (result.status === ORDINARY) {
    if (result.pin && !matches(result.pin.target)) {
      throw new CloveStartError(input.id, "stopped", "target");
    }
    return ordinary(result.reason, result.pin);
  }
  if (result.status !== CHECKED_OUT) {
    throw new CloveStartError(input.id, result.status, result.reason);
  }
  const { target, volume } = result;
  if (volume.id !== input.id || volume.targetCommit !== target.commit || !matches(target)) {
    throw new CloveStartError(input.id, RETAINED, "identity");
  }
  const identity: WorkspaceIdentity = {
    id: input.id,
    repository: input.repository,
    logicalPath: input.logicalPath,
    branchName: input.branchName,
    commit: target.commit,
  };
  return {
    status: CHECKED_OUT,
    prepare: result.prepare,
    registered: result.registered,
    async verify() {
      await pilot.verify(identity);
      await result.confirm();
    },
    publish: () => pilot.publish(identity),
  } as const;
}

/** Only the CLI composition root supplies this capability, independently of request parameters. */
export function localClovePilot(cloveBinary: string): ClovePilot {
  return {
    async checkout(input, reference) {
      if (!reference) return { status: ORDINARY, reason: "missing-reference" };
      if (!trustedRepository(input.repository)) {
        return { status: ORDINARY, reason: "unsupported-repository" };
      }
      return checkoutLocalCloveWorkspace(input, { trustedRepository: reference, cloveBinary });
    },
    verify: verifyPreparedCloveWorkspace,
    publish: publishCloveWorkspace,
  };
}
