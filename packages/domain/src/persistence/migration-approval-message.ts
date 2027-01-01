/**
 * Compact v1 termination-message producer for missing migration approvals (mt#6813).
 *
 * Shared by the Ops and Reviewer migration commands. Must stay lightweight and free of
 * persistence-provider imports so the Reviewer script can import it without loading Minsky
 * providers.
 *
 * Wire contract (matched by `deploy/minikube/migration-alarm.ts`):
 *   {"code":"minsky.migration.approval-required.v1","tags":["0042_add_index"]}
 *   - Compact JSON, exact key order (`code`, then `tags`), <= 4096 UTF-8 bytes
 *   - Non-empty unique journal-ordered tags matching `MIGRATION_TAG_RE`
 *   - Written only inside the actual Kubernetes migration Job container to a pre-existing
 *     regular termination file without creation or symlink/hardlink following
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  openSync,
  writeSync,
} from "fs";

export const APPROVAL_REQUIRED_CODE = "minsky.migration.approval-required.v1" as const;
export const TERMINATION_MESSAGE_MAX_BYTES = 4096;
export const DEFAULT_TERMINATION_MESSAGE_PATH = "/dev/termination-log";
export const MIGRATION_JOB_TLS_DIR = "/run/migrate-tls";
export const MIGRATION_JOB_DATABASE_ENV_VAR = "MINSKY_PERSISTENCE_POSTGRES_URL";
export const MIGRATION_TAG_RE = /^\d{4}_[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

const REVIEWER_MIGRATE_SCRIPT_PATH = "services/reviewer/scripts/migrate.ts";
const OPS_MINSKY_JS = "dist/minsky.js";
const OPS_MIGRATE_ARGS = ["persistence", "migrate", "--execute"] as const;
const REASON_UNSAFE_FILE = "unsafe-file" as const;
const REASON_WRITE_FAILED = "write-failed" as const;

/** Environment markers present on normal Deployment containers (`deploy/minikube/chart.ts`) and absent on migration Jobs. */
const NON_JOB_SERVICE_ENV_VARS = [
  "MINSKY_LOG_MODE",
  "MINSKY_REVIEWER_MIGRATIONS",
  "REVIEWER_DRAIN_TIMEOUT_MS",
  "REVIEWER_STOP_LIMIT_SECONDS",
  "OPS_DRAIN_TIMEOUT_MS",
  "OPS_EXCLUSIVE_STATE",
  "ADOPTION_SWEEPER_ENABLED",
] as const;

/** Thrown before anything was changed. The message says what to do. */
export class MigrationRefusedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MigrationRefusedError";
  }
}

/**
 * Thrown only from the missing-approvals refusal branch when every missing migration tag passes
 * validation. Extends `MigrationRefusedError` so existing catch paths keep base refusal behavior.
 */
export class MigrationApprovalRequiredError extends MigrationRefusedError {
  readonly missingApprovalTags: readonly string[];

  constructor(
    message: string,
    missingApprovalTags: readonly string[],
    options?: { cause?: unknown }
  ) {
    const validated = validateMigrationApprovalTags(missingApprovalTags);
    if (!validated) {
      throw new TypeError(
        "MigrationApprovalRequiredError requires a non-empty list of unique validated migration tags"
      );
    }
    super(message, options);
    this.name = "MigrationApprovalRequiredError";
    this.missingApprovalTags = validated;
  }
}

export function isValidMigrationApprovalTag(tag: unknown): tag is string {
  return typeof tag === "string" && MIGRATION_TAG_RE.test(tag);
}

/**
 * Validate a complete list of migration tags in journal order. Returns a frozen copy when every
 * tag is valid and unique, or `undefined` on any empty, malformed, or duplicate entry.
 */
export function validateMigrationApprovalTags(
  tags: readonly unknown[]
): readonly string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const item of tags) {
    if (!isValidMigrationApprovalTag(item) || seen.has(item)) return undefined;
    seen.add(item);
    validated.push(item);
  }
  return Object.freeze(validated);
}

/**
 * Serialize validated migration tags into the exact compact v1 termination envelope. Returns
 * `undefined` when validation fails or the serialized UTF-8 byte length exceeds 4096 bytes.
 */
export function formatApprovalRequiredMessage(tags: readonly unknown[]): string | undefined {
  const validated = validateMigrationApprovalTags(tags);
  if (!validated) return undefined;
  const payload = JSON.stringify({ code: APPROVAL_REQUIRED_CODE, tags: validated });
  if (Buffer.byteLength(payload, "utf8") > TERMINATION_MESSAGE_MAX_BYTES) return undefined;
  return payload;
}

export interface TerminationFileFs {
  constants: {
    O_WRONLY: number;
    O_NOFOLLOW?: number;
    O_NONBLOCK?: number;
  };
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean; nlink?: number; size?: number };
  ftruncateSync(fd: number, len?: number): void;
  writeSync(fd: number, buffer: Uint8Array, offset?: number, length?: number): number;
  closeSync(fd: number): void;
}

export type TerminationWriteFailureReason =
  | "not-approval-required"
  | "not-migration-job"
  | "invalid-or-oversized"
  | "missing-file"
  | "unsafe-file"
  | "short-write"
  | "non-empty-file"
  | "write-failed"
  | "close-failed";

export type TerminationWriteOutcome =
  | { written: true; bytesWritten: number }
  | { written: false; reason: TerminationWriteFailureReason };

export interface TerminationMessageSink {
  write(payload: string): TerminationWriteOutcome;
}

const defaultTerminationFileFs: TerminationFileFs = {
  constants: {
    O_WRONLY: fsConstants.O_WRONLY,
    O_NOFOLLOW: fsConstants.O_NOFOLLOW,
    O_NONBLOCK: fsConstants.O_NONBLOCK,
  },
  openSync,
  fstatSync,
  ftruncateSync,
  writeSync,
  closeSync,
};

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function truncateQuietly(fsOps: TerminationFileFs, fd: number): void {
  try {
    fsOps.ftruncateSync(fd, 0);
  } catch {
    // intentional-swallow: best-effort cleanup after partial/failed write; delivery already failed
  }
}

/**
 * Create a sink that writes only to a pre-existing regular file without creating files or
 * following symlinks/hardlinks. Refuses to overwrite a non-empty file. Truncates back to zero
 * only after confirming the file is empty and if a write is short or fails.
 */
export function createExistingTerminationFileSink(
  filePath: string = DEFAULT_TERMINATION_MESSAGE_PATH,
  fsOps: TerminationFileFs = defaultTerminationFileFs
): TerminationMessageSink {
  return {
    write(payload: string): TerminationWriteOutcome {
      const encoded = Buffer.from(payload, "utf8");
      if (encoded.byteLength === 0 || encoded.byteLength > TERMINATION_MESSAGE_MAX_BYTES) {
        return { written: false, reason: "invalid-or-oversized" };
      }
      const noFollow = fsOps.constants.O_NOFOLLOW;
      if (typeof noFollow !== "number" || noFollow === 0) {
        return { written: false, reason: REASON_UNSAFE_FILE };
      }

      const openFlags = fsOps.constants.O_WRONLY | noFollow | (fsOps.constants.O_NONBLOCK ?? 0);
      let fd: number;
      try {
        fd = fsOps.openSync(filePath, openFlags);
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === "ENOENT") return { written: false, reason: "missing-file" };
        if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "ENOTDIR") {
          return { written: false, reason: REASON_UNSAFE_FILE };
        }
        // intentional-swallow: termination sink failure must never mask the migration refusal
        return { written: false, reason: REASON_WRITE_FAILED };
      }

      let outcome: TerminationWriteOutcome = { written: false, reason: REASON_WRITE_FAILED };
      try {
        const stat = fsOps.fstatSync(fd);
        if (!stat.isFile() || (stat.nlink !== undefined && stat.nlink !== 1)) {
          outcome = { written: false, reason: REASON_UNSAFE_FILE };
        } else if (stat.size !== undefined && stat.size > 0) {
          outcome = { written: false, reason: "non-empty-file" };
        } else {
          fsOps.ftruncateSync(fd, 0);
          try {
            const bytesWritten = fsOps.writeSync(fd, encoded, 0, encoded.byteLength);
            if (bytesWritten !== encoded.byteLength) {
              truncateQuietly(fsOps, fd);
              outcome = { written: false, reason: "short-write" };
            } else {
              outcome = { written: true, bytesWritten };
            }
          } catch {
            // intentional-swallow: clear partial bytes and report delivery failure without throwing
            truncateQuietly(fsOps, fd);
            outcome = { written: false, reason: REASON_WRITE_FAILED };
          }
        }
      } catch {
        // intentional-swallow: stat/truncate failure must never mask the migration refusal
        outcome = { written: false, reason: REASON_WRITE_FAILED };
      } finally {
        try {
          fsOps.closeSync(fd);
        } catch {
          // intentional-swallow: close error is reported via outcome without throwing
          if (outcome.written) {
            outcome = { written: false, reason: "close-failed" };
          }
        }
      }

      return outcome;
    },
  };
}

/** Validate and emit a compact v1 missing-approval envelope to the given sink. */
export function writeApprovalRequiredTerminationMessage(
  tags: readonly unknown[],
  sink: TerminationMessageSink = createExistingTerminationFileSink()
): TerminationWriteOutcome {
  const payload = formatApprovalRequiredMessage(tags);
  if (!payload) return { written: false, reason: "invalid-or-oversized" };
  try {
    return sink.write(payload);
  } catch {
    // intentional-swallow: injected or filesystem sink failure must never alter migration outcome
    return { written: false, reason: REASON_WRITE_FAILED };
  }
}

function hasNonEmptyEnv(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * True only when the environment matches the Kubernetes migration Job container contract in
 * `deploy/minikube/migration-job.ts` and carries none of the normal Deployment service markers.
 */
export function isMigrationJobEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!hasNonEmptyEnv(env.KUBERNETES_SERVICE_HOST)) return false;
  if (!hasNonEmptyEnv(env.KUBERNETES_SERVICE_PORT)) return false;
  if (env.HOME !== "/tmp") return false;
  if (env.NODE_ENV !== "production") return false;
  if (env.MINSKY_PERSISTENCE_BACKEND !== "postgres") return false;
  if (env.MINSKY_PERSISTENCE_POSTGRES_TLS_DIR !== MIGRATION_JOB_TLS_DIR) return false;
  if (!hasNonEmptyEnv(env[MIGRATION_JOB_DATABASE_ENV_VAR])) return false;

  for (const marker of NON_JOB_SERVICE_ENV_VARS) {
    if (env[marker] !== undefined) return false;
  }
  return true;
}

export interface OpsMigrationJobContext {
  dryRun: boolean;
  tlsDir?: string;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  sink?: TerminationMessageSink;
}

function isOpsMigrationBundleEntrypoint(entrypoint: string): boolean {
  return entrypoint === OPS_MINSKY_JS || entrypoint.endsWith(`/${OPS_MINSKY_JS}`);
}

function matchesOpsMigrationArgv(argv: readonly string[]): boolean {
  if (argv.length < 2 + OPS_MIGRATE_ARGS.length) return false;
  let index = 1;
  if (argv[index] === "run") {
    index++;
    if (index >= argv.length) return false;
  }
  const entrypoint = argv[index];
  if (typeof entrypoint !== "string" || !isOpsMigrationBundleEntrypoint(entrypoint)) {
    return false;
  }
  const argsStart = index + 1;
  if (argv.length !== argsStart + OPS_MIGRATE_ARGS.length) return false;
  for (let i = 0; i < OPS_MIGRATE_ARGS.length; i++) {
    if (argv[argsStart + i] !== OPS_MIGRATE_ARGS[i]) return false;
  }
  return true;
}

export function isOpsMigrationJobContext(context: Omit<OpsMigrationJobContext, "sink">): boolean {
  if (context.dryRun || context.tlsDir !== undefined) return false;
  if (!matchesOpsMigrationArgv(context.argv ?? process.argv)) return false;
  return isMigrationJobEnvironment(context.env ?? process.env);
}

export function reportOpsMigrationApprovalRequired(
  error: unknown,
  context: OpsMigrationJobContext
): TerminationWriteOutcome {
  if (!(error instanceof MigrationApprovalRequiredError)) {
    return { written: false, reason: "not-approval-required" };
  }
  if (!isOpsMigrationJobContext(context)) {
    return { written: false, reason: "not-migration-job" };
  }
  return writeApprovalRequiredTerminationMessage(error.missingApprovalTags, context.sink);
}

export interface ReviewerMigrationJobContext {
  namedVariable?: string;
  hasLocalLogin: boolean;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  sink?: TerminationMessageSink;
}

function isReviewerMigrateScriptPath(value: string | undefined): boolean {
  return (
    value === REVIEWER_MIGRATE_SCRIPT_PATH ||
    (typeof value === "string" && value.endsWith(`/${REVIEWER_MIGRATE_SCRIPT_PATH}`))
  );
}

export function isReviewerMigrationJobContext(
  context: Omit<ReviewerMigrationJobContext, "sink">
): boolean {
  if (context.hasLocalLogin) return false;
  if (context.namedVariable !== MIGRATION_JOB_DATABASE_ENV_VAR) return false;
  const argv = context.argv ?? process.argv;
  if (argv.length !== 2 || !isReviewerMigrateScriptPath(argv[1])) return false;
  return isMigrationJobEnvironment(context.env ?? process.env);
}

export function reportReviewerMigrationApprovalRequired(
  error: unknown,
  context: ReviewerMigrationJobContext
): TerminationWriteOutcome {
  if (!(error instanceof MigrationApprovalRequiredError)) {
    return { written: false, reason: "not-approval-required" };
  }
  if (!isReviewerMigrationJobContext(context)) {
    return { written: false, reason: "not-migration-job" };
  }
  return writeApprovalRequiredTerminationMessage(error.missingApprovalTags, context.sink);
}
