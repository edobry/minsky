/** One owned Grok read. A returned client is not cleanup; a surviving helper keeps the lock. */
import type { GrokCleanup } from "./grok-observation";

export interface GrokLifecycleState {
  readonly attemptId: string | null;
  readonly startedAt: number | null;
  readonly pending: boolean;
  readonly cleanup: GrokCleanup;
}

export interface GrokCleanupWitness {
  readonly clientExited: boolean;
  readonly helperAlive: boolean | null;
  readonly interrupted: boolean;
}

export function emptyGrokLifecycle(): GrokLifecycleState {
  return { attemptId: null, startedAt: null, pending: false, cleanup: "witnessed" };
}

export function acquireGrokRead(state: GrokLifecycleState, now: number) {
  if (state.pending || state.cleanup !== "witnessed") {
    return { allowed: false, spawned: false, state };
  }
  return {
    allowed: true,
    spawned: true,
    state: {
      attemptId: `grok:${now}`,
      startedAt: now,
      pending: true,
      cleanup: "pending" as const,
    },
  };
}

export function finishGrokRead(state: GrokLifecycleState, witness: GrokCleanupWitness) {
  if (witness.helperAlive === true || (!witness.clientExited && !witness.interrupted)) {
    return {
      cleanup: "pending" as const,
      state: { ...state, pending: true, cleanup: "pending" as const },
    };
  }
  if (!witness.clientExited || witness.helperAlive !== false) {
    return {
      cleanup: "missing" as const,
      state: { ...state, pending: true, cleanup: "missing" as const },
    };
  }
  return {
    cleanup: "witnessed" as const,
    state: { attemptId: null, startedAt: null, pending: false, cleanup: "witnessed" as const },
  };
}
