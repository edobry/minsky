/**
 * Resolve the SQL database connection for a tasks command from a persistence
 * provider getter, throwing ValidationError (with caller-supplied wording) when
 * the provider is not SQL-capable or yields no connection.
 *
 * Distinct from `requireSqlDatabase`, which takes the DI container rather than
 * a provider getter and throws a different error type.
 */
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { ValidationError } from "@minsky/domain/errors/index";

export interface TaskSqlDbMessages {
  /** Thrown when the provider is absent or has no `getDatabaseConnection`. */
  unavailable: string;
  /** Thrown when the provider yields no connection. */
  noConnection: string;
}

export async function requireTaskSqlDb(
  getPersistenceProvider: () => unknown,
  messages: TaskSqlDbMessages
) {
  const provider = getPersistenceProvider() as SqlCapablePersistenceProvider | undefined;
  if (!provider?.getDatabaseConnection) {
    throw new ValidationError(messages.unavailable);
  }
  const db = await provider.getDatabaseConnection();
  if (!db) {
    throw new ValidationError(messages.noConnection);
  }
  return db;
}
