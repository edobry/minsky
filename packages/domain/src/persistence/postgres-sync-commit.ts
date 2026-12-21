/**
 * Client-side half of the managed local PostgreSQL commit-durability profile.
 *
 * The server owns enforcement: an ENABLE ALWAYS login event trigger
 * (minsky_login_guard calling minsky_guard.login_guard()) rejects any physical
 * connection whose effective synchronous_commit is unsafe, replacements
 * included. This module only keeps the client from defeating or bypassing that
 * check. It never sends SET or a startup override, because an override would
 * hide role-default drift from the trigger.
 *
 * Bounds, by design:
 * - Opt-in only (MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT=true). Every
 *   other installation behaves exactly as before.
 * - This does not verify the trigger is installed. The deployment controller verifies it before admission.
 * - A client that runs SQL after login can still change the parameter; the
 *   trigger runs at login only.
 * - Nothing here speaks for a standby or other receiver.
 */

export const POSTGRES_REQUIRE_SYNC_COMMIT_ENV = "MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT";

const TLS_DIR_ENV_NAME = "MINSKY_PERSISTENCE_POSTGRES_TLS_DIR";
const ALLOWED_STARTUP_KEYS = new Set([
  "application_name",
  "default_transaction_read_only",
  "statement_timeout",
]);
// Only match a setting assignment, never an application name or another value.
const SYNC_COMMIT_PATTERN = /(?:^|\s)(?:-c\s*|--)synchronous[_-]commit\s*=/i;

/** Thrown for every profile problem. The message never carries a DSN, path or secret. */
export class PostgresSyncCommitConfigError extends Error {
  constructor(reason: string) {
    super(`Postgres synchronous_commit profile is invalid: ${reason}`);
    this.name = "PostgresSyncCommitConfigError";
  }
}

/** Unset or "false" means not participating; "true" participates; anything else is an error. */
export function isSyncCommitRequired(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env[POSTGRES_REQUIRE_SYNC_COMMIT_ENV];
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  throw new PostgresSyncCommitConfigError(
    `${POSTGRES_REQUIRE_SYNC_COMMIT_ENV} must be exactly "true" or "false"`
  );
}

interface SyncCommitProfileInput {
  env?: Record<string, string | undefined>;
  /** Driver options about to be handed to postgres-js, when known. */
  options?: Record<string, unknown>;
}

/**
 * Reject any configuration that contradicts the managed profile. A no-op unless
 * the flag is "true". Verified TLS is derived from the same env, so the check
 * cannot be satisfied by one pool and missed by another.
 */
export function assertSyncCommitProfile(input: SyncCommitProfileInput = {}): void {
  const env = input.env ?? process.env;
  if (!isSyncCommitRequired(env)) return;

  if (env[TLS_DIR_ENV_NAME] === undefined) {
    throw new PostgresSyncCommitConfigError(
      `${POSTGRES_REQUIRE_SYNC_COMMIT_ENV} requires the verified-TLS opt-in (${TLS_DIR_ENV_NAME})`
    );
  }

  const pgOptions = env.PGOPTIONS;
  if (pgOptions !== undefined && SYNC_COMMIT_PATTERN.test(pgOptions)) {
    throw new PostgresSyncCommitConfigError(
      "PGOPTIONS must not set synchronous_commit; a startup override hides role-default drift"
    );
  }

  const connection = input.options?.connection;
  if (connection && typeof connection === "object") {
    for (const key of Object.keys(connection)) {
      if (!ALLOWED_STARTUP_KEYS.has(key)) {
        throw new PostgresSyncCommitConfigError(
          "unsupported startup option for managed synchronous_commit connections"
        );
      }
    }
  }
}
