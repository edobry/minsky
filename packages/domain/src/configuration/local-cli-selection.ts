/**
 * Private local CLI database selection (mt#5667).
 *
 * A standalone `minsky` CLI process or a DB-backed hook can inherit a service
 * role or reach the old configured endpoint while a local database is being
 * migrated. A user may opt in, per user and without a shell export, by placing
 * a private selection file at `<home>/.local/state/minsky/local-cli.json`:
 *
 *   { "version": 1, "mode": "hold" }
 *     Maintenance hold: refuse before any database socket is opened.
 *   { "version": 1, "mode": "cli", "port": 5433, "database": "minsky",
 *     "tlsDir": "/abs/dir", "passwordFile": "/abs/file" }
 *     Route to the `minsky_cli` role on loopback with verified mutual TLS.
 *
 * The file holds references only. The password and key material stay in
 * separate user-owned files that are read here and never echoed.
 *
 * Absent file: nothing changes. Native service starts (`mcp start`, `ops start`,
 * `cockpit start`) are never rerouted. POSIX only: a non-POSIX or relative HOME
 * is treated as "no selection". This does not fence old binaries or direct
 * PostgreSQL clients; database-side admission control remains required.
 */
import { lstatSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import {
  POSTGRES_TLS_DIR_ENV,
  registerSelectedPassword,
  resetSelectedPasswordsForTests,
  resolvePostgresTlsConnection,
} from "../persistence/postgres-tls";

export const LOCAL_CLI_ROLE = "minsky_cli";
export const LOCAL_CLI_SELECTION_RELATIVE_PATH = ".local/state/minsky/local-cli.json";

const LOOPBACK_HOST = "127.0.0.1";
const TRANSACTION_POOLER_PORT = 6543;
const DATABASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const TLS_FILES = ["ca.crt", "tls.crt", "tls.key"] as const;
const SERVICE_TOP_LEVEL = new Set(["mcp", "ops", "cockpit"]);
/** The only global option that may precede a command on a supported service start. */
const LEADING_GLOBAL_OPTIONS = new Set(["--non-interactive"]);

/** Thrown for a malformed or untrusted selection. Messages carry no path or secret. */
export class LocalCliSelectionError extends Error {
  constructor(reason: string) {
    super(`Local CLI database selection is invalid: ${reason}`);
    this.name = "LocalCliSelectionError";
  }
}

/** Thrown while the selection says a maintenance hold is in effect. */
export class LocalCliMaintenanceHoldError extends Error {
  constructor() {
    super(
      "Local database maintenance hold is active: this client will not connect. " +
        "Remove the local CLI selection to restore the previous routing."
    );
    this.name = "LocalCliMaintenanceHoldError";
  }
}

export interface LocalFileStat {
  uid: number;
  mode: number;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  /** Sticky bit (0o1000). Only a root-owned sticky directory may be group/other writable. */
  sticky?: boolean;
}

export interface LocalCliSelectionDeps {
  env: Record<string, string | undefined>;
  /** Command arguments after the executable and script. Hooks pass `[]`. */
  argv: readonly string[];
  /** Current user's uid; `null` where the platform has none. */
  uid: number | null;
  /**
   * `null` ONLY for a path that does not exist. Any other failure must throw so
   * an unreadable selection is never mistaken for "no selection".
   */
  stat: (path: string) => LocalFileStat | null;
  readFile: (path: string) => string;
  /** True when process configuration was initialized before this call. */
  configurationInitialized: boolean;
}

export type LocalCliSelectionResult =
  | { status: "absent" }
  | { status: "bypassed" }
  | { status: "applied" };

const defaultStat = (path: string): LocalFileStat | null => {
  try {
    const s = lstatSync(path);
    return {
      uid: s.uid,
      mode: s.mode & 0o777,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
      isSymlink: s.isSymbolicLink(),
      sticky: (s.mode & 0o1000) !== 0,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw err;
  }
};

export function defaultLocalCliSelectionDeps(
  overrides: Partial<LocalCliSelectionDeps> = {}
): LocalCliSelectionDeps {
  return {
    env: process.env,
    argv: process.argv.slice(2),
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    stat: defaultStat,
    readFile: (path) => readFileSync(path).toString(),
    configurationInitialized: false,
    ...overrides,
  };
}

/**
 * True only for the supported native service starts: `mcp start`, `ops start`
 * and `cockpit start`, optionally after `--non-interactive`. Flags after the
 * subcommand (such as `--local-daemon`) never make an ordinary command a
 * service, and no other positional shape counts.
 */
export function isNativeServiceInvocation(argv: readonly string[]): boolean {
  let i = 0;
  while (i < argv.length && LEADING_GLOBAL_OPTIONS.has(argv[i] ?? "")) i++;
  const first = argv[i];
  const second = argv[i + 1];
  return first !== undefined && SERVICE_TOP_LEVEL.has(first) && second === "start";
}

function safeStat(deps: LocalCliSelectionDeps, path: string, label: string): LocalFileStat | null {
  try {
    return deps.stat(path);
  } catch {
    // intentional-swallow: the fs error text embeds the path; only the label is reported.
    throw new LocalCliSelectionError(`${label} cannot be inspected`);
  }
}

function safeRead(deps: LocalCliSelectionDeps, path: string, label: string): string {
  try {
    return deps.readFile(path);
  } catch {
    // intentional-swallow: the fs error text embeds the path; only the label is reported.
    throw new LocalCliSelectionError(`${label} is unavailable`);
  }
}

function requireCleanAbsolute(path: string, label: string): void {
  if (
    !posix.isAbsolute(path) ||
    path.includes("\0") ||
    path.split("/").includes("..") ||
    posix.normalize(path) !== path
  ) {
    throw new LocalCliSelectionError(`${label} must be a normalized absolute path`);
  }
}

/**
 * Every ancestor of `path`, from `/` down, must be unable to redirect it: not a
 * link, owned by
 * root or this user, and not writable by group or others. The one exception is
 * a root-owned sticky directory such as `/tmp` or `/private/tmp`, where others
 * cannot rename or remove entries they do not own.
 */
function requireSafeAncestors(deps: LocalCliSelectionDeps, path: string, label: string): void {
  const parts = path.split("/").filter((part) => part !== "");
  const chain = ["/"];
  let current = "";
  for (const part of parts.slice(0, -1)) {
    current += `/${part}`;
    chain.push(current);
  }
  for (const ancestor of chain) {
    const s = safeStat(deps, ancestor, label);
    if (!s) throw new LocalCliSelectionError(`${label} has an unavailable parent directory`);
    if (s.isSymlink) {
      throw new LocalCliSelectionError(`${label} has a parent that is a symbolic link`);
    }
    if (!s.isDirectory) throw new LocalCliSelectionError(`${label} has a non-directory parent`);
    if (deps.uid !== null && s.uid !== 0 && s.uid !== deps.uid) {
      throw new LocalCliSelectionError(`${label} has a parent owned by another user`);
    }
    if ((s.mode & 0o022) !== 0 && !(s.sticky === true && s.uid === 0)) {
      throw new LocalCliSelectionError(`${label} has a parent writable by group or others`);
    }
  }
}

function requirePrivate(
  deps: LocalCliSelectionDeps,
  path: string,
  kind: "file" | "directory",
  label: string
): void {
  requireCleanAbsolute(path, label);
  requireSafeAncestors(deps, path, label);
  const s = safeStat(deps, path, label);
  if (!s) throw new LocalCliSelectionError(`${label} is unavailable`);
  if (s.isSymlink) throw new LocalCliSelectionError(`${label} must not be a symbolic link`);
  if (kind === "file" ? !s.isFile : !s.isDirectory) {
    throw new LocalCliSelectionError(`${label} is not a ${kind}`);
  }
  if (deps.uid !== null && s.uid !== deps.uid) {
    throw new LocalCliSelectionError(`${label} is not owned by the current user`);
  }
  if ((s.mode & 0o077) !== 0) {
    throw new LocalCliSelectionError(`${label} must not be accessible to group or others`);
  }
}

function readString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v === "") {
    throw new LocalCliSelectionError(`"${key}" must be a non-empty string`);
  }
  return v;
}

/** Variables that can carry another route to the database. Unrelated tuning is left alone. */
function isCompetingRouteName(name: string): boolean {
  if (name === "DATABASE_URL") return true;
  if (name.startsWith("MINSKY_SESSIONDB_")) return true;
  if (name === "MINSKY_POSTGRES_URL" || name === "MINSKY_POSTGRES_SESSION_URL") return true;
  const m = /^MINSKY_PERSISTENCE_POSTGRES_(.+)$/.exec(name);
  if (!m) return false;
  const tail = (m[1] ?? "").replace(/_/g, "");
  return ["URL", "CONNECTIONSTRING", "SESSIONCONNECTIONSTRING", "SESSIONURL"].includes(tail);
}

/** The DSN applied by this process, so repeat calls are idempotent. */
type Environment = LocalCliSelectionDeps["env"];
let routes = new WeakMap<Environment, string>();

/**
 * The selected PASSWORDLESS URL for this env. The password is held only by the
 * DB client boundary (`registerSelectedPassword`), so configuration, display and
 * provenance never carry it.
 */
export function selectedCliUrl(env: Environment): string | undefined {
  return routes.get(env);
}

/** Parse the password file: one optional trailing LF, no other line breaks or NUL. */
function parsePassword(raw: string): string {
  const password = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (/[\r\n\0]/.test(password)) {
    throw new LocalCliSelectionError("password file has malformed line endings");
  }
  if (password === "") throw new LocalCliSelectionError("password file is empty");
  return password;
}

/**
 * Apply the selection (if any) to `deps.env`, before configuration is loaded.
 * Throws {@link LocalCliMaintenanceHoldError} or {@link LocalCliSelectionError}
 * before any database socket exists, and never mutates `deps.env` on failure.
 * Idempotent within one process.
 */
export function applyLocalCliSelection(
  deps: LocalCliSelectionDeps = defaultLocalCliSelectionDeps()
): LocalCliSelectionResult {
  const home = deps.env.HOME;
  if (!home || home.includes("\0") || !posix.isAbsolute(home)) return { status: "absent" };
  const selectionPath = `${home.replace(/(.)\/+$/, "$1")}/${LOCAL_CLI_SELECTION_RELATIVE_PATH}`;
  // Classify first: a native service start must never fail on the selection's inspectability.
  if (isNativeServiceInvocation(deps.argv)) return { status: "bypassed" };
  const present = safeStat(deps, selectionPath, "selection file");
  if (!present) return { status: "absent" };

  requirePrivate(deps, selectionPath, "file", "selection file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(safeRead(deps, selectionPath, "selection file"));
  } catch (err) {
    if (err instanceof LocalCliSelectionError) throw err;
    // intentional-swallow: parser diagnostics can quote file content.
    throw new LocalCliSelectionError("selection file is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LocalCliSelectionError("selection file must be a JSON object");
  }
  const sel = parsed as Record<string, unknown>;
  if (sel.version !== 1) throw new LocalCliSelectionError("unsupported version");

  if (sel.mode === "hold") throw new LocalCliMaintenanceHoldError();
  if (sel.mode !== "cli") throw new LocalCliSelectionError('"mode" must be "cli" or "hold"');

  if (sel.role !== undefined && sel.role !== LOCAL_CLI_ROLE) {
    throw new LocalCliSelectionError(`role must be ${LOCAL_CLI_ROLE}`);
  }
  if (sel.host !== undefined && sel.host !== LOOPBACK_HOST) {
    throw new LocalCliSelectionError(`host must be ${LOOPBACK_HOST}`);
  }
  const port = sel.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LocalCliSelectionError('"port" must be an integer from 1 to 65535');
  }
  if (port === TRANSACTION_POOLER_PORT) {
    throw new LocalCliSelectionError('"port" 6543 is a transaction pooler port');
  }
  const database = readString(sel, "database");
  if (!DATABASE_PATTERN.test(database)) {
    throw new LocalCliSelectionError('"database" has an invalid name');
  }
  const tlsDir = readString(sel, "tlsDir");
  const passwordFile = readString(sel, "passwordFile");
  requirePrivate(deps, tlsDir, "directory", "TLS directory");
  for (const name of TLS_FILES) requirePrivate(deps, `${tlsDir}/${name}`, "file", name);
  requirePrivate(deps, passwordFile, "file", "password file");

  const password = parsePassword(safeRead(deps, passwordFile, "password file"));
  const endpoint = new URL(`postgresql://${LOOPBACK_HOST}:${port}/${database}?sslmode=verify-full`);
  endpoint.username = LOCAL_CLI_ROLE;
  const passwordlessUrl = endpoint.href;
  endpoint.password = encodeURIComponent(password);
  const url = endpoint.href;

  // Validate the TLS material (PEM present) and DSN shape before touching env,
  // so a failure leaves the environment unchanged and no socket is opened.
  try {
    resolvePostgresTlsConnection(url, {
      env: { [POSTGRES_TLS_DIR_ENV]: tlsDir },
      isDirectory: (p) => safeStat(deps, p, "TLS directory")?.isDirectory === true,
      readFile: (p) => safeRead(deps, p, "TLS material"),
    });
  } catch (err) {
    // The TLS validator's messages never carry a path or secret, so they are safe to relay.
    throw new LocalCliSelectionError(err instanceof Error ? err.message : "TLS material invalid");
  }

  // Configuration loaded before this call may already carry a competing route
  // that env changes cannot reach. Fail closed unless this process applied the same URL.
  if (deps.configurationInitialized && selectedCliUrl(deps.env) !== passwordlessUrl) {
    throw new LocalCliSelectionError(
      "configuration was initialized before the selection was applied"
    );
  }

  for (const name of Object.keys(deps.env)) {
    if (isCompetingRouteName(name)) delete deps.env[name];
  }
  deps.env.MINSKY_PERSISTENCE_BACKEND = "postgres";
  deps.env[POSTGRES_TLS_DIR_ENV] = tlsDir;
  deps.env.MINSKY_AUTO_MIGRATE = "false";
  registerSelectedPassword(passwordlessUrl, password);
  routes.set(deps.env, passwordlessUrl);
  return { status: "applied" };
}

/**
 * Hook entry: never honors a service bypass (a hook's own argv says nothing
 * about the process it runs in), and fails closed if configuration was already
 * initialized by something else.
 */
export function applyLocalCliSelectionForHook(
  configurationInitialized: boolean,
  overrides: Partial<LocalCliSelectionDeps> = {}
): LocalCliSelectionResult {
  return applyLocalCliSelection(
    defaultLocalCliSelectionDeps({ argv: [], configurationInitialized, ...overrides })
  );
}

/** One-line operator message for a thrown selection error, or `null` if unrelated. */
export function describeLocalCliSelectionFailure(err: unknown): string | null {
  if (err instanceof LocalCliMaintenanceHoldError || err instanceof LocalCliSelectionError) {
    return err.message;
  }
  return null;
}

/** Test seam: forget what this process applied. */
export function resetLocalCliSelectionStateForTests(): void {
  routes = new WeakMap();
  resetSelectedPasswordsForTests();
}
