/**
 * Resolves the SQL database connection from a command's DI container.
 *
 * Commands that read or write through Drizzle share the same two failure modes: the
 * container was never initialised with a `persistence` provider, or the provider has no
 * SQL connection (a non-PostgreSQL backend). Both are surfaced here with the command's own
 * label in the second message so the operator knows which command needs the backend.
 *
 * `trySqlDatabase` is the non-throwing sibling for commands where the database is optional:
 * it returns null on every failure mode and logs a warning only when resolution throws.
 */

import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { log } from "@minsky/shared/logger";
import type { CommandExecutionContext } from "../command-registry";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** The non-null Drizzle connection a SQL-capable persistence provider hands out. */
type SqlDatabase = Awaited<ReturnType<SqlCapablePersistenceProvider["getDatabaseConnection"]>>;

/**
 * @param context - The command execution context; only `container` is read.
 * @param label - The command name used in the "requires a PostgreSQL backend" message
 *   (for example `transcripts.list`).
 * @throws Error when the container has no `persistence` entry or the provider returns no
 *   database connection.
 */
export async function requireSqlDatabase(
  context: Pick<CommandExecutionContext, "container">,
  label: string
): Promise<SqlDatabase> {
  const persistenceProvider = context.container?.has("persistence")
    ? (context.container.get("persistence") as SqlCapablePersistenceProvider)
    : null;

  if (!persistenceProvider) {
    throw new Error(
      "DI container missing 'persistence'. " +
        "Ensure the container was initialized before running this command."
    );
  }

  // The container can supply a partial provider. Its cast does not validate the result.
  const db = await persistenceProvider.getDatabaseConnection();
  if (!db) {
    throw new Error(
      "getDatabaseConnection() returned null. " +
        `${label} requires a PostgreSQL backend with Drizzle ORM.`
    );
  }

  return db;
}

/**
 * Non-throwing variant of {@link requireSqlDatabase}: resolve the SQL connection or null.
 *
 * Returns null when the container is missing or has no `persistence` entry, when the provider
 * has no `getDatabaseConnection`, or when it returns no connection. When resolution throws,
 * logs `warnMessage` at warn level with the error text and returns null. Callers surface their
 * own error for the null case.
 *
 * @param container - The DI container, or undefined when the command ran without one.
 * @param warnMessage - The message logged when resolution throws (identifies the caller).
 */
export async function trySqlDatabase(
  container: AppContainerInterface | undefined,
  warnMessage: string
): Promise<SqlDatabase | null> {
  if (!container?.has("persistence")) return null;
  try {
    const persistenceProvider = container.get("persistence") as SqlCapablePersistenceProvider;
    if (!persistenceProvider.getDatabaseConnection) return null;
    const db = await persistenceProvider.getDatabaseConnection();
    return db ?? null;
  } catch (err: unknown) {
    log.warn(warnMessage, {
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}
