/**
 * The one list of environment variables that name Minsky's database, and how a program that
 * changes a database reads them (mt#6086).
 *
 * A program with a list of its own can miss a name. It then takes a command that names a test
 * database for one that names none, and works on whatever database it falls back to.
 */

/** Read by the configuration (`sources/environment.ts`). A test compares the two. */
export const DATABASE_ADDRESS_VARIABLES = [
  "MINSKY_PERSISTENCE_POSTGRES_URL",
  "MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING",
  "MINSKY_POSTGRES_URL",
] as const;

/** The LISTEN connection, which otherwise follows the address. Also compared by a test. */
export const SESSION_ADDRESS_VARIABLES = [
  "MINSKY_PERSISTENCE_POSTGRES_SESSION_CONNECTION_STRING",
  "MINSKY_POSTGRES_SESSION_URL",
] as const;

/**
 * Every name that any part of Minsky reads as the address of its database: the first list, and
 * an old one that only the Reviewer still knows. A program that changes a database asks for
 * all of them. A test compares this with the Reviewer's list (`src/db/client.ts`).
 */
export const ALL_DATABASE_ADDRESS_VARIABLES = [
  ...DATABASE_ADDRESS_VARIABLES,
  "MINSKY_SESSIONDB_POSTGRES_URL",
] as const;

/** Names a variable or a database, never a whole address, because that can hold a password. */
export class DatabaseAddressError extends Error {
  constructor(reason: string) {
    super(`The environment does not name one database: ${reason}`);
    this.name = "DatabaseAddressError";
  }
}

const LOOPBACK_HOST = "127.0.0.1";

/**
 * `host:port/database` of a PostgreSQL address, or null when the text is not a complete one.
 *
 * The result is printed, so it must never hold a password. A URL parser alone is too kind
 * for that. Without `postgres://` it takes the user name for the scheme and the password for
 * the path. With an unescaped `/` in the password it takes the user name for the host.
 */
export function databaseTarget(connectionString: string): string | null {
  try {
    const url = new URL(connectionString);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    if (url.hostname === "" || !/^\/[^/@:]+$/.test(url.pathname)) return null;
    const host = url.hostname === "localhost" ? LOOPBACK_HOST : url.hostname;
    return `${host}:${url.port || "5432"}${decodeURIComponent(url.pathname)}`;
  } catch {
    // intentional-swallow: parser diagnostics can quote credentials; null means "not comparable".
    return null;
  }
}

export interface NamedDatabase {
  /** The variable that `address` comes from. */
  variable: string;
  address: string;
  /** `host:port/database`, which is safe to print. */
  target: string;
}

/**
 * The database that the environment names, or undefined when no variable names one. Throws
 * when an address cannot be read or two variables name different databases, because a program
 * that changes a database must not guess which one is meant.
 */
export function databaseFromEnvironment(
  env: Record<string, string | undefined>
): NamedDatabase | undefined {
  let found: NamedDatabase | undefined;
  for (const variable of ALL_DATABASE_ADDRESS_VARIABLES) {
    const address = env[variable];
    if (!address?.trim()) continue;
    const target = databaseTarget(address);
    if (target === null)
      throw new DatabaseAddressError(`${variable} is not a complete database address`);
    if (found && found.target !== target) {
      throw new DatabaseAddressError(
        `${found.variable} names ${found.target}, and ${variable} names ${target}`
      );
    }
    found ??= { variable, address, target };
  }
  return found;
}
