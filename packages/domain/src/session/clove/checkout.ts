import { dirname, join } from "node:path";
import {
  commitId,
  provisionCloveVolume,
  workspaceId,
  type CloveHost,
  type CloveVolume,
} from "./volume";
import { UnsupportedSeedTreeError } from "./seed";

const REPOSITORY = "https://github.com/edobry/minsky";
const ORDINARY = "ordinary";
const RETAINED = "retained";
const STOP = "stopped";
const MATCH = "matching-inputs";

export interface CheckoutRequest {
  id: string;
  repository: string;
  branchName: string;
  recoverFromRemoteBranch: boolean;
  /** If recovery already probed this ref, both advertisements must agree. */
  expectedRemoteCommit?: string;
}

export interface PinnedTarget extends CheckoutRequest {
  main: string;
  commit: string;
}

export interface FallbackPin {
  target: PinnedTarget;
  confirm(): Promise<void>;
}

type WorkerStep = (volume: CloveVolume, target: PinnedTarget) => Promise<void>;

export interface CheckoutDependencies {
  host: CloveHost;
  /** False includes a previous allocation. Throw if the ownership check is inconclusive. */
  unreserved(id: string): Promise<boolean>;
  /** True when another managed operation holds the shared profile lock. */
  profileBusy?(): Promise<boolean>;
  /** Claim this task before the first disk reservation. Clear it only after database insertion. */
  reserveStart?(id: string): () => void;
  advertised(request: CheckoutRequest): Promise<{
    origin: string;
    main: string;
    branch?: string;
  }>;
  available(target: PinnedTarget): Promise<boolean>;
  /** Verify the pristine snapshot and restore history only in the private copy. */
  restore: WorkerStep;
  /** Recheck the mounted owner, refs, inputs and checkout. */
  verify(volume: CloveVolume, target: PinnedTarget, phase: "pristine" | "prepared"): Promise<void>;
  /** Run the private install and verify its outputs. Never used for a live workspace. */
  prepare: WorkerStep;
  /** A retained or interrupted checkout cannot be mistaken for an installed tree on reuse. */
  recordPrepared?: WorkerStep;
}

type Retained = { status: typeof RETAINED; id: string; reason: string };

export type CheckoutResult =
  | { status: typeof ORDINARY; reason: string; pin?: FallbackPin }
  | { status: typeof STOP; reason: string }
  | Retained
  | {
      status: "checked-out";
      volume: CloveVolume;
      registered?: () => void;
      target: PinnedTarget;
      prepare(): Promise<{ status: "prepared" } | Retained>;
      /** Re-read ownership and the advertised refs after nested install and compile. */
      confirm(): Promise<void>;
    };

export function trustedRepository(url: string, root?: string) {
  if (root && /^\/private\/tmp\/minsky-clove-smoke-[a-zA-Z0-9]+\/clove$/.test(root)) {
    return url === join(dirname(root), "published.git");
  }
  return url === REPOSITORY || url === `${REPOSITORY}.git`;
}

async function pin(request: CheckoutRequest, deps: CheckoutDependencies): Promise<PinnedTarget> {
  if (!trustedRepository(request.repository, deps.host.root))
    throw new Error("Unexpected workspace repository");
  const { origin, main, branch } = await deps.advertised(request);
  if (
    !trustedRepository(origin, deps.host.root) ||
    request.recoverFromRemoteBranch !== (branch !== undefined) ||
    (request.expectedRemoteCommit !== undefined && request.expectedRemoteCommit !== branch)
  ) {
    throw new Error("Unexpected origin or branch");
  }
  return Object.freeze({
    ...request,
    main: commitId.parse(main),
    commit: commitId.parse(branch ?? main),
  });
}

/**
 * Use the trusted local provider. Only a proven pre-allocation refusal may
 * enter the ordinary clone path. Partial persistence counts as an allocation.
 */
export async function checkoutCloveWorkspace(
  input: CheckoutRequest,
  deps?: CheckoutDependencies
): Promise<CheckoutResult> {
  if (!deps) return { status: ORDINARY, reason: "disabled" };
  const request = Object.freeze({ ...input });
  const { id } = request;
  if (!workspaceId.safeParse(id).success) return { status: STOP, reason: "invalid-workspace" };
  const retained = (reason: string): Retained => ({ status: RETAINED, id, reason });
  const { host } = deps;
  let reserved = false;
  let registered: (() => void) | undefined;
  let reason = "ownership";
  let eligibleForFallback: FallbackPin | undefined;
  const ordinary = async (pin: FallbackPin): Promise<CheckoutResult> => {
    try {
      if (!(await deps.unreserved(id))) return retained(reason);
    } catch {
      // intentional-swallow: ambiguous ownership blocks all further allocation.
      return retained("ownership");
    }
    try {
      await pin.confirm();
      return { status: ORDINARY, reason, pin };
    } catch {
      // intentional-swallow: a changed or unreadable remote cannot authorize a clone.
      return { status: STOP, reason: "target" };
    }
  };
  try {
    if (await deps.profileBusy?.()) return { status: STOP, reason: "profile-lock" };
    if (!(await deps.unreserved(id))) return retained(reason);
    reason = "target";
    const target = await pin(request, deps);
    const checkTarget = async () => {
      const current = await pin(request, deps);
      if (current.commit !== target.commit || current.main !== target.main) {
        throw new Error("Clove target moved");
      }
    };
    const fallback = { target, confirm: checkTarget };
    reason = "reference-inspection";
    try {
      if (!(await deps.available(target))) {
        reason = "missing-reference-object";
        return ordinary(fallback);
      }
    } catch (error) {
      if (!(error instanceof UnsupportedSeedTreeError)) throw error;
      reason = "unsupported-tree";
      return ordinary(fallback);
    }
    reason = "profile-lock";
    const guarded: CloveHost = {
      root: host.root,
      profile: host.profile,
      lock: () => host.lock(),
      async inspect() {
        reason = "image";
        eligibleForFallback = fallback;
        const state = await host.inspect();
        if (state.main !== target.main) {
          reason = "unpublished-local-main";
          throw new Error("Unverified image source");
        }
        return state;
      },
      compare: (source, destination) => host.compare(source, destination),
      save(record) {
        reserved = true;
        reason = "allocation";
        if (record.state === "reserved") registered = deps.reserveStart?.(id);
        host.save(record);
      },
      build: (seed) => host.build(seed),
      mount: (reservation) => host.mount(reservation),
      publish: (seed) => host.publish(seed),
    };
    const volume = Object.freeze(
      await provisionCloveVolume({ id, targetCommit: target.commit }, guarded)
    );
    const unlock = await host.lock();
    try {
      const verify = async (phase: "pristine" | "prepared" = "pristine") => {
        await deps.verify(volume, target, phase);
        await checkTarget();
        if ((await host.compare(volume.sourceCommit, target.commit)) !== MATCH) {
          throw new Error("Clove install inputs changed");
        }
      };
      reason = "checkout";
      await checkTarget();
      await deps.restore(volume, target);
      await verify();
      let started = false;
      let prepared = false;
      return {
        status: "checked-out",
        volume,
        target,
        registered,
        async confirm() {
          if (!prepared) throw new Error("Incomplete private installation");
          await verify("prepared");
        },
        async prepare() {
          if (started) return retained("already-started");
          started = true;
          try {
            await verify();
            await deps.prepare(volume, target);
            await verify("prepared");
            await deps.recordPrepared?.(volume, target);
            prepared = true;
            return { status: "prepared" };
          } catch {
            // intentional-swallow: never expose installer diagnostics or credential-bearing URLs.
            return retained("prepare");
          } finally {
            unlock();
          }
        },
      };
    } catch (error) {
      unlock();
      throw error;
    }
  } catch {
    // intentional-swallow: only the stage and recoverable workspace id may leave the provider.
    if (reserved) return retained(reason);
    if (eligibleForFallback) return ordinary(eligibleForFallback);
    return { status: STOP, reason };
  }
}
