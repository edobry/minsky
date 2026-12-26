/**
 * Watch wiring — dependency builders shared by the commands that run a
 * watcher pass (`asks.reconcile`, `pr.watch.run`, `reviewer.watch.*`).
 *
 * Each builder was previously copied between command modules; the only
 * differences were log / error message prefixes, which are now parameters.
 */

import { log } from "@minsky/shared/logger";
import {
  CompositeWakeSignalSink,
  LoggingWakeSignalSink,
  PersistentWakeSignalSink,
  type WakeSignalSink,
} from "@minsky/domain/ask/wake-on-respond";
import { DrizzleWakePendingRepository } from "@minsky/domain/ask/wake-pending-repository";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** The Cockpit and command registry share the persistence binding. */
export interface WakePersistenceContainer {
  has(key: "persistence"): boolean;
  get(key: "persistence"): unknown;
}

/**
 * Build a `CompositeWakeSignalSink` that fans out wake events to the logging
 * sink (operator stdout — mt#1481) and the persistent sink (wake_pending
 * table — mt#1661 v0) when persistence is available. When the persistence
 * provider is unavailable, falls back to logging-only so the caller keeps
 * working.
 *
 * @param logPrefix Command name used to prefix the warning logged when the
 *   persistent sink cannot be initialized (e.g. `"asks.reconcile"`).
 * @param onUnavailable Report a logging-only fallback without exposing connection details.
 */
export async function buildCompositeWakeSink(
  container: WakePersistenceContainer | undefined,
  logPrefix: string,
  onUnavailable?: () => void
): Promise<WakeSignalSink> {
  let persistent: WakeSignalSink | undefined;

  if (container?.has("persistence")) {
    try {
      const persistenceProvider = container.get("persistence") as SqlCapablePersistenceProvider;
      if (persistenceProvider.getDatabaseConnection) {
        const db = await persistenceProvider.getDatabaseConnection();
        if (db) {
          persistent = new PersistentWakeSignalSink(new DrizzleWakePendingRepository(db));
        }
      }
    } catch (err: unknown) {
      if (!onUnavailable) {
        log.warn(`${logPrefix}: could not initialize PersistentWakeSignalSink`, {
          error: getLoggableErrorSummary(err),
        });
      }
    }
  }

  const sinks: WakeSignalSink[] = [new LoggingWakeSignalSink()];
  if (persistent) sinks.push(persistent);
  else onUnavailable?.();
  return new CompositeWakeSignalSink(sinks);
}

/**
 * Build a TokenProvider from the project's standard configuration.
 *
 * Lazy dynamic imports keep callers importable without a live config (e.g. in
 * tests). A configuration failure is rethrown with setup guidance.
 *
 * @param requirer Name shown as the thing that requires configuration
 *   (e.g. `"pr.watch.run"`).
 * @param callers Command names shown in the "before calling ..." hint.
 */
export async function buildTokenProviderFromConfig(
  requirer: string,
  callers: string
): Promise<{
  tokenProvider: import("@minsky/domain/auth").TokenProvider;
}> {
  try {
    const { getConfiguration } = await import("@minsky/domain/configuration/index");
    const { createTokenProvider } = await import("@minsky/domain/auth");
    const cfg = getConfiguration();
    const userToken = cfg.github?.token ?? "";
    const tokenProvider = createTokenProvider(cfg.github ?? {}, userToken);
    return { tokenProvider };
  } catch (err: unknown) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${requirer} requires Minsky configuration to be initialized. ` +
        `Run \`minsky setup\` (or the appropriate init step) before calling ${callers}. ` +
        `Cause: ${cause}`,
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
}
