/**
 * Daemon wiring that needs persistence but is set up once, outside the DI
 * container (mt#5325).
 *
 * The MCP start command wires several things from the persistence provider
 * at boot: memory enrichment, the wake bridge, the instructions bundle, the
 * OAuth provider, the knowledge sync scheduler, and three one-shot startup
 * jobs. If the database is down at
 * that moment each one comes back null (or the job runs against a degraded
 * provider and does nothing) and stays that way. The container heals its own
 * keys when the database returns, but nothing told these sites, so they stayed
 * off until a restart. ADR-035 rule 1 names the shape: a substitute registered
 * without its retry.
 *
 * {@link wireOnPersistence} gives each site its retry in the same act: try
 * now, and while that has not succeeded, try again every time the container
 * reports `persistence` recovered.
 */

import type { AppContainerInterface, AppServices } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isDegradedSubstitute } from "@minsky/domain/persistence/unconfigured-provider";
import { log } from "@minsky/shared/logger";

/**
 * `wired`: the feature is live. `pending`: waiting for persistence to recover.
 * `failed`: persistence was live but the feature could not be activated for a
 * reason a later recovery would not change (a configuration error); not
 * retried.
 */
export type BootWiringState = "wired" | "pending" | "failed";

/**
 * What one wiring attempt reports: true when the feature is live, false when
 * persistence is not usable yet, or `{ failed }` with the reason when it
 * cannot be activated at all.
 */
export type WiringAttemptOutcome = boolean | { failed: string };

/** Current state of every site registered through {@link wireOnPersistence}, by name. */
export type BootWiringStates = ReadonlyMap<string, BootWiringState>;

const states = new Map<string, BootWiringState>();
/** Why a site is `failed`; absent for every other state. */
const failureReasons = new Map<string, string>();

/** Snapshot of every registered site's state. */
export function getBootWiringStates(): BootWiringStates {
  return new Map(states);
}

/** A site that is not live, as `/health` reports it. */
export interface BootWiringIssue {
  site: string;
  state: "pending" | "failed";
  /** Present for `failed` only. */
  reason?: string;
}

/**
 * Every registered site whose state is not `wired`, in registration order.
 * Empty when all sites are live, which is what keeps `/health` quiet then.
 */
export function getBootWiringIssues(): BootWiringIssue[] {
  const issues: BootWiringIssue[] = [];
  for (const [site, state] of states) {
    if (state === "wired") continue;
    const reason = failureReasons.get(site);
    // `!== undefined`, not truthiness: a recorded empty reason is still a reason.
    issues.push({ site, state, ...(state === "failed" && reason !== undefined ? { reason } : {}) });
  }
  return issues;
}

/** Test-only: forget every recorded site. */
export function resetBootWiringStatesForTests(): void {
  states.clear();
  failureReasons.clear();
}

/**
 * Wire `name` now, and again on each `persistence` recovery until it succeeds.
 *
 * `attempt` builds and installs the feature, returning true once it is live
 * and false when persistence is not usable yet. A throw counts as false. The
 * returned promise settles after the boot attempt (and any re-attempt a
 * recovery during it asked for); later attempts run from the container's
 * recovery notification.
 *
 * The subscription is made BEFORE the first attempt. That attempt reads
 * persistence, which can itself start the container's retry, and a recovery
 * that completes while it is in flight must not be missed: it is remembered
 * and answered with one more attempt once the current one finishes.
 *
 * A container without `onRecovered` (a test double) gets the single attempt
 * only.
 */
export async function wireOnPersistence(
  container: AppContainerInterface,
  name: string,
  attempt: () => Promise<WiringAttemptOutcome>
): Promise<BootWiringState> {
  const run = async (): Promise<WiringAttemptOutcome> => {
    try {
      return await attempt();
    } catch (err) {
      log.warn(`[mt#5325] ${name}: wiring attempt failed`, { error: getLoggableErrorSummary(err) });
      return false;
    }
  };

  states.set(name, "pending");
  failureReasons.delete(name);

  let inFlight = false;
  let recoveryQueued = false;
  let unsubscribe: () => void = () => {};

  const attemptUntilSettled = async (fromRecovery: boolean): Promise<void> => {
    if (inFlight) {
      recoveryQueued = true;
      return;
    }
    inFlight = true;
    let recoveryDriven = fromRecovery;
    try {
      for (;;) {
        recoveryQueued = false;
        const outcome = await run();
        if (typeof outcome === "object") {
          states.set(name, "failed");
          failureReasons.set(name, outcome.failed);
          unsubscribe();
          log.warn(`[mt#5325] ${name} could not be activated; not retrying`, {
            reason: outcome.failed,
          });
          return;
        }
        if (outcome) {
          states.set(name, "wired");
          unsubscribe();
          if (recoveryDriven) log.info(`[mt#5325] ${name} wired after persistence recovered`);
          return;
        }
        if (!recoveryQueued) return;
        recoveryDriven = true;
      }
    } finally {
      inFlight = false;
    }
  };

  if (container.onRecovered) {
    unsubscribe = container.onRecovered("persistence", async () => {
      if (states.get(name) !== "pending") return;
      await attemptUntilSettled(true);
    });
  }

  await attemptUntilSettled(false);

  const state = states.get(name) ?? "pending";
  if (state === "pending") {
    log.debug(`[mt#5325] ${name}: persistence unavailable; will wire on recovery`);
  }
  return state;
}

/**
 * Run a one-shot startup job once persistence is live: now if it already is,
 * otherwise on its first recovery. A job run against a degraded provider would
 * return having done nothing and never be repeated, so the job is not started
 * until the provider is real. Runs at most once.
 */
export function runWhenPersistenceLive(
  container: AppContainerInterface,
  name: string,
  job: (persistence: AppServices["persistence"]) => Promise<void>
): Promise<BootWiringState> {
  return wireOnPersistence(container, name, async () => {
    const persistence = livePersistence(container);
    if (!persistence) return false;
    await job(persistence);
    return true;
  });
}

/**
 * The persistence provider, or null while it is not safe to build on: absent,
 * a degraded substitute, or live but with the container's dependent keys
 * (`taskService` and the rest) still being rebuilt against it. In that last
 * window a job would pair a live provider with services built against the
 * degraded one; the recovery notification follows once the rebuild is done.
 */
export function livePersistence(
  container: AppContainerInterface
): AppServices["persistence"] | null {
  if (!container.has("persistence")) return null;
  const persistence = container.get("persistence");
  if (isDegradedSubstitute(persistence)) return null;
  if (container.isRecovering?.("persistence")) return null;
  return persistence;
}
