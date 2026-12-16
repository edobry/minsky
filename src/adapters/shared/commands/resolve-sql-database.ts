/**
 * Resolves the SQL database connection from a command's DI container.
 *
 * Commands that read or write through Drizzle share the same two failure modes: the
 * container was never initialised with a `persistence` provider, or the provider has no
 * SQL connection (a non-PostgreSQL backend). Both are surfaced here with the command's own
 * label in the second message so the operator knows which command needs the backend.
 */

import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import type { CommandExecutionContext } from "../command-registry";

/** The non-null Drizzle connection a SQL-capable persistence provider hands out. */
export type SqlDatabase = NonNullable<
  Awaited<ReturnType<SqlCapablePersistenceProvider["getDatabaseConnection"]>>
>;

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

  const db = await persistenceProvider.getDatabaseConnection();
  if (!db) {
    throw new Error(
      "getDatabaseConnection() returned null. " +
        `${label} requires a PostgreSQL backend with Drizzle ORM.`
    );
  }

  return db;
}
