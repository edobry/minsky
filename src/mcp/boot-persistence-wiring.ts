/**
 * Daemon wiring that needs persistence but is set up once, outside the DI
 * container (mt#5325).
 *
 * The MCP start command wires a few features from the persistence provider
 * at boot: memory enrichment, the wake bridge, the instructions bundle, the
 * OAuth provider. If the database is down at that moment each one comes back
 * null and the feature is a no-op. The container heals its own keys when the
 * database returns, but nothing told these sites, so they stayed off until a
 * restart. ADR-035 rule 1 names the shape: a substitute registered without
 * its retry.
 *
 * {@link wireOnPersistence} gives each site its retry in the same act: try
 * now, and while that has not succeeded, try again every time the container
 * reports `persistence` recovered.
 */

import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getErrorMessage } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";

/** `wired`: the feature is live. `pending`: waiting for persistence to recover. */
export type BootWiringState = "wired" | "pending";

/** Current state of every site registered through {@link wireOnPersistence}, by name. */
export type BootWiringStates = ReadonlyMap<string, BootWiringState>;

const states = new Map<string, BootWiringState>();

/** Snapshot of every registered site's state. */
export function getBootWiringStates(): BootWiringStates {
  return new Map(states);
}

/** Test-only: forget every recorded site. */
export function resetBootWiringStatesForTests(): void {
  states.clear();
}

/**
 * Wire `name` now, and again on each `persistence` recovery until it succeeds.
 *
 * `attempt` builds and installs the feature, returning true once it is live
 * and false when persistence is not usable yet. A throw counts as false. The
 * returned promise settles after the FIRST attempt; later attempts run from
 * the container's recovery notification.
 *
 * `attemptNow: false` skips the first attempt, for a caller that already
 * made it through a different path and only needs the retry.
 *
 * A container without `onRecovered` (a test double) gets the single attempt
 * only — the behaviour before this module existed.
 */
export async function wireOnPersistence(
  container: AppContainerInterface,
  name: string,
  attempt: () => Promise<boolean>,
  options: { attemptNow?: boolean } = {}
): Promise<BootWiringState> {
  const run = async (): Promise<boolean> => {
    try {
      return await attempt();
    } catch (err) {
      log.warn(`[mt#5325] ${name}: wiring attempt failed`, { error: getErrorMessage(err) });
      return false;
    }
  };

  states.set(name, "pending");

  // Subscribe BEFORE the first attempt: that attempt reads persistence, which
  // can itself trigger the container's retry, and a recovery that completes
  // while the attempt is in flight must not be missed. A recovery that lands
  // mid-attempt is remembered and answered with one more attempt afterwards.
  let inFlight = false;
  let recoveredDuringAttempt = false;
  let unsubscribe: () => void = () => {};

  const attemptUntilSettled = async (): Promise<void> => {
    if (inFlight) {
      recoveredDuringAttempt = true;
      return;
    }
    inFlight = true;
    try {
      do {
        recoveredDuringAttempt = false;
        if (await run()) {
          states.set(name, "wired");
          unsubscribe();
          return;
        }
      } while (recoveredDuringAttempt);
    } finally {
      inFlight = false;
    }
  };

  if (container.onRecovered) {
    unsubscribe = container.onRecovered("persistence", async () => {
      if (states.get(name) === "wired") return;
      await attemptUntilSettled();
      if (states.get(name) === "wired") {
        log.info(`[mt#5325] ${name} wired after persistence recovered`);
      }
    });
  }

  if (options.attemptNow !== false) {
    await attemptUntilSettled();
  }

  const state = states.get(name) ?? "pending";
  if (state === "pending") {
    log.debug(`[mt#5325] ${name}: persistence unavailable; will wire on recovery`);
  }
  return state;
}
