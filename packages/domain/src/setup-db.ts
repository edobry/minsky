/**
 * `minsky setup db` — onboarding orchestration (mt#2429).
 *
 * Now that Postgres is required (mt#2349), a brand-new user boots into
 * "DB-unavailable mode" with only a "configure Postgres" error and no guided
 * path. This module owns the REAL onboarding friction — validating a Postgres
 * connection string, writing it to config, running migrations, and verifying
 * connectivity — independent of any interactive prompting (which lives in the
 * adapter: `src/adapters/shared/commands/setup-db.ts`).
 *
 * Per the mt#2395 design (§Decision), the wizard does NOT supervise a Docker
 * container; it owns config-write + migrate + verify and defers *running* the
 * DB to the user's existing tools.
 *
 * The functions here are pure / dependency-injected so they unit-test without a
 * live database and the smoke script (`scripts/smoke-setup-db.ts`) can drive the
 * full config-write → migrate → verify chain against a throwaway DB + temp
 * config dir.
 */

import { getErrorMessage, getLoggableErrorSummary } from "./errors/index";
import { createConfigWriter, type ConfigWriter } from "./configuration/config-writer";
import { verifyPostgresConnectivity } from "./persistence/validation-operations";
import { maskConnectionString } from "./persistence/connection-string";
// Single definition of the image, shared with the migration preflight's remedy
// message (mt#5016) — the wizard telling you to run one image while the failure
// tells you to run another is the drift this import exists to prevent.
import { PGVECTOR_DOCKER_IMAGE } from "./persistence/pgvector-preflight";
import {
  runPostgresSchemaMigrations,
  getPostgresMigrationsStatus,
} from "./persistence/postgres-migration-operations";
import { loadConfiguration } from "./configuration/loader";
import { getUserConfigDir } from "./configuration/sources/user";
import { join } from "path";
import { provisionProjectRow } from "./project/provision";
import { safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";

/** Re-exported so callers (adapter, tests) keep importing it from `@minsky/domain/setup-db`. */
export { maskConnectionString };

/** The config key paths the wizard writes (backend FIRST — the schema requires it). */
export const PERSISTENCE_BACKEND_KEY = "persistence.backend";
export const PERSISTENCE_CONNECTION_STRING_KEY = "persistence.postgres.connectionString";

const POSTGRES_PORT = 5432;
const DOCKER_POSTGRES_ENDPOINT = `127.0.0.1:${POSTGRES_PORT}`;

/**
 * Validate that a string is a usable Postgres connection URL.
 * Accepts the `postgres://` and `postgresql://` schemes and requires a host.
 */
export function validatePostgresConnectionString(
  connectionString: string
): { ok: true } | { ok: false; error: string } {
  const trimmed = connectionString.trim();
  if (!trimmed) {
    return { ok: false, error: "Connection string is empty." };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: `Not a valid URL. Expected e.g. postgresql://user:password@host:5432/dbname`, // gitleaks:allow — placeholder, not a real credential
    };
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return {
      ok: false,
      error: `Unsupported scheme "${url.protocol.replace(/:$/, "")}". Use postgres:// or postgresql://`,
    };
  }

  if (!url.hostname) {
    return { ok: false, error: "Connection string has no host." };
  }

  return { ok: true };
}

/**
 * Build the copy-paste Docker one-liner the wizard prints for the
 * Docker-present branch. Minsky does NOT run or supervise this container
 * (mt#2395 §Decision) — it only captures the resulting connection string.
 *
 * **The image is `pgvector/pgvector:pgNN`, not plain `postgres:NN` (mt#5016).**
 * This one-liner pinned `postgres:17` from mt#2429 until 2026-09-08, and that
 * image cannot run Minsky's migrations: the schema declares `vector` columns, so
 * `persistence migrate` — step 1 of this very wizard's job — dies with
 * `extension "vector" is not available`. A cold-agent onboarding run (mt#5012)
 * hit it and had to `apt-get install postgresql-16-pgvector` inside the
 * container to get past it, because there was no documented path that worked
 * as-is. `pgvector/pgvector:pgNN` is pgvector's own published image and adds the
 * extension to the identical upstream Postgres image, so nothing else about the
 * container changes; it is also what CI has always used.
 */
export function buildDockerPostgresOneLiner(password: string): string {
  return (
    `docker run -d --name minsky-pg ` +
    `-e POSTGRES_PASSWORD=${safeShellQuote(password)} ` +
    `-p ${DOCKER_POSTGRES_ENDPOINT}:${POSTGRES_PORT} ` +
    `-v minsky-pgdata:/var/lib/postgresql/data ${PGVECTOR_DOCKER_IMAGE}`
  );
}

/**
 * The local connection string that results from {@link buildDockerPostgresOneLiner}.
 * Offered as the default prompt value in the Docker branch.
 */
export function dockerLocalConnectionString(password: string): string {
  return `postgresql://postgres:${encodeURIComponent(password)}@${DOCKER_POSTGRES_ENDPOINT}/postgres`; // gitleaks:allow — password is a parameter, not a committed secret
}

/** Injectable dependencies — defaults wire the real persistence/config stack. */
export interface SetupDbDeps {
  /** Override the user config directory (tests / smoke). Ignored if `configWriter` is set. */
  configDir?: string;
  /** Fully-injected config writer (overrides `configDir`). */
  configWriter?: Pick<ConfigWriter, "setConfigValue">;
  /** Connectivity probe (default: real `SELECT 1`). */
  verifyConnectivity?: (connectionString: string) => Promise<{ ok: boolean; error?: string }>;
  /** Schema migration runner (default: real drizzle migrate). */
  runMigrations?: (connectionString: string, options: { dryRun: boolean }) => Promise<unknown>;
  /** Post-migrate status check (default: real ledger query). */
  getStatus?: (connectionString: string) => Promise<{ pendingCount: number; appliedCount: number }>;
  /**
   * Confirmed-connection project-row provisioning (mt#2934, default: real
   * `provisionProjectRow`). Called once on the success path, after the
   * schema is verified up to date. Override with a no-op stub in tests that
   * don't want to exercise the real identity-resolution/git/DB chain.
   */
  provisionProjectRow?: typeof provisionProjectRow;
}

/** Step at which {@link runSetupDbConfigure} failed (when `success` is false). */
export type SetupDbFailedStep = "validate" | "connectivity" | "config-write" | "migrate" | "verify";

export interface SetupDbResult {
  success: boolean;
  message: string;
  configPath?: string;
  appliedCount?: number;
  pendingCount?: number;
  failedStep?: SetupDbFailedStep;
  error?: string;
}

/**
 * Configure Postgres persistence from a connection string: validate → verify
 * connectivity → write config (backend, then connection string) → run pending
 * migrations → verify the schema is up to date.
 *
 * Re-runnable / idempotent: writing the two keys updates them in place without
 * corrupting other config, and re-running against an already-migrated DB is a
 * no-op migrate + a clean verify.
 *
 * Never throws — every failure mode is returned as a `SetupDbResult` with
 * `success: false` and a `failedStep` so the caller can render an actionable
 * message.
 */
export async function runSetupDbConfigure(
  connectionString: string,
  deps: SetupDbDeps = {}
): Promise<SetupDbResult> {
  const verifyConnectivity = deps.verifyConnectivity ?? verifyPostgresConnectivity;
  const runMigrations = deps.runMigrations ?? runPostgresSchemaMigrations;
  const getStatus =
    deps.getStatus ??
    (async (cs: string) => {
      const status = await getPostgresMigrationsStatus(cs);
      return { pendingCount: status.pendingCount, appliedCount: status.appliedCount };
    });
  const configWriter = deps.configWriter ?? createConfigWriter({ configDir: deps.configDir });
  const provisionProjectRowFn = deps.provisionProjectRow ?? provisionProjectRow;

  const masked = maskConnectionString(connectionString);

  // 1. Validate format
  const validation = validatePostgresConnectionString(connectionString);
  if (!validation.ok) {
    return {
      success: false,
      failedStep: "validate",
      error: validation.error,
      message: `Invalid Postgres connection string: ${validation.error}`,
    };
  }

  // 2. Verify connectivity BEFORE mutating config
  const connectivity = await verifyConnectivity(connectionString);
  if (!connectivity.ok) {
    return {
      success: false,
      failedStep: "connectivity",
      error: connectivity.error,
      message:
        `Could not connect to ${masked}: ${connectivity.error ?? "unknown error"}.\n` +
        `Verify the database is running and the connection string is correct, then re-run.`,
    };
  }

  // 3. Write config — backend FIRST (the persistence schema requires `backend`,
  // so writing the connection string alone would fail validation), then the
  // connection string.
  const backendWrite = await configWriter.setConfigValue(PERSISTENCE_BACKEND_KEY, "postgres");
  if (!backendWrite.success) {
    return {
      success: false,
      failedStep: "config-write",
      error: backendWrite.error,
      message: `Failed to write ${PERSISTENCE_BACKEND_KEY}: ${backendWrite.error ?? "unknown error"}`,
    };
  }
  const csWrite = await configWriter.setConfigValue(
    PERSISTENCE_CONNECTION_STRING_KEY,
    connectionString
  );
  if (!csWrite.success) {
    return {
      success: false,
      failedStep: "config-write",
      error: csWrite.error,
      configPath: csWrite.filePath,
      message: `Failed to write ${PERSISTENCE_CONNECTION_STRING_KEY}: ${csWrite.error ?? "unknown error"}`,
    };
  }
  const configPath = csWrite.filePath;

  // 4. Run pending migrations
  try {
    await runMigrations(connectionString, { dryRun: false });
  } catch (error) {
    return {
      success: false,
      failedStep: "migrate",
      error: getErrorMessage(error),
      configPath,
      message:
        `Connection string written to ${configPath}, but migrations failed: ` +
        `${getErrorMessage(error)}`,
    };
  }

  // 5. Verify schema is up to date
  try {
    const status = await getStatus(connectionString);
    if (status.pendingCount > 0) {
      return {
        success: false,
        failedStep: "verify",
        configPath,
        appliedCount: status.appliedCount,
        pendingCount: status.pendingCount,
        message:
          `Migrations ran but ${status.pendingCount} migration(s) are still pending. ` +
          `Re-run \`minsky persistence migrate --execute\`.`,
      };
    }

    // 6. Confirmed-connection provisioning point (mt#2934): the wizard's
    // fresh-connection success path — schema just verified up to date on
    // THIS connectionString. Ensure this project's `projects` row exists.
    // Defense-in-depth: provisionProjectRow already swallows its own
    // failures, but a failed provisioning attempt must not fail an
    // otherwise-successful `setup db` run even if a dep override throws.
    try {
      await provisionProjectRowFn(connectionString);
    } catch (err) {
      log.warn("[setup-db] project-row provisioning failed; setup db still succeeded", {
        error: getLoggableErrorSummary(err),
      });
    }

    return {
      success: true,
      configPath,
      appliedCount: status.appliedCount,
      pendingCount: status.pendingCount,
      message:
        `Postgres configured: wrote connection to ${configPath}, ` +
        `${status.appliedCount} migration(s) applied, schema verified.`,
    };
  } catch (error) {
    return {
      success: false,
      failedStep: "verify",
      error: getErrorMessage(error),
      configPath,
      message:
        `Connection string written and migrations ran, but the post-migrate ` +
        `verification query failed: ${getErrorMessage(error)}`,
    };
  }
}

/**
 * Build human-readable labels for config-loader source names (mt#2502). Used to tell the
 * operator WHERE a reused Postgres connection came from — e.g. "Using existing Postgres
 * connection from user config (/Users/name/.config/minsky/config.yaml)."
 *
 * Built fresh on each call (not a static map) because the "user" label is resolved via
 * {@link getUserConfigDir} — the SAME XDG_CONFIG_HOME-aware function `setup db` already
 * uses to write this file. A hardcoded `~/.config/minsky/config.yaml` literal is wrong
 * whenever `XDG_CONFIG_HOME` is set, and wrong outright on Windows (no `~/.config` at
 * all) — reviewer finding on PR #2084 R2, the exact machine-specific-hardcode class this
 * task's portability discipline exists to catch.
 */
function buildConfigSourceLabels(): Record<string, string> {
  return {
    user: `user config (${join(getUserConfigDir(), "config.yaml")})`,
    project: "repo config (.minsky/config.yaml)",
    environment: "environment variable",
    defaults: "defaults",
  };
}

/** Injectable dependencies for {@link resolveExistingPostgresConnection}. Test seam only. */
export interface ResolveExistingConnectionDeps {
  /** Config loader (default: the real `loadConfiguration`). Only `effectiveValues` is read. */
  loadConfig?: () => Promise<{
    effectiveValues: Record<string, { value: unknown; source: string; path: string }>;
  }>;
  /** Connectivity probe (default: real `verifyPostgresConnectivity`). */
  verifyConnectivity?: (connectionString: string) => Promise<{ ok: boolean; error?: string }>;
}

/** Result of resolving an already-configured Postgres connection via the config loader. */
export interface ResolveExistingConnectionResult {
  /** Whether a connection string resolved from ANY config source (project/user/env). */
  found: boolean;
  /** The resolved connection string. Present iff `found`. */
  connectionString?: string;
  /** Raw source name from the config loader (`"user"` / `"project"` / `"environment"`). Present iff `found`. */
  sourceName?: string;
  /** Human-readable label for `sourceName` (e.g. "user config (/Users/name/.config/minsky/config.yaml)", XDG/Windows-aware). Present iff `found`. */
  source?: string;
  /** Connectivity check against the resolved connection string. Present iff `found`. */
  connectivity?: { ok: boolean; error?: string };
}

/**
 * Resolve a Postgres connection string that is ALREADY configured (project config, user
 * config, or environment) via the standard config loader, and verify connectivity against
 * it. Used by `minsky setup` (mt#2502) to inherit an operator's existing connection —
 * typically left in user config by a prior project on the same machine — instead of
 * re-prompting for one on every new project.
 *
 * Never throws: a connectivity failure is returned as `connectivity.ok === false`, not
 * thrown, so the caller can decide whether to fall back to the interactive `setup db`
 * wizard (a stale/unreachable connection is treated the same as "nothing resolved").
 */
export async function resolveExistingPostgresConnection(
  deps: ResolveExistingConnectionDeps = {}
): Promise<ResolveExistingConnectionResult> {
  const loadConfig = deps.loadConfig ?? (() => loadConfiguration());
  const verifyConnectivity = deps.verifyConnectivity ?? verifyPostgresConnectivity;

  const { effectiveValues } = await loadConfig();
  const entry = effectiveValues[PERSISTENCE_CONNECTION_STRING_KEY];
  if (!entry || typeof entry.value !== "string" || !entry.value.trim()) {
    return { found: false };
  }

  const connectionString = entry.value.trim();
  const sourceName = entry.source;
  const source = buildConfigSourceLabels()[sourceName] ?? sourceName;
  const connectivity = await verifyConnectivity(connectionString);

  return { found: true, connectionString, sourceName, source, connectivity };
}
