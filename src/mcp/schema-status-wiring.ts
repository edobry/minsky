/**
 * The daemon's schema-status monitor (mt#5388): fixes the migration manifest
 * when the daemon starts, compares it to the ledger through whatever
 * persistence provider is live at the time of each read, and logs when the
 * state changes.
 */

import { log } from "@minsky/shared/logger";
import {
  APPLY_MIGRATIONS_COMMAND,
  CHECK_MIGRATIONS_COMMAND,
  createSchemaStatusMonitor,
  type SchemaStatus,
  type SchemaStatusMonitor,
  type SchemaStatusMonitorDeps,
} from "@minsky/domain/persistence/schema-status";
import {
  loadMigrationManifest,
  pendingMigrationTags,
  readAppliedMigrationHashes,
  type MigrationManifestEntry,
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
    logger.warn(
      `[mt#5388] could not check the database schema: ${status.reason}. ` +
        `Compare by hand with \`${CHECK_MIGRATIONS_COMMAND}\`.`
    );
  } else if (previous?.state === "behind") {
    logger.info("[mt#5388] database schema is current with the loaded build");
  }
}

export interface DaemonSchemaMonitorDeps extends Partial<SchemaStatusMonitorDeps> {
  /** Loads the manifest. Called once, at creation. */
  loadManifest?: () => MigrationManifestEntry[];
  readAppliedHashes?: (sql: SqlTag, signal?: AbortSignal) => Promise<ReadonlySet<string>>;
}

/**
 * Call this when the daemon starts: the manifest is read here, once, so every
 * later comparison is against the migrations the running build shipped with
 * and not whatever the checkout holds by then.
 *
 * `getProvider` is called on every read, not captured: the container replaces
 * the provider when persistence recovers from an outage.
 */
export function createDaemonSchemaMonitor(
  getProvider: () => RawSqlSource | undefined,
  deps: DaemonSchemaMonitorDeps = {}
): SchemaStatusMonitor {
  const { loadManifest = loadMigrationManifest, readAppliedHashes = readAppliedMigrationHashes } =
    deps;
  let manifest: MigrationManifestEntry[] | undefined;
  let manifestError: Error | undefined;
  try {
    manifest = loadManifest();
  } catch (err) {
    manifestError = err instanceof Error ? err : new Error(String(err));
  }

  return createSchemaStatusMonitor({
    readPendingTags: async (signal) => {
      if (!manifest) {
        throw new Error(
          `the migrations shipped with this build could not be read at startup: ${manifestError?.message}`
        );
      }
      const raw = await getProvider()?.getRawSqlConnection?.();
      if (!raw) throw new Error("no SQL connection is available");
      // The tagged-template path, like the readiness probe: it takes a real
      // pool connection instead of waiting in the `.unsafe()` admission queue.
      return pendingMigrationTags(manifest, await readAppliedHashes(raw as SqlTag, signal));
    },
    onChange: (status, previous) => logSchemaStatusChange(status, previous),
    nowMs: deps.nowMs,
    wait: deps.wait,
    ...(deps.onChange ? { onChange: deps.onChange } : {}),
  });
}
