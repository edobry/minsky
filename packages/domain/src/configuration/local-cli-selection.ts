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
 *     An optional "migrate": { "tlsDir", "passwordFile" } names the login that owns the
 *     tables. Only schema migrations use it, in any process ({@link resolveLocalMigrationLogin}).
 *
 * A database address in the environment wins when it names another database, so a command
 * with a test address reaches the test database and never the selected one (mt#6014).
 *
 * The file holds references only. The password and key material stay in
 * separate user-owned files that are read here and never echoed.
 *
 * The command line and hooks apply it at their start. Every other program applies it when it
 * loads its configuration (`loader.ts`).
 *
 * Absent file: nothing changes. Native service starts (`mcp start`, `ops start`,
 * `cockpit start`) are never rerouted. POSIX only: a non-POSIX or relative HOME
 * is treated as "no selection". This does not fence old binaries or direct
 * PostgreSQL clients; database-side admission control remains required.
 */
import { lstatSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  DATABASE_ADDRESS_VARIABLES,
  INCOMPLETE_ADDRESS,
  SESSION_ADDRESS_VARIABLES,
  databaseFromEnvironment,
  databaseTarget,
  looksLikeDatabaseAddress,
} from "./database-address";
import {
  POSTGRES_TLS_DIR_ENV,
  registerSelectedPassword,
  resetSelectedPasswordsForTests,
  resolvePostgresTlsConnection,
} from "../persistence/postgres-tls";

export const LOCAL_CLI_ROLE = "minsky_cli";
/** Marks a one-shot `mcp start` spawned by a CLI helper so it honors local CLI selection. */
export const HONOR_LOCAL_CLI_SELECTION_ENV = "MINSKY_HONOR_LOCAL_CLI_SELECTION";
/** The one login that may create or change tables (`deploy/minikube/logins.sql`). */
export const LOCAL_MIGRATION_ROLE = "minsky_migrate";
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
  /**
   * When false, validate routing and env without writing the process-local password map.
   * Installers use this before publication commits.
   */
  registerPassword?: boolean;
}

export type LocalCliSelectionResult =
  | { status: "absent" }
  | { status: "bypassed" }
  /** The environment names another database, which is used instead. */
  | { status: "environment" }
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

/** Only the two stdio argument lists emitted by the one-shot CLI helpers opt in. */
function isOneShotStdio(argv: readonly string[]): boolean {
  if (argv[0] !== "mcp" || argv[1] !== "start") return false;
  if (argv.length === 2) return true;
  const repo = argv[3];
  return argv.length === 4 && argv[2] === "--repo" && !!repo?.trim() && !repo.startsWith("-");
}

/** Consume the signal even on a hold, an absent selection or a different service start. */
function takeOneShotSelection({ argv, env }: LocalCliSelectionDeps): boolean {
  const marked = env[HONOR_LOCAL_CLI_SELECTION_ENV] === "1";
  delete env[HONOR_LOCAL_CLI_SELECTION_ENV];
  return marked && isOneShotStdio(argv);
}

/** Child env for `minsky mcp call` / `inspect` / `tools`, which spawn `mcp start`. */
export function envForOneShotMcpStart(
  env: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  return { ...env, [HONOR_LOCAL_CLI_SELECTION_ENV]: "1" };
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

const ADDRESS_NAMES: ReadonlySet<string> = new Set(DATABASE_ADDRESS_VARIABLES);
const SESSION_ADDRESS_NAMES: ReadonlySet<string> = new Set(SESSION_ADDRESS_VARIABLES);

/**
 * Leftover names of a route that the command line does not read. They are removed. So is
 * DATABASE_URL: Bun loads it from the .env file of whatever project a command runs in.
 */
function isUnreadRouteName(name: string): boolean {
  if (ADDRESS_NAMES.has(name) || SESSION_ADDRESS_NAMES.has(name)) return false;
  if (name === "DATABASE_URL" || name.startsWith("MINSKY_SESSIONDB_")) return true;
  const tail = /^MINSKY_PERSISTENCE_POSTGRES_(.+)$/.exec(name)?.[1]?.replace(/_/g, "") ?? "";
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

/** The selection file's path, or null when HOME cannot hold one. */
function selectionPathFor(env: Environment): string | null {
  const home = env.HOME;
  if (!home || home.includes("\0") || !posix.isAbsolute(home)) return null;
  return `${home.replace(/(.)\/+$/, "$1")}/${LOCAL_CLI_SELECTION_RELATIVE_PATH}`;
}

interface Endpoint {
  port: number;
  database: string;
}

/** Read a selection that exists. Throws on a hold, and on anything but a valid "cli" selection. */
function readSelection(
  deps: LocalCliSelectionDeps,
  selectionPath: string
): { selection: Record<string, unknown>; endpoint: Endpoint } {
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
  return { selection: sel, endpoint: { port, database } };
}

/** Read and check one login's private files. Opens no socket and changes nothing. */
function readLogin(
  deps: LocalCliSelectionDeps,
  { port, database }: Endpoint,
  role: string,
  source: Record<string, unknown>
): { passwordlessUrl: string; password: string; tlsDir: string } {
  const tlsDir = readString(source, "tlsDir");
  const passwordFile = readString(source, "passwordFile");
  requirePrivate(deps, tlsDir, "directory", "TLS directory");
  for (const name of TLS_FILES) requirePrivate(deps, `${tlsDir}/${name}`, "file", name);
  requirePrivate(deps, passwordFile, "file", "password file");

  const password = parsePassword(safeRead(deps, passwordFile, "password file"));
  const endpoint = new URL(`postgresql://${LOOPBACK_HOST}:${port}/${database}?sslmode=verify-full`);
  endpoint.username = role;
  const passwordlessUrl = endpoint.href;
  endpoint.password = encodeURIComponent(password);
  const url = endpoint.href;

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
  return { passwordlessUrl, password, tlsDir };
}

/** Names that hold a database address, whoever reads them. */
const ADDRESS_LIKE_NAME = /(POSTGRES|DATABASE|SESSIONDB)\w*(URL|URI|DSN|CONNECTION_?STRING)$/;

/**
 * Throws when a variable speaks against changing the selected database.
 *
 * Without a named database every variable counts, by its value and whatever it is called.
 * Somebody who set an address means that database, although the program does not read it, and
 * no list of names can be complete enough for that. What looks like an address but does not
 * say clearly which database it names counts too.
 */
function refuseOtherDatabase(env: Environment, selected: string, isNamed: boolean): void {
  const read = new Set<string>([...ALL_DATABASE_ADDRESS_VARIABLES, ...SESSION_ADDRESS_VARIABLES]);
  for (const [name, value] of Object.entries(env)) {
    if (!value?.trim() || (isNamed && !read.has(name))) continue;
    const target = databaseTarget(value, env);
    if (target === selected) continue;
    const meant = read.has(name) || ADDRESS_LIKE_NAME.test(name) || looksLikeDatabaseAddress(value);
    if (target === null && !meant) continue;
    const advice = isNamed
      ? `Correct or unset it to migrate ${selected}`
      : `Name the database to migrate in ${DATABASE_ADDRESS_VARIABLES[0]}, or unset ${name} ` +
        `to migrate ${selected}`;
    throw new LocalCliSelectionError(
      `${name} in the environment ${target ? `names ${target}` : INCOMPLETE_ADDRESS}. ${advice}`
    );
  }
}

/** The connection of {@link LOCAL_MIGRATION_ROLE}. The password is not part of the URL. */
export interface LocalMigrationLogin {
  url: string;
  tlsDir: string;
}

/**
 * The login for schema migrations, or null when the target is not the selected database.
 *
 * Unlike the selection itself this also serves the Minsky server, where agents run
 * `persistence migrate`: a service's own login cannot change tables.
 *
 * The target decides. A command that names a test database must never reach the live one
 * with the one login that can change it, so anything but the same host, port and database
 * keeps its own connection.
 *
 * Without a target the environment is asked first, with every name that some part of Minsky
 * reads. So a caller that overlooks a variable gets null and not the selected database. And
 * the login is refused while any variable names another database ({@link refuseOtherDatabase}).
 *
 * @param target  The connection string that the caller would use, if it has one
 */
export function resolveLocalMigrationLogin(
  target: string | undefined,
  deps: LocalCliSelectionDeps = defaultLocalCliSelectionDeps()
): LocalMigrationLogin | null {
  const selectionPath = selectionPathFor(deps.env);
  if (!selectionPath || !safeStat(deps, selectionPath, "selection file")) return null;
  const { selection, endpoint } = readSelection(deps, selectionPath);

  const selected = `${LOOPBACK_HOST}:${endpoint.port}/${endpoint.database}`;
  const named = target ?? databaseFromEnvironment(deps.env)?.address;
  if (named !== undefined && databaseTarget(named, deps.env) !== selected) return null;
  refuseOtherDatabase(deps.env, selected, named !== undefined);

  const { migrate } = selection;
  if (typeof migrate !== "object" || migrate === null || Array.isArray(migrate)) {
    throw new LocalCliSelectionError(
      `it has no "migrate" login, and only ${LOCAL_MIGRATION_ROLE} may change ${selected}`
    );
  }
  const login = readLogin(deps, endpoint, LOCAL_MIGRATION_ROLE, migrate as Record<string, unknown>);
  registerSelectedPassword(login.passwordlessUrl, login.password);
  return { url: login.passwordlessUrl, tlsDir: login.tlsDir };
}

/**
 * Decide between the selection and an address in the environment, without changing it.
 *
 * A child of a Minsky service inherits that service's login on the selected database. Such
 * a route is removed. An address of another database was given on purpose, so it wins.
 * Throws when it is not clear which database is meant.
 */
function readEnvironmentRoute(
  env: Environment,
  selected: string
): { other?: string; inherited: boolean; remove: string[] } {
  const others = new Map<string, string>();
  const remove = Object.keys(env).filter(isUnreadRouteName);
  let otherSession = "";
  let inherited = false;
  for (const name of [...ADDRESS_NAMES, ...SESSION_ADDRESS_NAMES]) {
    const value = env[name];
    if (value === undefined) continue;
    const target = value.trim() === "" ? selected : databaseTarget(value, env);
    if (target === null) {
      throw new LocalCliSelectionError(`${name} in the environment ${INCOMPLETE_ADDRESS}`);
    }
    if (target === selected) {
      remove.push(name);
      inherited = true;
    } else if (ADDRESS_NAMES.has(name)) {
      others.set(target, value);
    } else {
      otherSession = name;
    }
  }
  const [other, conflict] = others.values();
  if (conflict !== undefined) {
    throw new LocalCliSelectionError(
      `the environment names two different databases, ${[...others.keys()].join(" and ")}`
    );
  }
  if (other === undefined && otherSession) {
    throw new LocalCliSelectionError(
      `only ${otherSession} in the environment names another database than the selection`
    );
  }
  // The certificate directory came with the inherited login, and a plain address has no
  // use for it.
  if (other !== undefined && inherited && !other.includes("sslmode=verify-full")) {
    remove.push(POSTGRES_TLS_DIR_ENV);
  }
  return { other, inherited, remove };
}

/**
 * Apply the selection (if any) to `deps.env`, before configuration is loaded.
 * Throws {@link LocalCliMaintenanceHoldError} or {@link LocalCliSelectionError}
 * before any database socket exists. Only the transient child signal is removed on failure.
 * Idempotent within one process.
 */
export function applyLocalCliSelection(
  deps: LocalCliSelectionDeps = defaultLocalCliSelectionDeps()
): LocalCliSelectionResult {
  if (!takeOneShotSelection(deps) && isNativeServiceInvocation(deps.argv)) {
    return { status: "bypassed" };
  }
  return applySelection(deps);
}

function applySelection(deps: LocalCliSelectionDeps): LocalCliSelectionResult {
  const selectionPath = selectionPathFor(deps.env);
  if (!selectionPath) return { status: "absent" };
  const present = safeStat(deps, selectionPath, "selection file");
  if (!present) return { status: "absent" };

  // Everything is read and checked before env is touched, so a failure changes nothing.
  const { selection, endpoint } = readSelection(deps, selectionPath);
  const { passwordlessUrl, password, tlsDir } = readLogin(
    deps,
    endpoint,
    LOCAL_CLI_ROLE,
    selection
  );

  const { other, inherited, remove } = readEnvironmentRoute(
    deps.env,
    `${LOOPBACK_HOST}:${endpoint.port}/${endpoint.database}`
  );
  // A configuration that was loaded before this call can hold a route that env changes no
  // longer reach. Fail closed unless it can only have come from the route that wins.
  const settled = other === undefined ? selectedCliUrl(deps.env) === passwordlessUrl : !inherited;
  if (deps.configurationInitialized && !settled) {
    throw new LocalCliSelectionError(
      "configuration was initialized before the selection was applied"
    );
  }

  for (const name of remove) delete deps.env[name];
  if (other !== undefined) {
    // Otherwise a LISTEN address in the config file would still point elsewhere. A
    // transaction pooler cannot LISTEN, and the provider finds the right port by itself.
    const listens = [...SESSION_ADDRESS_NAMES].some((name) => deps.env[name] !== undefined);
    if (!listens && !databaseTarget(other, deps.env)?.includes(`:${TRANSACTION_POOLER_PORT}/`)) {
      deps.env.MINSKY_POSTGRES_SESSION_URL = other;
    }
    return { status: "environment" };
  }
  deps.env.MINSKY_PERSISTENCE_BACKEND = "postgres";
  deps.env[POSTGRES_TLS_DIR_ENV] = tlsDir;
  deps.env.MINSKY_AUTO_MIGRATE = "false";
  if (deps.registerPassword !== false) {
    registerSelectedPassword(passwordlessUrl, password);
  }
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

let databaseService = false;

/**
 * Called by a service that is not started through the command line, before it loads its
 * configuration. Its login comes from its environment, and a hold does not stop it.
 */
export function declareDatabaseService(): void {
  databaseService = true;
}

/**
 * Entry for every other program, called when configuration is loaded (mt#6014). Workspace
 * scripts load it by themselves, so without this they would ignore the selection and a hold.
 *
 * A child of a Minsky service carries that service's complete login, which some children
 * hand on, such as the Reviewer's starter and the capacity jobs. It stays as it is.
 */
export function applyLocalCliSelectionForProgram(
  deps: LocalCliSelectionDeps = defaultLocalCliSelectionDeps()
): LocalCliSelectionResult {
  const oneShot = takeOneShotSelection(deps);
  if (databaseService || (!oneShot && isNativeServiceInvocation(deps.argv))) {
    return { status: "bypassed" };
  }
  const selectionPath = selectionPathFor(deps.env);
  if (!selectionPath || !safeStat(deps, selectionPath, "selection file")) {
    return { status: "absent" };
  }
  const { endpoint } = readSelection(deps, selectionPath);
  const selected = `${LOOPBACK_HOST}:${endpoint.port}/${endpoint.database}`;
  const named = [...ADDRESS_NAMES].flatMap((name) => deps.env[name]?.trim() || []);
  const complete =
    named.length > 0 && named.every((url) => databaseTarget(url, deps.env) === selected);
  if (complete && deps.env[POSTGRES_TLS_DIR_ENV]) return { status: "bypassed" };
  return applySelection(deps);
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
  databaseService = false;
  routes = new WeakMap();
  resetSelectedPasswordsForTests();
}
