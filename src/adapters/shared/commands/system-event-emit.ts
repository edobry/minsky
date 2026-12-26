/**
 * Best-effort system-event emission from the shared-command layer (mt#2489).
 *
 * Resolves the persistence provider from the DI container, and — only when it
 * is SQL-capable — emits a `system_events` row via the best-effort
 * `DrizzleEventEmitter`. Never throws: event emission must never affect the
 * primary operation's outcome (mt#2092's non-fatal emit contract). When
 * persistence is absent or non-SQL (CLI without a DB, tests), it is a silent
 * no-op unless the caller supplies its own failure reporter.
 *
 * This DRYs the provider→db→emitter dance that `emitTaskStatusChangedEvent`
 * (status-commands.ts, mt#2340) does inline; new container-holding command
 * seams (memory.created, ask.answered, …) call this instead of re-deriving it.
 */
import { log } from "@minsky/shared/logger";
import type { SystemEventInput } from "@minsky/domain/events/emitter";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** Minimal DI-container shape these command seams expose. */
interface ContainerLike {
  has(key: string): boolean;
  get(key: string): unknown;
}

export async function emitSystemEventBestEffort(
  container: ContainerLike | undefined,
  event: SystemEventInput,
  onFailure?: () => void
): Promise<void> {
  let reported = false;
  async function reportFailure(fallback?: () => void): Promise<void> {
    if (reported) return;
    reported = true;
    try {
      await (onFailure ?? fallback)?.();
    } catch {
      // intentional-swallow: a broken diagnostic must not escape or trigger a second report.
    }
  }

  try {
    const persistence = container?.has("persistence") ? container.get("persistence") : undefined;
    if (!persistence || typeof persistence !== "object") return reportFailure();

    // Duck-type the SQL capability rather than `instanceof PersistenceProvider`:
    // a strict instanceof is brittle across DI/test setups that bind a
    // structurally-compatible provider. This mirrors emitTaskStatusChangedEvent
    // in status-commands.ts (cast + getDatabaseConnection presence check).
    const candidate = persistence as {
      capabilities?: { sql?: boolean };
      getDatabaseConnection?: unknown;
    };
    if (!candidate.capabilities?.sql || typeof candidate.getDatabaseConnection !== "function") {
      return reportFailure();
    }

    // Cast to the SQL-capable subinterface so getDatabaseConnection() is typed
    // as PostgresJsDatabase (the container surfaces it as unknown).
    const sqlProvider = persistence as SqlCapablePersistenceProvider;
    const db = await sqlProvider.getDatabaseConnection();
    if (!db) return reportFailure();

    const { DrizzleEventEmitter } = await import("@minsky/domain/events/emitter");
    // The emitter handles insert failures itself. Keep query details out of custom reports.
    const reporter = onFailure ? { warn: () => void reportFailure() } : undefined;
    await new DrizzleEventEmitter(db, reporter).emit(event);
  } catch (err: unknown) {
    await reportFailure(() =>
      log.warn(`${event.eventType}: system-event emission failed (best-effort, swallowed)`, {
        error: getLoggableErrorSummary(err),
      })
    );
  }
}
