/**
 * The daemon's schema-status monitor (mt#5388): binds the domain monitor to
 * whatever persistence provider is live at the time of each read, and logs
 * when the state changes.
 */

import { log } from "@minsky/shared/logger";
import {
  APPLY_MIGRATIONS_COMMAND,
  createSchemaStatusMonitor,
  type SchemaStatus,
  type SchemaStatusMonitor,
  type SchemaStatusMonitorDeps,
} from "@minsky/domain/persistence/schema-status";
import {
  readPendingMigrationTags,
  type SqlTag,
} from "@minsky/domain/persistence/schema-status-reader";

/** The one capability the monitor needs from a provider. */
export interface RawSqlSource {
  getRawSqlConnection?: () => Promise<unknown>;
}

/** One log line per change of state; a repeated reading logs nothing. */
export function logSchemaStatusChange(
  status: SchemaStatus,
  previous: SchemaStatus | undefined,
  logger: Pick<typeof log, "warn" | "info"> = log
): void {
  if (status.state === "behind") {
    logger.warn(
      `[mt#5388] database schema is behind the loaded build: ${status.pending} migration(s) ` +
        `not applied (${status.pendingTags.join(", ")}). Apply with \`${APPLY_MIGRATIONS_COMMAND}\`.`
    );
  } else if (status.state === "unknown") {
    logger.warn(`[mt#5388] could not check the database schema: ${status.reason}`);
  } else if (previous !== undefined) {
    logger.info("[mt#5388] database schema is current with the loaded build");
  }
}

/**
 * `getProvider` is called on every read, not captured once: the container
 * replaces the provider when persistence recovers from an outage.
 */
export function createDaemonSchemaMonitor(
  getProvider: () => RawSqlSource | undefined,
  overrides: Partial<SchemaStatusMonitorDeps> = {}
): SchemaStatusMonitor {
  return createSchemaStatusMonitor({
    readPendingTags: async () => {
      const raw = await getProvider()?.getRawSqlConnection?.();
      if (!raw) throw new Error("no SQL connection is available");
      // The tagged-template path, like the readiness probe: it takes a real
      // pool connection instead of waiting in the `.unsafe()` admission queue.
      return readPendingMigrationTags(raw as SqlTag);
    },
    onChange: (status, previous) => logSchemaStatusChange(status, previous),
    ...overrides,
  });
}
