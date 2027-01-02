#!/usr/bin/env bun
/**
 * Worker-side installer and inspector for private Postgres CLI client files (mt#7020).
 *
 * Receives the provider-independent sealed package from Codex or Claude transport, verifies
 * the caller's independently confirmed assignment and machine recipient fingerprint, stages
 * owner-only files (`0700` dirs / `0600` files) under `<home>/.local/state/minsky/postgres-client/`,
 * validates them through the real `local-cli-selection` + `postgres-tls` checks, and atomically
 * publishes `<home>/.local/state/minsky/local-cli.json` without overwriting a new selection.
 *
 * Launch only through withPostgresClientFiles or an equivalent check at the worker.
 * Stop on any failed handoff, absent selection, competing inherited database address,
 * or unexpected TLS directory. Never run an ordinary CLI or hook as a fallback.
 * The local reader leaves inherited routing intact without a selection and gives a
 * different database in the environment priority. A preview cannot authorize launch.
 *
 * CLI usage (preview by default; pass `--execute` to write files):
 *   bun scripts/cloud-workspace/postgres-client-files.ts inspect \
 *     --provider <codex-cloud|claude-cloud> --workspace <id> --conversation <id> \
 *     --recipient-fingerprint <sha256> --database <name> --port <port> [--home <dir>] --checkout <dir>
 *   bun scripts/cloud-workspace/postgres-client-files.ts install \
 *     --provider <codex-cloud|claude-cloud> --workspace <id> --conversation <id> \
 *     --exchange <hex32> --recipient-fingerprint <sha256> \
 *     --private-key-file <path> --database <name> --port <port> [--home <dir>] --checkout <dir> [--execute] < package.json
 *
 * Secrets and sealed packages are read from stdin or owner-only files, never CLI arguments,
 * and are never echoed to stdout, stderr, metadata files or error messages.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";

import {
  applyLocalCliSelection,
  selectedCliUrl,
  LOCAL_CLI_ROLE,
  LOCAL_CLI_SELECTION_RELATIVE_PATH,
  type LocalFileStat,
} from "@minsky/domain/configuration/local-cli-selection";
import { POSTGRES_TLS_DIR_ENV } from "@minsky/domain/persistence/postgres-tls";
import {
  CLOUD_PROVIDERS,
  type CloudProvider,
  openPostgresClientPackage,
  type PostgresClientBinding,
  type PostgresClientPayload,
  PostgresHandoverRefusedError,
  type SealedPostgresClientPackage,
  validatePostgresClientPayload,
} from "@minsky/domain/session/cloud/postgres-client-handover";
import { lockLocalCliSelection } from "../lib/local-cli-selection-lock";

export const POSTGRES_CLIENT_STATE_DIR_RELATIVE = ".local/state/minsky";
export const POSTGRES_CLIENT_DIR_NAME = "postgres-client";
export const POSTGRES_CLIENT_METADATA_FILE = "metadata.json";

const METADATA_VERSION = 1;
const INSTALL_DIR_PREFIX = "install-";
const STAGING_DIR_PREFIX = ".staging-";
const SELECTION_TMP_PREFIX = ".local-cli.json.tmp-";
const INSTALL_DIR_PATTERN = /^install-([0-9a-f]{32})$/;
const USAGE =
  "Usage: postgres-client-files.ts inspect --provider <codex-cloud|claude-cloud> --workspace <id> " +
  "--conversation <id> --recipient-fingerprint <sha256> --database <name> --port <port> [--home <dir>] --checkout <dir>\n" +
  "       postgres-client-files.ts install --provider <codex-cloud|claude-cloud> --workspace <id> " +
  "--conversation <id> --exchange <hex32> --recipient-fingerprint <sha256> " +
  "--private-key-file <path> --database <name> --port <port> [--home <dir>] --checkout <dir> [--execute] < package.json";

/** Caller's independently confirmed assignment and machine identity for reuse checks. */
export interface PostgresClientAssignment {
  provider: CloudProvider;
  workspaceId: string;
  conversationId: string;
  recipientFingerprint: string;
  database: string;
  port: number;
}

/** Inputs required to open, validate and install one sealed Postgres client package. */
export interface PostgresClientInstallRequest {
  expectedEndpoint: Pick<PostgresClientAssignment, "database" | "port">;
  expectedBinding: PostgresClientBinding;
  sealedPackage: string | SealedPostgresClientPackage;
  privateKey: string;
  homeDir: string;
  checkoutDir: string;
}

/** Injectable POSIX filesystem boundary for deterministic testing and fault injection. */
export interface PostgresClientFs {
  realpath(path: string): string;
  lstat(path: string): LocalFileStat | null;
  readFile(path: string): string;
  /** Identify a regular file only if its bytes match exactly. */
  matchingFile(path: string, expected: string): string | null;
  lockDirectory(path: string): () => void;
  mkdirPrivate(path: string): void;
  writePrivate(path: string, content: string): void;
  /** Link the complete staged file at an absent path. False means another writer won. */
  linkNew(from: string, to: string): boolean;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  rm(path: string): void;
}

/** Injectable runtime dependencies for installer and inspection helpers. */
export interface PostgresClientFilesDeps {
  fs?: PostgresClientFs;
  uid?: number | null;
  webCrypto?: Crypto;
  nowMs?: number;
  randomHex?: (bytes: number) => string;
  /** Check the intended child environment before publishing a new selection. */
  launchEnv?: Readonly<Record<string, string | undefined>>;
}

export type PostgresClientInspectionResult =
  | {
      status: "reusable";
      selectionPath: string;
      tlsDir: string;
      passwordFile: string;
      database: string;
      port: number;
      role: typeof LOCAL_CLI_ROLE;
      binding: PostgresClientBinding;
    }
  | { status: "absent"; selectionPath: string; reason: string }
  | { status: "needs-fresh-delivery"; selectionPath: string; reason: string }
  | { status: "incompatible"; selectionPath: string; reason: string };

export type PostgresClientInstallStep =
  | "destination"
  | "existing-selection"
  | "open"
  | "stage"
  | "validate"
  | "publish";

export type PostgresClientInstallResult =
  | {
      status: "installed";
      selectionPath: string;
      tlsDir: string;
      passwordFile: string;
      database: string;
      port: number;
      role: typeof LOCAL_CLI_ROLE;
      binding: PostgresClientBinding;
      replacedPrevious: boolean;
    }
  | {
      status: "failed";
      failedStep: PostgresClientInstallStep;
      message: string;
      preservedPrevious: boolean;
    };

export type PostgresClientEnsureResult =
  | {
      status: "reused";
      selectionPath: string;
      tlsDir: string;
      passwordFile: string;
      database: string;
      port: number;
      role: typeof LOCAL_CLI_ROLE;
      binding: PostgresClientBinding;
    }
  | PostgresClientInstallResult;

export interface EnsurePostgresClientFilesOptions {
  assignment: PostgresClientAssignment;
  homeDir: string;
  checkoutDir: string;
  /** Invoked only when no valid reusable installation exists for this machine and assignment. */
  requestFreshDelivery: () => Promise<
    Pick<PostgresClientInstallRequest, "expectedBinding" | "sealedPackage" | "privateKey">
  >;
}

export interface PostgresClientCliDeps extends PostgresClientFilesDeps {
  readStdin: () => Promise<string>;
  print: (line: string) => void;
  printError: (line: string) => void;
  defaultHomeDir?: string;
}

const managedMetadataSchema = z.strictObject({
  version: z.literal(METADATA_VERSION),
  provider: z.enum(CLOUD_PROVIDERS),
  workspaceId: z.string().min(1).max(200),
  conversationId: z.string().min(1).max(200),
  exchangeId: z.string().regex(/^[0-9a-f]{32}$/),
  recipientFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  role: z.literal(LOCAL_CLI_ROLE),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(128),
  installedAt: z.iso.datetime(),
  materialSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

type ManagedMetadata = z.infer<typeof managedMetadataSchema>;

const selectionFileSchema = z.strictObject({
  version: z.literal(1),
  mode: z.literal("cli"),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(128),
  tlsDir: z.string().min(1),
  passwordFile: z.string().min(1),
});

class InstallFailure extends Error {
  constructor(
    readonly step: PostgresClientInstallStep,
    message: string
  ) {
    super(message);
  }
}

/** Real POSIX filesystem adapter enforcing owner-only modes (`0700` dirs, `0600` files). */
export function realPostgresClientFs(): PostgresClientFs {
  return {
    realpath: (path) => realpathSync(path),
    lstat(path) {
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
    },
    readFile: (path) => readFileSync(path, "utf8"),
    matchingFile(path, expected) {
      const stat = lstatSync(path, { bigint: true });
      const bytes = Buffer.from(expected, "utf8");
      if (!stat.isFile() || stat.size !== BigInt(bytes.length)) return null;
      const stored = readFileSync(path);
      if (stored.length !== bytes.length || !timingSafeEqual(stored, bytes)) return null;
      return `${stat.dev}:${stat.ino}`;
    },
    lockDirectory: lockLocalCliSelection,
    mkdirPrivate(path) {
      mkdirSync(path, { mode: 0o700 });
      chmodSync(path, 0o700);
    },
    writePrivate(path, content) {
      writeFileSync(path, content, { mode: 0o600, flag: "wx" });
      chmodSync(path, 0o600);
    },
    linkNew(from, to) {
      try {
        linkSync(from, to);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false;
        throw error;
      }
    },
    rename: (from, to) => renameSync(from, to),
    unlink: (path) => unlinkSync(path),
    rm: (path) => rmSync(path, { recursive: true, force: true }),
  };
}

function resolveDeps(deps: PostgresClientFilesDeps = {}) {
  return {
    fs: deps.fs ?? realPostgresClientFs(),
    uid:
      deps.uid !== undefined
        ? deps.uid
        : typeof process.getuid === "function"
          ? process.getuid()
          : null,
    webCrypto: deps.webCrypto ?? crypto,
    nowMs: deps.nowMs ?? Date.now(),
    randomHex: deps.randomHex ?? ((bytes: number) => randomBytes(bytes).toString("hex")),
  };
}

function isCleanAbsolutePosix(path: string): boolean {
  return (
    posix.isAbsolute(path) &&
    !path.includes("\0") &&
    !path.split("/").includes("..") &&
    posix.normalize(path) === path
  );
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function sameHex(left: string, right: string): boolean {
  if (left.length !== right.length || left.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(left) || !/^[0-9a-f]+$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function materialDigest(payload: PostgresClientPayload): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        payload.role,
        payload.port,
        payload.database,
        payload.files.caCert,
        payload.files.clientCert,
        payload.files.clientKey,
        payload.files.password,
      ])
    )
    .digest("hex");
}

function requireEndpoint(
  payload: PostgresClientPayload,
  expected: PostgresClientInstallRequest["expectedEndpoint"]
): void {
  if (payload.database !== expected?.database || payload.port !== expected.port) {
    throw new InstallFailure("open", "database or forward port does not match the assignment");
  }
}

function destinationPaths(homeDir: string) {
  const cleanHome = homeDir.replace(/(.)\/+$/, "$1");
  const localDir = `${cleanHome}/.local`;
  const localStateDir = `${localDir}/state`;
  const stateDir = `${cleanHome}/${POSTGRES_CLIENT_STATE_DIR_RELATIVE}`;
  const clientRoot = `${stateDir}/${POSTGRES_CLIENT_DIR_NAME}`;
  const selectionPath = `${cleanHome}/${LOCAL_CLI_SELECTION_RELATIVE_PATH}`;
  return { cleanHome, localDir, localStateDir, stateDir, clientRoot, selectionPath };
}

function verifySafeAncestors(
  fs: PostgresClientFs,
  uid: number | null,
  targetPath: string,
  label: string
): void {
  const parts = targetPath.split("/").filter((part) => part !== "");
  const ancestors = ["/"];
  let current = "";
  for (const part of parts.slice(0, -1)) {
    current += `/${part}`;
    ancestors.push(current);
  }
  for (const ancestor of ancestors) {
    const stat = fs.lstat(ancestor);
    if (!stat) throw new InstallFailure("destination", `${label} has a missing parent directory`);
    if (stat.isSymlink) {
      throw new InstallFailure("destination", `${label} has a symbolic link parent directory`);
    }
    if (!stat.isDirectory) {
      throw new InstallFailure("destination", `${label} has a non-directory parent`);
    }
    if (uid !== null && stat.uid !== 0 && stat.uid !== uid) {
      throw new InstallFailure("destination", `${label} has a parent owned by another user`);
    }
    if ((stat.mode & 0o022) !== 0 && !(stat.sticky === true && stat.uid === 0)) {
      throw new InstallFailure("destination", `${label} has a parent writable by group or others`);
    }
  }
}

function verifyOwnerDirIfExists(
  fs: PostgresClientFs,
  uid: number | null,
  dirPath: string,
  requireOwnerOnly: boolean,
  label: string
): LocalFileStat | null {
  const stat = fs.lstat(dirPath);
  if (!stat) return null;
  if (stat.isSymlink) throw new InstallFailure("destination", `${label} must not be a symlink`);
  if (!stat.isDirectory) throw new InstallFailure("destination", `${label} must be a directory`);
  if (uid !== null && stat.uid !== uid) {
    throw new InstallFailure("destination", `${label} is not owned by the current user`);
  }
  const forbiddenBits = requireOwnerOnly ? 0o077 : 0o022;
  if ((stat.mode & forbiddenBits) !== 0) {
    throw new InstallFailure(
      "destination",
      `${label} has unsafe permissions for private client material`
    );
  }
  return stat;
}

function verifyDestination(
  fs: PostgresClientFs,
  uid: number | null,
  homeDir: string,
  checkoutDir: string
) {
  if (!isCleanAbsolutePosix(homeDir)) {
    throw new InstallFailure(
      "destination",
      "target home directory must be a normalized absolute path"
    );
  }
  const paths = destinationPaths(homeDir);
  if (
    typeof checkoutDir !== "string" ||
    !isCleanAbsolutePosix(checkoutDir) ||
    !fs.lstat(checkoutDir)?.isDirectory ||
    fs.realpath(checkoutDir) !== checkoutDir
  ) {
    throw new InstallFailure("destination", "checkout must be an existing canonical directory");
  }
  if (checkoutDir === "/" || pathsOverlap(paths.stateDir, checkoutDir)) {
    throw new InstallFailure(
      "destination",
      "target state directory must stay outside the repository checkout"
    );
  }
  verifySafeAncestors(fs, uid, paths.cleanHome, "target home directory");
  const homeStat = verifyOwnerDirIfExists(fs, uid, paths.cleanHome, false, "target home directory");
  if (!homeStat) {
    throw new InstallFailure("destination", "target home directory does not exist");
  }
  verifyOwnerDirIfExists(fs, uid, paths.localDir, false, ".local directory");
  verifyOwnerDirIfExists(fs, uid, paths.localStateDir, false, ".local/state directory");
  verifyOwnerDirIfExists(fs, uid, paths.stateDir, true, "Minsky state directory");
  verifyOwnerDirIfExists(fs, uid, paths.clientRoot, true, "Postgres client directory");
  return paths;
}

function verifyPrivateFileStat(
  fs: PostgresClientFs,
  uid: number | null,
  filePath: string,
  step: PostgresClientInstallStep,
  label: string
): LocalFileStat {
  const stat = fs.lstat(filePath);
  if (!stat) throw new InstallFailure(step, `${label} is missing`);
  if (stat.isSymlink) throw new InstallFailure(step, `${label} must not be a symlink`);
  if (!stat.isFile) throw new InstallFailure(step, `${label} must be a regular file`);
  if (uid !== null && stat.uid !== uid) {
    throw new InstallFailure(step, `${label} is not owned by the current user`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new InstallFailure(step, `${label} must be owner-only`);
  }
  return stat;
}

function pendingSelection(dir: string) {
  return `${dir}/previous-selection`;
}

interface ManagedSelection {
  selectionBytes: string;
  selection: z.infer<typeof selectionFileSchema>;
  installDir: string;
  exchangeId: string;
  metadata: ManagedMetadata;
}

function readExistingManagedSelection(
  fs: PostgresClientFs,
  uid: number | null,
  selectionPath: string,
  clientRoot: string,
  assignment: Pick<PostgresClientBinding, "provider" | "workspaceId" | "conversationId">,
  recoverLocked = false
):
  | { state: "absent" }
  | { state: "managed"; managed: ManagedSelection }
  | { state: "incompatible"; reason: string } {
  let stat: LocalFileStat | null;
  try {
    stat = fs.lstat(selectionPath);
  } catch {
    // intentional-swallow: fs error messages can embed paths.
    return { state: "incompatible", reason: "existing selection file cannot be inspected" };
  }
  if (!stat) return { state: "absent" };
  if (stat.isSymlink) {
    return { state: "incompatible", reason: "existing selection path is a symbolic link" };
  }
  if (!stat.isFile) {
    return { state: "incompatible", reason: "existing selection path is not a regular file" };
  }
  if (uid !== null && stat.uid !== uid) {
    return { state: "incompatible", reason: "existing selection file is owned by another user" };
  }
  if ((stat.mode & 0o077) !== 0) {
    return {
      state: "incompatible",
      reason: "existing selection file is accessible to group or others",
    };
  }

  let parsedRaw: unknown;
  let selectionBytes: string;
  try {
    selectionBytes = fs.readFile(selectionPath);
    parsedRaw = JSON.parse(selectionBytes);
  } catch {
    // intentional-swallow: JSON parser errors can quote existing config content.
    return { state: "incompatible", reason: "existing selection file is not valid JSON" };
  }
  const selectionParsed = selectionFileSchema.safeParse(parsedRaw);
  if (!selectionParsed.success) {
    return {
      state: "incompatible",
      reason:
        "existing selection is not a managed CLI-only selection (hold, migrate or custom config)",
    };
  }
  const selection = selectionParsed.data;
  const prefix = `${clientRoot}/`;
  if (!selection.tlsDir.startsWith(prefix) || !selection.passwordFile.startsWith(prefix)) {
    return {
      state: "incompatible",
      reason: "existing selection points outside the managed worker postgres-client directory",
    };
  }
  const relTls = selection.tlsDir.slice(prefix.length);
  const relPw = selection.passwordFile.slice(prefix.length);
  const dirName = relTls.split("/")[0] ?? "";
  const match = INSTALL_DIR_PATTERN.exec(dirName);
  if (!match || relTls !== `${dirName}/tls` || relPw !== `${dirName}/password`) {
    return {
      state: "incompatible",
      reason: "existing selection layout does not match a managed worker installation",
    };
  }

  const installDir = `${clientRoot}/${dirName}`;
  const metadataPath = `${installDir}/${POSTGRES_CLIENT_METADATA_FILE}`;
  try {
    if (!verifyOwnerDirIfExists(fs, uid, installDir, true, "managed generation")) {
      return { state: "incompatible", reason: "existing managed directory is missing" };
    }
    verifyPrivateFileStat(fs, uid, metadataPath, "existing-selection", "installation metadata");
    const metaParsed = managedMetadataSchema.safeParse(JSON.parse(fs.readFile(metadataPath)));
    if (
      !metaParsed.success ||
      metaParsed.data.exchangeId !== match[1] ||
      metaParsed.data.database !== selection.database ||
      metaParsed.data.port !== selection.port
    ) {
      return { state: "incompatible", reason: "existing managed metadata is invalid" };
    }
    if (
      metaParsed.data.provider !== assignment.provider ||
      metaParsed.data.workspaceId !== assignment.workspaceId ||
      metaParsed.data.conversationId !== assignment.conversationId
    ) {
      return {
        state: "incompatible",
        reason: "existing selection belongs to a different assignment",
      };
    }
    // Until validation commits, the old selection is a hard link in the new generation.
    // A dry run can flag it but only a writer holding the directory lock can recover it.
    const backup = pendingSelection(installDir);
    if (fs.lstat(backup)) {
      const pending = { state: "incompatible" as const, reason: "replacement is not committed" };
      if (!recoverLocked) return pending;
      const candidate = fs.matchingFile(selectionPath, selectionBytes);
      const previous = readExistingManagedSelection(fs, uid, backup, clientRoot, assignment);
      if (
        !candidate ||
        previous.state !== "managed" ||
        previous.managed.installDir === installDir ||
        !fs.matchingFile(backup, previous.managed.selectionBytes) ||
        fs.matchingFile(selectionPath, selectionBytes) !== candidate
      ) {
        return pending;
      }
      fs.rename(backup, selectionPath);
      // The selection is already restored if cleanup itself is interrupted.
      fs.rm(installDir);
      return previous;
    }
    // Do not read redirected contents, even when a later digest check would reject them.
    verifyOwnerDirIfExists(fs, uid, selection.tlsDir, true, "managed TLS directory");
    for (const file of [
      selection.passwordFile,
      `${selection.tlsDir}/ca.crt`,
      `${selection.tlsDir}/tls.crt`,
      `${selection.tlsDir}/tls.key`,
    ]) {
      if (fs.lstat(file))
        verifyPrivateFileStat(fs, uid, file, "existing-selection", "managed client file");
    }
    return {
      state: "managed",
      managed: {
        selectionBytes,
        selection,
        installDir,
        exchangeId: match[1] ?? "",
        metadata: metaParsed.data,
      },
    };
  } catch {
    // intentional-swallow: unreadable or malformed managed metadata is reported without echoing paths.
    return { state: "incompatible", reason: "existing managed metadata is missing or unreadable" };
  }
}

type WorkerLogin = Pick<
  z.infer<typeof selectionFileSchema>,
  "port" | "database" | "tlsDir" | "passwordFile"
>;

/** Validate the very bytes used for routing, before the reader can register another password. */
function selectAssignedLogin(
  fs: PostgresClientFs,
  uid: number | null,
  env: Record<string, string | undefined>,
  selectionPath: string,
  sourcePath: string,
  expected: WorkerLogin,
  material: ReadonlyMap<string, string>,
  registerPassword = true
): void {
  const result = applyLocalCliSelection({
    env,
    argv: ["tasks", "list"],
    uid,
    configurationInitialized: false,
    registerPassword,
    stat: (path) => fs.lstat(path === selectionPath ? sourcePath : path),
    readFile: (path) => {
      if (path !== selectionPath) {
        // Check the exact read the CLI consumes before it can register a password.
        const data = fs.readFile(path);
        if (!material.has(path) || material.get(path) !== data) {
          throw new InstallFailure("validate", "worker login material changed");
        }
        return data;
      }
      const raw = fs.readFile(sourcePath);
      const selected = selectionFileSchema.parse(JSON.parse(raw));
      if (
        selected.port !== expected.port ||
        selected.database !== expected.database ||
        selected.tlsDir !== expected.tlsDir ||
        selected.passwordFile !== expected.passwordFile
      ) {
        throw new InstallFailure("validate", "worker selection changed");
      }
      return raw;
    },
  });
  const endpoint = `postgresql://${LOCAL_CLI_ROLE}@127.0.0.1:${expected.port}/${expected.database}?sslmode=verify-full`;
  if (
    result.status !== "applied" ||
    env[POSTGRES_TLS_DIR_ENV] !== expected.tlsDir ||
    selectedCliUrl(env) !== endpoint
  ) {
    throw new InstallFailure(
      "validate",
      "the worker environment does not select the assigned login"
    );
  }
}

function ensureDirectoryChain(fs: PostgresClientFs, dirs: string[]): void {
  for (const dir of dirs) {
    if (!fs.lstat(dir)) fs.mkdirPrivate(dir);
  }
}

/**
 * Inspect whether `<homeDir>` already holds a valid, reusable Postgres CLI installation for
 * `assignment` (matching provider, workspace, conversation, current machine fingerprint and
 * the assigned database and port).
 *
 * Read-only: writes nothing and never echoes file contents or credentials.
 */
export function inspectInstalledPostgresClient(
  assignment: PostgresClientAssignment,
  options: { homeDir: string; checkoutDir: string },
  deps: PostgresClientFilesDeps = {}
): PostgresClientInspectionResult {
  return inspectForReuse(assignment, options, deps, new Map());
}

// Keep a private snapshot for the launch read. Never include it in a public result.
function inspectForReuse(
  assignment: PostgresClientAssignment,
  options: { homeDir: string; checkoutDir: string },
  deps: PostgresClientFilesDeps,
  material: Map<string, string>,
  recover = false
): PostgresClientInspectionResult {
  const resolved = resolveDeps(deps);
  let paths;
  try {
    paths = verifyDestination(resolved.fs, resolved.uid, options.homeDir, options.checkoutDir);
  } catch (err) {
    const reason = err instanceof InstallFailure ? err.message : "destination path is unsafe";
    return { status: "incompatible", selectionPath: "", reason };
  }

  let release: (() => void) | undefined;
  let existing;
  try {
    if (recover && resolved.fs.lstat(paths.stateDir)) {
      release = resolved.fs.lockDirectory(paths.stateDir);
    }
    existing = readExistingManagedSelection(
      resolved.fs,
      resolved.uid,
      paths.selectionPath,
      paths.clientRoot,
      assignment,
      !!release
    );
  } catch {
    // intentional-swallow: lock errors may contain private paths.
    return {
      status: "incompatible",
      selectionPath: paths.selectionPath,
      reason: "cannot take exclusive ownership of the installation",
    };
  } finally {
    release?.();
  }
  if (existing.state === "absent") {
    return {
      status: "absent",
      selectionPath: paths.selectionPath,
      reason: "no Postgres CLI client installation is present",
    };
  }
  if (existing.state === "incompatible") {
    return { status: "incompatible", selectionPath: paths.selectionPath, reason: existing.reason };
  }

  const { managed } = existing;
  const { metadata, selection } = managed;
  const bindingMatches =
    sameHex(metadata.recipientFingerprint, assignment.recipientFingerprint) &&
    selection.database === assignment.database &&
    selection.port === assignment.port;
  if (!bindingMatches) {
    return {
      status: "needs-fresh-delivery",
      selectionPath: paths.selectionPath,
      reason: "existing installation belongs to a different machine or endpoint",
    };
  }

  try {
    const snapshot = (path: string) => {
      const value = resolved.fs.readFile(path);
      material.set(path, value);
      return value;
    };
    const caCert = snapshot(`${selection.tlsDir}/ca.crt`);
    const clientCert = snapshot(`${selection.tlsDir}/tls.crt`);
    const clientKey = snapshot(`${selection.tlsDir}/tls.key`);
    const rawPassword = snapshot(selection.passwordFile);
    const password = rawPassword.endsWith("\n") ? rawPassword.slice(0, -1) : rawPassword;
    const payload = validatePostgresClientPayload(
      {
        role: LOCAL_CLI_ROLE,
        port: selection.port,
        database: selection.database,
        files: { caCert, clientCert, clientKey, password },
      },
      resolved.nowMs
    );
    if (!sameHex(materialDigest(payload), metadata.materialSha256)) {
      return {
        status: "needs-fresh-delivery",
        selectionPath: paths.selectionPath,
        reason: "existing installed files no longer match their recorded digest",
      };
    }
    selectAssignedLogin(
      resolved.fs,
      resolved.uid,
      { HOME: paths.cleanHome },
      paths.selectionPath,
      paths.selectionPath,
      selection,
      material,
      false
    );
  } catch {
    // intentional-swallow: invalid/expired/corrupted files require fresh delivery without echoing content.
    return {
      status: "needs-fresh-delivery",
      selectionPath: paths.selectionPath,
      reason: "existing installed client files failed validation",
    };
  }

  return {
    status: "reusable",
    selectionPath: paths.selectionPath,
    tlsDir: selection.tlsDir,
    passwordFile: selection.passwordFile,
    database: selection.database,
    port: selection.port,
    role: LOCAL_CLI_ROLE,
    binding: {
      provider: metadata.provider,
      workspaceId: metadata.workspaceId,
      conversationId: metadata.conversationId,
      exchangeId: metadata.exchangeId,
      recipientFingerprint: metadata.recipientFingerprint,
    },
  };
}

/**
 * Open, validate, stage and atomically install a sealed Postgres CLI client package.
 *
 * Refuses unsafe destinations, checkout overlaps, symlinks, and unmanaged existing selections
 * (such as an operator's Mac config, maintenance hold or migration login). On any interruption
 * before publication of `local-cli.json`, cleans up only the new staging files and leaves any
 * prior valid installation untouched.
 */
export async function installPostgresClientFiles(
  request: PostgresClientInstallRequest,
  deps: PostgresClientFilesDeps = {}
): Promise<PostgresClientInstallResult> {
  return installAndSelect(request, deps, { ...deps.launchEnv, HOME: request.homeDir });
}

async function installAndSelect(
  request: PostgresClientInstallRequest,
  deps: PostgresClientFilesDeps,
  env: Record<string, string | undefined>
): Promise<PostgresClientInstallResult> {
  const resolved = resolveDeps(deps);
  let preservedPrevious = false;
  let step: PostgresClientInstallStep = "destination";
  let stagingDir: string | null = null;
  let finalInstallDir: string | null = null;
  let tempSelectionPath: string | null = null;
  let published = false;
  let release: (() => void) | undefined;

  try {
    const paths = verifyDestination(
      resolved.fs,
      resolved.uid,
      request.homeDir,
      request.checkoutDir
    );

    step = "existing-selection";
    // Keep the directory open through the final comparison, publication and cleanup.
    ensureDirectoryChain(resolved.fs, [
      paths.localDir,
      paths.localStateDir,
      paths.stateDir,
      paths.clientRoot,
    ]);
    try {
      release = resolved.fs.lockDirectory(paths.stateDir);
    } catch {
      // intentional-swallow: filesystem errors can contain private paths.
      throw new InstallFailure(
        "existing-selection",
        "cannot take exclusive ownership of the installation"
      );
    }
    const existing = readExistingManagedSelection(
      resolved.fs,
      resolved.uid,
      paths.selectionPath,
      paths.clientRoot,
      request.expectedBinding,
      true
    );
    if (existing.state === "incompatible") {
      preservedPrevious = true;
      throw new InstallFailure("existing-selection", existing.reason);
    }
    const replacedPrevious = existing.state === "managed";
    preservedPrevious = replacedPrevious;

    step = "open";
    let opened;
    try {
      opened = await openPostgresClientPackage(
        request.sealedPackage,
        request.expectedBinding,
        request.privateKey,
        { webCrypto: resolved.webCrypto, nowMs: resolved.nowMs }
      );
    } catch (err) {
      const msg =
        err instanceof PostgresHandoverRefusedError
          ? err.message
          : "sealed Postgres client package could not be opened";
      throw new InstallFailure("open", msg);
    }

    requireEndpoint(opened.payload, request.expectedEndpoint);
    step = "stage";
    const nonce = resolved.randomHex(8);
    const { binding, payload } = opened;
    const targetDirName = `${INSTALL_DIR_PREFIX}${binding.exchangeId}`;
    const targetInstallDir = `${paths.clientRoot}/${targetDirName}`;
    if (resolved.fs.lstat(targetInstallDir) !== null) {
      throw new InstallFailure(
        "stage",
        "an installation directory for this exchange already exists"
      );
    }

    const staging = `${paths.clientRoot}/${STAGING_DIR_PREFIX}${binding.exchangeId}-${nonce}`;
    resolved.fs.mkdirPrivate(staging);
    stagingDir = staging;
    resolved.fs.mkdirPrivate(`${stagingDir}/tls`);

    const metadata: ManagedMetadata = {
      version: METADATA_VERSION,
      provider: binding.provider,
      workspaceId: binding.workspaceId,
      conversationId: binding.conversationId,
      exchangeId: binding.exchangeId,
      recipientFingerprint: binding.recipientFingerprint,
      role: payload.role,
      port: payload.port,
      database: payload.database,
      installedAt: new Date(resolved.nowMs).toISOString(),
      materialSha256: materialDigest(payload),
    };
    const files = new Map([
      ["tls/ca.crt", payload.files.caCert],
      ["tls/tls.crt", payload.files.clientCert],
      ["tls/tls.key", payload.files.clientKey],
      ["password", `${payload.files.password}\n`],
      [POSTGRES_CLIENT_METADATA_FILE, `${JSON.stringify(metadata, null, 2)}\n`],
    ]);
    for (const [name, contents] of files) {
      resolved.fs.writePrivate(`${stagingDir}/${name}`, contents);
    }

    resolved.fs.rename(stagingDir, targetInstallDir);
    stagingDir = null;
    finalInstallDir = targetInstallDir;

    step = "validate";
    const finalTlsDir = `${targetInstallDir}/tls`;
    const finalPasswordFile = `${targetInstallDir}/password`;
    const staged = {
      version: 1,
      mode: "cli",
      port: payload.port,
      database: payload.database,
      tlsDir: finalTlsDir,
      passwordFile: finalPasswordFile,
    };
    const selectionContent = `${JSON.stringify(staged, null, 2)}\n`;
    const selectionTemp = `${paths.stateDir}/${SELECTION_TMP_PREFIX}${binding.exchangeId}-${nonce}`;
    resolved.fs.writePrivate(selectionTemp, selectionContent);
    tempSelectionPath = selectionTemp;

    const material = new Map<string, string>();
    for (const [name, contents] of files) {
      if (name !== POSTGRES_CLIENT_METADATA_FILE) {
        material.set(`${targetInstallDir}/${name}`, contents);
      }
    }
    const verifyFiles = () => {
      const { fs, uid } = resolved;
      verifyOwnerDirIfExists(fs, uid, targetInstallDir, true, "client directory");
      verifyOwnerDirIfExists(fs, uid, finalTlsDir, true, "client TLS directory");
      for (const [name, contents] of files) {
        const path = `${targetInstallDir}/${name}`;
        verifyPrivateFileStat(fs, uid, path, "validate", "client file");
        if (!fs.matchingFile(path, contents)) {
          throw new InstallFailure("validate", "installed file differs from the delivery");
        }
      }
    };
    // The CLI reader checks shape and routing. Check the bytes before it registers a password.
    verifyFiles();
    verifyPrivateFileStat(resolved.fs, resolved.uid, selectionTemp, step, "staged selection");
    const selectionId = resolved.fs.matchingFile(selectionTemp, selectionContent);
    if (!selectionId) throw new InstallFailure("validate", "staged selection changed");
    selectAssignedLogin(
      resolved.fs,
      resolved.uid,
      { ...env, HOME: paths.cleanHome },
      paths.selectionPath,
      tempSelectionPath,
      staged,
      material,
      false
    );

    step = "publish";
    verifyDestination(resolved.fs, resolved.uid, request.homeDir, request.checkoutDir);
    const current = readExistingManagedSelection(
      resolved.fs,
      resolved.uid,
      paths.selectionPath,
      paths.clientRoot,
      request.expectedBinding
    );
    if (!isDeepStrictEqual(current, existing)) {
      preservedPrevious = current.state !== "absent";
      throw new InstallFailure("publish", "selection changed during installation");
    }
    const backup = pendingSelection(targetInstallDir);
    if (existing.state === "absent") {
      // Publish the complete file only if this name is still free at the instant of the link.
      if (!resolved.fs.linkNew(tempSelectionPath, paths.selectionPath)) {
        preservedPrevious = true;
        throw new InstallFailure("publish", "selection appeared during installation");
      }
      published = true;
      try {
        resolved.fs.rm(tempSelectionPath);
      } catch {
        // intentional-swallow: the published selection owns the generation even if cleanup fails.
      }
    } else {
      // Keep the original file available for an atomic rollback until the final reader accepts it.
      if (!resolved.fs.linkNew(paths.selectionPath, backup)) {
        throw new InstallFailure("publish", "cannot preserve the previous selection");
      }
      resolved.fs.rename(tempSelectionPath, paths.selectionPath);
      published = true;
    }
    tempSelectionPath = null;

    step = "validate";
    const ownsSelection = () => {
      verifyPrivateFileStat(resolved.fs, resolved.uid, paths.selectionPath, step, "selection");
      return resolved.fs.matchingFile(paths.selectionPath, selectionContent) === selectionId;
    };
    try {
      selectAssignedLogin(
        resolved.fs,
        resolved.uid,
        env,
        paths.selectionPath,
        paths.selectionPath,
        staged,
        material,
        false
      );
      verifyFiles();
      if (!ownsSelection()) throw new InstallFailure("validate", "published selection changed");
      // Unlink is the commit point. Until it succeeds the old generation is still needed.
      if (existing.state === "managed") resolved.fs.unlink(backup);
      selectAssignedLogin(
        resolved.fs,
        resolved.uid,
        env,
        paths.selectionPath,
        paths.selectionPath,
        staged,
        material,
        true
      );
    } catch {
      // All normal publishers use the same directory lock. If a different file appeared,
      // preserve it and the generations it may reference. Never quote a reader error.
      if (ownsSelection()) {
        if (existing.state === "managed") resolved.fs.rename(backup, paths.selectionPath);
        else resolved.fs.rm(paths.selectionPath);
        published = false;
      }
      throw new InstallFailure(
        "validate",
        "the worker environment does not select the assigned login"
      );
    }

    // The child environment now selects the published files under the same lock.
    if (existing.state === "managed") {
      try {
        resolved.fs.rm(existing.managed.installDir);
      } catch {
        // intentional-swallow: the new selection is valid even if the old directory remains.
      }
    }

    return {
      status: "installed",
      selectionPath: paths.selectionPath,
      tlsDir: finalTlsDir,
      passwordFile: finalPasswordFile,
      database: payload.database,
      port: payload.port,
      role: payload.role,
      binding,
      replacedPrevious,
    };
  } catch (err) {
    if (!published) {
      for (const cleanupPath of [tempSelectionPath, stagingDir, finalInstallDir]) {
        if (!cleanupPath) continue;
        try {
          resolved.fs.rm(cleanupPath);
        } catch {
          // intentional-swallow: best-effort cleanup of newly staged files only.
        }
      }
    }
    const known = err instanceof InstallFailure;
    return {
      status: "failed",
      failedStep: known ? err.step : step,
      message: known ? err.message : `installation interrupted during ${step}`,
      preservedPrevious,
    };
  } finally {
    release?.();
  }
}

/**
 * Reuse a valid existing installation when possible, or request fresh delivery from the caller's
 * provider adapter (Codex or Claude) and install it atomically.
 *
 * Never calls `requestFreshDelivery` when a valid installation for the same machine and assignment
 * already exists, and never overwrites an incompatible operator selection.
 */
export async function ensurePostgresClientFiles(
  options: EnsurePostgresClientFilesOptions,
  deps: PostgresClientFilesDeps = {}
): Promise<PostgresClientEnsureResult> {
  return ensureAndSelect(options, deps, { ...deps.launchEnv, HOME: options.homeDir });
}

async function ensureAndSelect(
  options: EnsurePostgresClientFilesOptions,
  deps: PostgresClientFilesDeps,
  env: Record<string, string | undefined>
): Promise<PostgresClientEnsureResult> {
  const material = new Map<string, string>();
  const inspected = inspectForReuse(
    options.assignment,
    { homeDir: options.homeDir, checkoutDir: options.checkoutDir },
    deps,
    material,
    true
  );
  if (inspected.status === "reusable") {
    const resolved = resolveDeps(deps);
    try {
      selectAssignedLogin(
        resolved.fs,
        resolved.uid,
        env,
        inspected.selectionPath,
        inspected.selectionPath,
        inspected,
        material
      );
    } catch {
      // intentional-swallow: reader errors may identify an inherited controller address.
      return {
        status: "failed",
        failedStep: "validate",
        message: "the worker environment does not select the assigned login",
        preservedPrevious: true,
      };
    }
    return {
      status: "reused",
      selectionPath: inspected.selectionPath,
      tlsDir: inspected.tlsDir,
      passwordFile: inspected.passwordFile,
      database: inspected.database,
      port: inspected.port,
      role: inspected.role,
      binding: inspected.binding,
    };
  }
  if (inspected.status === "incompatible") {
    return {
      status: "failed",
      failedStep: "existing-selection",
      message: inspected.reason,
      preservedPrevious: true,
    };
  }

  let delivery;
  try {
    delivery = await options.requestFreshDelivery();
  } catch {
    // intentional-swallow: transport errors must not quote sealed payloads or credentials.
    return {
      status: "failed",
      failedStep: "open",
      message: "fresh Postgres client delivery could not be obtained from provider transport",
      preservedPrevious: inspected.status === "needs-fresh-delivery",
    };
  }
  if (
    delivery.expectedBinding.provider !== options.assignment.provider ||
    delivery.expectedBinding.workspaceId !== options.assignment.workspaceId ||
    delivery.expectedBinding.conversationId !== options.assignment.conversationId ||
    !sameHex(delivery.expectedBinding.recipientFingerprint, options.assignment.recipientFingerprint)
  ) {
    return {
      status: "failed",
      failedStep: "open",
      message: "fresh delivery binding did not match the requested worker assignment",
      preservedPrevious: inspected.status === "needs-fresh-delivery",
    };
  }
  return installAndSelect(
    {
      ...delivery,
      expectedEndpoint: options.assignment,
      homeDir: options.homeDir,
      checkoutDir: options.checkoutDir,
    },
    deps,
    env
  );
}

/**
 * The worker launcher must use only the validated child environment. A refused handoff
 * never calls start, even when the inherited environment happens to contain a usable login.
 * The local selection reader retains its usual precedence outside this boundary.
 */
export async function withPostgresClientFiles(
  options: EnsurePostgresClientFilesOptions,
  inherited: Readonly<Record<string, string | undefined>>,
  start: (env: Record<string, string | undefined>) => Promise<void>,
  deps: PostgresClientFilesDeps = {}
): Promise<PostgresClientEnsureResult> {
  const env: Record<string, string | undefined> = { ...inherited, HOME: options.homeDir };
  const ready = await ensureAndSelect(options, deps, env);
  if (ready.status === "failed") return ready;
  await start(env);
  return ready;
}

/**
 * Command-line entry point for inspecting or installing Postgres client files.
 *
 * `install` defaults to a non-writing dry-run preview; pass `--execute` to publish files.
 * Unknown arguments are rejected without echoing them. Returns the process exit code.
 */
export async function runPostgresClientFilesCli(
  args: readonly string[],
  deps: PostgresClientCliDeps
): Promise<number> {
  const [command, ...rest] = args;
  if (command !== "inspect" && command !== "install") {
    deps.printError(USAGE);
    return 1;
  }
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: false,
      options: {
        provider: { type: "string" },
        database: { type: "string" },
        port: { type: "string" },
        workspace: { type: "string" },
        conversation: { type: "string" },
        exchange: { type: "string" },
        "recipient-fingerprint": { type: "string" },
        "private-key-file": { type: "string" },
        home: { type: "string" },
        checkout: { type: "string" },
        execute: { type: "boolean" },
      },
    }));
  } catch {
    // intentional-swallow: parseArgs errors quote unrecognized flags that could hold a secret.
    deps.printError(USAGE);
    return 1;
  }
  if (positionals.length > 0) {
    deps.printError(USAGE);
    return 1;
  }

  const provider = values["provider"];
  const database = values["database"];
  const port = Number(values["port"]);
  const workspaceId = values["workspace"];
  const conversationId = values["conversation"];
  const recipientFingerprint = values["recipient-fingerprint"];
  const homeDir =
    typeof values["home"] === "string" ? values["home"] : (deps.defaultHomeDir ?? homedir());
  const checkoutDir = typeof values["checkout"] === "string" ? values["checkout"] : undefined;

  if (
    (provider !== "codex-cloud" && provider !== "claude-cloud") ||
    typeof checkoutDir !== "string" ||
    typeof database !== "string" ||
    !database ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    String(port) !== values["port"] ||
    typeof workspaceId !== "string" ||
    typeof conversationId !== "string" ||
    typeof recipientFingerprint !== "string"
  ) {
    deps.printError(USAGE);
    return 1;
  }

  if (command === "inspect") {
    const inspected = inspectInstalledPostgresClient(
      { provider, workspaceId, conversationId, recipientFingerprint, database, port },
      { homeDir, checkoutDir },
      deps
    );
    deps.print(JSON.stringify(inspected));
    return inspected.status === "incompatible" ? 1 : 0;
  }

  const exchangeId = values["exchange"];
  const privateKeyFile = values["private-key-file"];
  const execute = values["execute"] === true;
  if (typeof exchangeId !== "string" || typeof privateKeyFile !== "string") {
    deps.printError(USAGE);
    return 1;
  }

  const resolved = resolveDeps(deps);
  let privateKey: string;
  try {
    if (!isCleanAbsolutePosix(privateKeyFile)) {
      throw new InstallFailure("open", "private key file must be a normalized absolute path");
    }
    verifySafeAncestors(resolved.fs, resolved.uid, privateKeyFile, "private key file");
    verifyPrivateFileStat(resolved.fs, resolved.uid, privateKeyFile, "open", "private key file");
    privateKey = resolved.fs.readFile(privateKeyFile);
  } catch (err) {
    const message =
      err instanceof InstallFailure ? err.message : "private key file could not be read safely";
    deps.printError(JSON.stringify({ status: "failed", failedStep: "open", message }));
    return 1;
  }

  const sealedPackage = (await deps.readStdin()).trim();
  const expectedBinding: PostgresClientBinding = {
    provider,
    workspaceId,
    conversationId,
    exchangeId,
    recipientFingerprint,
  };

  if (!execute) {
    try {
      const paths = verifyDestination(resolved.fs, resolved.uid, homeDir, checkoutDir);
      const existing = readExistingManagedSelection(
        resolved.fs,
        resolved.uid,
        paths.selectionPath,
        paths.clientRoot,
        expectedBinding
      );
      if (existing.state === "incompatible") {
        throw new InstallFailure("existing-selection", existing.reason);
      }
      const opened = await openPostgresClientPackage(sealedPackage, expectedBinding, privateKey, {
        webCrypto: resolved.webCrypto,
        nowMs: resolved.nowMs,
      });
      requireEndpoint(opened.payload, { database, port });
      deps.print(
        JSON.stringify({
          status: "dry-run",
          selectionPath: paths.selectionPath,
          database: opened.payload.database,
          port: opened.payload.port,
          role: opened.payload.role,
          provider: opened.binding.provider,
          replacesPrevious: existing.state === "managed",
          nextCommand:
            "Re-run the same install command with --execute to write owner-only files and publish local-cli.json.",
        })
      );
      return 0;
    } catch (err) {
      const message =
        err instanceof InstallFailure || err instanceof PostgresHandoverRefusedError
          ? err.message
          : "dry-run validation failed";
      deps.printError(JSON.stringify({ status: "failed", message }));
      return 1;
    }
  }

  const installed = await installPostgresClientFiles(
    {
      expectedEndpoint: { database, port },
      expectedBinding,
      sealedPackage,
      privateKey,
      homeDir,
      checkoutDir,
    },
    deps
  );
  if (installed.status === "installed") {
    deps.print(JSON.stringify(installed));
    return 0;
  }
  deps.printError(JSON.stringify(installed));
  return 1;
}

if (import.meta.main) {
  process.exitCode = await runPostgresClientFilesCli(process.argv.slice(2), {
    readStdin: () => Bun.stdin.text(),
    print: (line) => {
      process.stdout.write(`${line}\n`);
    },
    printError: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}
