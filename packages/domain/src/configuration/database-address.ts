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

type Environment = Record<string, string | undefined>;

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_PORT = "5432";

/** For messages that refuse an address. */
export const INCOMPLETE_ADDRESS =
  "is not a complete database address (postgres://host:port/database)";

/**
 * One host and one database, and no `@` but the one that ends the login. With an unescaped
 * `/`, `?` or `#` in a password, a URL parser takes the user name for the host and the start
 * of the password for the rest. The real `@` then stands behind it, so nothing matches here.
 */
const ADDRESS =
  /^postgres(?:ql)?:\/\/(?:[^\s@/?#]*@)?([\w.-]+|\[[\da-f:.]+\])(?::(\d+))?\/([\w.-]+)(?:\?([^\s@#]*))?$/i;

/**
 * Query parameters that name another place than the rest of the address. The driver sends
 * `database` to the server after the one from the path, so it wins. The others move programs
 * such as `pg_dump`, and the server refuses them from the driver.
 */
const ELSEWHERE = new Set(["database", "dbname", "host", "hostaddr", "port", "service"]);

/**
 * `host:port/database` of a PostgreSQL address, or null when it is not clear from the text.
 * The result is printed, so it must never hold a part of a password.
 *
 * Without a port the driver takes PGPORT, but not on an encrypted connection. So an address
 * without a port is unclear while PGPORT names another one than the default.
 */
export function databaseTarget(address: string, env: Environment): string | null {
  const [, name, port, database, query] = ADDRESS.exec(address.trim()) ?? [];
  if (!name) return null;
  if ([...new URLSearchParams(query).keys()].some((key) => ELSEWHERE.has(key))) return null;
  if (!port && (env.PGPORT?.trim() || DEFAULT_PORT) !== DEFAULT_PORT) return null;
  const host = name.toLowerCase() === "localhost" ? LOOPBACK_HOST : name.toLowerCase();
  return `${host}:${Number(port ?? DEFAULT_PORT)}/${database}`;
}

/** `postgres:17-alpine`, with or without a digest. `postgres:5432` is a host with its port. */
const IMAGE = /^\s*postgres:(latest|\d{1,2}(\.\d+)?(-[\w.-]+)?)(@sha256:[\da-f]{64})?\s*$/;

/** True for a value that somebody meant as a PostgreSQL address, complete or not. */
export function looksLikeDatabaseAddress(value: string): boolean {
  return /^\s*postgres(ql)?:|postgres(ql)?:\/\/|\bdbname\s*=/i.test(value) && !IMAGE.test(value);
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
export function databaseFromEnvironment(env: Environment): NamedDatabase | undefined {
  let found: NamedDatabase | undefined;
  for (const variable of ALL_DATABASE_ADDRESS_VARIABLES) {
    const address = env[variable];
    if (!address?.trim()) continue;
    const target = databaseTarget(address, env);
    if (target === null) throw new DatabaseAddressError(`${variable} ${INCOMPLETE_ADDRESS}`);
    if (found && found.target !== target) {
      throw new DatabaseAddressError(
        `${found.variable} names ${found.target}, and ${variable} names ${target}`
      );
    }
    found ??= { variable, address, target };
  }
  return found;
}
