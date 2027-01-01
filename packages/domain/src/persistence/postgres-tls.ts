/**
 * Resolve role-specific client certificates only when the directory is configured.
 * Parse the URL once so the driver receives explicit identity, credentials and
 * trust material. The driver's sslmode string alone cannot convey these.
 * Loopback connects by address and verifies the localhost DNS certificate.
 * TLS connections carry the bounded socket factory too; postgres-js wraps the
 * socket it returns, so the checks configured here are the ones applied (mt#3603).
 */
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type postgres from "postgres";
import { assertSyncCommitProfile } from "./postgres-sync-commit";

export const POSTGRES_TLS_DIR_ENV = "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR";

const CA_FILE = "ca.crt";
const CERT_FILE = "tls.crt";
const KEY_FILE = "tls.key";
const REQUIRED_SSLMODE = "verify-full";
const LOOPBACK_IPV4 = "127.0.0.1";
const LOOPBACK_NAME = "localhost";
const DEFAULT_PORT = 5432;
const MAX_PORT = 65535;
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PEM_PATTERN = /-----BEGIN [A-Z0-9 ]+-----[\s\S]+-----END [A-Z0-9 ]+-----/;
const SUPPORTED_PROTOCOLS = new Set(["postgres:", "postgresql:"]);

/** Thrown for every opt-in problem. The message never carries a path, DSN or secret. */
export class PostgresTlsConfigError extends Error {
  constructor(reason: string) {
    super(`Postgres TLS configuration is invalid: ${reason}`);
    this.name = "PostgresTlsConfigError";
  }
}

/** Injected reads, so the decision logic is testable without a filesystem or process env. */
export interface PostgresTlsDeps {
  env?: Record<string, string | undefined>;
  isDirectory?: (path: string) => boolean;
  readFile?: (path: string) => string;
  /** Config source name (`user`, `environment`, …). Never a DSN. */
  connectionStringSource?: string;
}

export interface PostgresTlsSslOptions {
  ca: string;
  cert: string;
  key: string;
  rejectUnauthorized: true;
  servername: string;
}

/** Everything postgres-js needs, already split out of the connection string. */
export interface PostgresTlsConnection {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl: PostgresTlsSslOptions;
}

/**
 * Process-local passwords for exact passwordless URLs (mt#5667). Never exported
 * as a collection, never written to env or configuration.
 */
let selectedPasswords = new Map<string, string>();

export function registerSelectedPassword(passwordlessUrl: string, password: string): void {
  selectedPasswords.set(passwordlessUrl, password);
}

function selectedPasswordFor(connectionString: string): string | undefined {
  return selectedPasswords.get(connectionString);
}

/** Test seam: forget registered passwords. */
export function resetSelectedPasswordsForTests(): void {
  selectedPasswords = new Map();
}

/** Use another login's certificate directory for one connection, not the process's own. */
export function tlsDirectoryDeps(dir: string | undefined): PostgresTlsDeps | undefined {
  if (dir === undefined) return undefined;
  const env: Record<string, string | undefined> = Object.assign({}, process.env);
  env[POSTGRES_TLS_DIR_ENV] = dir;
  return { env };
}

const defaultIsDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    // intentional-swallow: an unreadable path is reported as "not a directory"; the
    // fs error text would carry the path, which this module never surfaces.
    return false;
  }
};

const defaultReadFile = (path: string): string => readFileSync(path).toString();

function readMaterial(
  dir: string,
  name: string,
  readFile: (path: string) => string,
  shapeCheck: RegExp
): string {
  let content: string;
  try {
    content = readFile(`${dir}/${name}`);
  } catch {
    // intentional-swallow: the fs error embeds the path; only the fixed name is reported.
    throw new PostgresTlsConfigError(`${name} is unavailable`);
  }
  if (!shapeCheck.test(content)) {
    throw new PostgresTlsConfigError(`${name} is not PEM data`);
  }
  return content;
}

function resolveTlsDirectory(raw: string, isDirectory: (path: string) => boolean): string {
  // `trim()` only decides blankness; the value itself is used as written so a
  // directory name with meaningful whitespace is not silently altered.
  if (raw.trim() === "" || raw.includes("\0") || !isAbsolute(raw)) {
    throw new PostgresTlsConfigError(`${POSTGRES_TLS_DIR_ENV} must be an absolute directory path`);
  }
  if (!isDirectory(raw)) {
    throw new PostgresTlsConfigError(`${POSTGRES_TLS_DIR_ENV} is not an available directory`);
  }
  return raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

function parseStrictDsn(connectionString: string): Omit<PostgresTlsConnection, "ssl"> & {
  servername: string;
} {
  const invalid = (why: string): never => {
    throw new PostgresTlsConfigError(`connection string ${why}`);
  };

  if (/[\s\\]/.test(connectionString)) return invalid("contains an invalid character");
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // intentional-swallow: URL parser diagnostics can quote the input, credentials included.
    return invalid("is not a valid postgres URL");
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol))
    return invalid("must use postgres:// or postgresql://");
  if (url.hash !== "") return invalid("must not carry a fragment");

  const params = [...url.searchParams];
  const [first] = params;
  if (params.length !== 1 || first?.[0] !== "sslmode") {
    return invalid(`must carry exactly one query parameter, sslmode=${REQUIRED_SSLMODE}`);
  }
  if (first[1] !== REQUIRED_SSLMODE) return invalid(`must use sslmode=${REQUIRED_SSLMODE}`);

  const host = url.hostname;
  if (!HOST_PATTERN.test(host)) return invalid("must name exactly one DNS or IPv4 host");

  let port = DEFAULT_PORT;
  if (url.port !== "") {
    if (!/^\d+$/.test(url.port)) return invalid("has an invalid port");
    port = Number(url.port);
    if (port < 1 || port > MAX_PORT) return invalid("has an invalid port");
  }

  const username = decodeComponent(url.username);
  if (username === "" || username.includes("\0")) return invalid("must name a user");

  // A passwordless URL gets its password only from the process-local registry, and only on
  // an exact string match, so configuration and display never carry the secret.
  const password = decodeComponent(url.password) || selectedPasswordFor(connectionString) || "";
  if (!password || password.includes("\0")) return invalid("must supply a password");

  const pathParts = url.pathname.split("/");
  if (pathParts.length !== 2 || pathParts[1] === "")
    return invalid("must name exactly one database");
  const database = decodeComponent(pathParts[1] ?? "");
  if (!database || database.includes("/") || database.includes("\0"))
    return invalid("must name exactly one database");

  if (IPV4_PATTERN.test(host) && host !== LOOPBACK_IPV4) return invalid("requires a DNS name");
  const servername = host === LOOPBACK_IPV4 ? LOOPBACK_NAME : host;

  return {
    host,
    port,
    database,
    username,
    password,
    servername,
  };
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // intentional-swallow: a malformed escape is reported generically below by the empty value.
    throw new PostgresTlsConfigError("connection string has a malformed credential escape");
  }
}

/**
 * Resolve the verified-TLS connection for `connectionString`, or `null` when the
 * opt-in is absent. Throws {@link PostgresTlsConfigError} for anything invalid.
 */
function withConnectionStringSource(error: unknown, source: string | undefined): unknown {
  if (!(error instanceof PostgresTlsConfigError) || !source) return error;
  if (error.message.includes("connection string source:")) return error;
  const reason = error.message.replace(/^Postgres TLS configuration is invalid: /, "");
  return new PostgresTlsConfigError(`${reason}; connection string source: ${source}`);
}

export function resolvePostgresTlsConnection(
  connectionString: string,
  deps: PostgresTlsDeps = {}
): PostgresTlsConnection | null {
  const env = deps.env ?? process.env;
  // Managed commit-durability profile (opt-in): refuse before any dial when the
  // flag is invalid, TLS is missing, or PGOPTIONS carries a synchronous_commit override.
  assertSyncCommitProfile({ env });
  const rawDir = env[POSTGRES_TLS_DIR_ENV];
  if (rawDir === undefined) return null;

  try {
    const dir = resolveTlsDirectory(rawDir, deps.isDirectory ?? defaultIsDirectory);
    const parsed = parseStrictDsn(connectionString);
    const readFile = deps.readFile ?? defaultReadFile;
    const ca = readMaterial(dir, CA_FILE, readFile, PEM_PATTERN);
    const cert = readMaterial(dir, CERT_FILE, readFile, PEM_PATTERN);
    const key = readMaterial(dir, KEY_FILE, readFile, PEM_PATTERN);

    const { servername, ...endpoint } = parsed;
    return {
      ...endpoint,
      ssl: {
        ca,
        cert,
        key,
        rejectUnauthorized: true,
        servername,
      },
    };
  } catch (error) {
    throw withConnectionStringSource(error, deps.connectionStringSource);
  }
}

/**
 * Under the opt-in, one client certificate identifies one database login, so a
 * second connection that names a different user cannot authenticate with it.
 * Reject that before any dial. Both DSNs are validated; the message names no
 * user, host or secret. Without the opt-in this does nothing.
 */
export function assertSameDatabaseUser(
  primaryConnectionString: string,
  otherConnectionString: string,
  deps: PostgresTlsDeps = {}
): void {
  const env = deps.env ?? process.env;
  if (env[POSTGRES_TLS_DIR_ENV] === undefined) return;
  const primary = resolvePostgresTlsConnection(primaryConnectionString, deps);
  const other = resolvePostgresTlsConnection(otherConnectionString, deps);
  if (primary && other && primary.username !== other.username) {
    throw new PostgresTlsConfigError(
      "the session connection must use the same database user as the pooled connection, because one client certificate identifies one login"
    );
  }
}

/**
 * Open a client for an explicit migration target. The verified-TLS opt-in
 * carries the persistence source's credentials and trust root, so it applies
 * only when the target IS that source; any other target keeps the plain
 * connection-string behavior and never sees them.
 */
export function createPostgresClientForTarget(
  factory: typeof postgres,
  targetConnectionString: string,
  sourceConnectionString: string | undefined,
  options: Record<string, unknown>,
  deps?: PostgresTlsDeps
): ReturnType<typeof postgres> {
  if (sourceConnectionString !== undefined && targetConnectionString === sourceConnectionString) {
    return createPostgresClientWithOptionalTls(factory, targetConnectionString, options, deps);
  }
  return factory(targetConnectionString, options);
}

/**
 * Open a postgres-js client, using the verified-TLS options when the opt-in is
 * present and `factory(connectionString, options)` exactly as before otherwise.
 *
 * With the opt-in the URL is NOT passed on: the driver receives one options
 * object, so there is a single parse of the connection string.
 */
export function createPostgresClientWithOptionalTls(
  factory: typeof postgres,
  connectionString: string,
  options: Record<string, unknown>,
  deps?: PostgresTlsDeps
): ReturnType<typeof postgres> {
  assertSyncCommitProfile({ env: deps?.env ?? process.env, options });
  const tls = resolvePostgresTlsConnection(connectionString, deps);
  if (!tls) return factory(connectionString, options);
  return factory({ ...options, ...tls });
}
