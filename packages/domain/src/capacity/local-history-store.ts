import {
  POSTGRES_REQUIRE_SYNC_COMMIT_ENV,
  isSyncCommitRequired,
} from "../persistence/postgres-sync-commit";
import { directPostgresOptions } from "../persistence/postgres-socket";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  POSTGRES_TLS_DIR_ENV,
  resolvePostgresTlsConnection,
  type PostgresTlsDeps,
} from "../persistence/postgres-tls";
import type { CapacityHistoryStore } from "./history-store";
import { createPostgresHistoryStore } from "./postgres-history-store";

// Supply a numeric host and explicit port to postgres.js. Never let a second
// URL parser, multi-host syntax or PGHOST change the validated destination.
export function localHistoryOptions(
  connectionString: string,
  deps?: PostgresTlsDeps,
  purpose: "runtime" | "migration" = "runtime"
) {
  const options = purpose === "migration" ? {} : directPostgresOptions(5);
  const tls = resolvePostgresTlsConnection(connectionString, deps);
  if (tls) {
    if (tls.host !== "localhost" && tls.host !== "127.0.0.1") {
      throw new Error("invalid-local-target");
    }
    return { ...options, ...tls, host: "127.0.0.1" };
  }
  try {
    const url = new URL(connectionString);
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      host === "127.0.0.1" &&
      !url.search &&
      !url.hash &&
      url.pathname.length > 1 &&
      url.port !== "0"
    ) {
      return {
        ...options,
        host,
        port: Number(url.port || 5432),
        database: decodeURIComponent(url.pathname.slice(1)),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      };
    }
  } catch {
    // intentional-swallow: parser diagnostics can contain credentials.
  }
  throw new Error("invalid-local-target");
}

/** The restricted login the tray selects for the native Ops daemon. */
const NATIVE_OPS_ROLE = "minsky_native_ops";
const OPS_URL_ENV = "MINSKY_PERSISTENCE_POSTGRES_URL";
const MIN_TRAY_PORT = 10_000;

/**
 * The only database variables a scheduled capacity child may carry. Returns `{}`
 * when the explicit TLS opt-in is absent (legacy behavior stays unchanged), the
 * validated pair and optional commit policy when it is present, and `null` for anything incomplete,
 * malformed, non-loopback or naming another role. Nothing is read from user
 * configuration, so a legacy file cannot redirect the destination. The reason is
 * deliberately not returned: it could quote a credential.
 */
export function opsDatabaseEnvironment(
  source: Record<string, string | undefined> = process.env,
  deps: Omit<PostgresTlsDeps, "env"> = {}
): Record<string, string> | null {
  const url = source[OPS_URL_ENV];
  const dir = source[POSTGRES_TLS_DIR_ENV];
  let managed: boolean;
  try {
    managed = isSyncCommitRequired(source);
  } catch {
    // intentional-swallow: null is the refusal signal for an invalid child environment.
    return null;
  }
  if (managed && dir === undefined) return null;
  if (dir === undefined) {
    // Only the tray login signals a missing directory. Unrelated legacy
    // overrides were never inherited, even if they cannot be parsed.
    try {
      return url && decodeURIComponent(new URL(url).username) === NATIVE_OPS_ROLE ? null : {};
    } catch {
      // intentional-swallow: ignore the unused override without logging it.
      return {};
    }
  }
  try {
    if (!url) return null;
    const options = resolvePostgresTlsConnection(url, { ...deps, env: source });
    // Match the tray's service_db.rs contract, including its direct high port.
    if (
      !options ||
      options.username !== NATIVE_OPS_ROLE ||
      options.host !== "127.0.0.1" ||
      options.port < MIN_TRAY_PORT ||
      options.database !== "minsky"
    )
      return null;
    return {
      [OPS_URL_ENV]: url,
      [POSTGRES_TLS_DIR_ENV]: dir,
      ...(managed ? { [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true" } : {}),
    };
  } catch {
    // intentional-swallow: validation diagnostics can quote the credential.
    return null;
  }
}

export async function configuredUrl() {
  // The parent supplies the validated pair only to the scheduled writers.
  // Keep user configuration out of the decision for an explicitly selected role.
  if (process.env.CAPACITY_OPS === "1") {
    const env = opsDatabaseEnvironment();
    if (!env) throw new Error("unconfigured-postgres");
    if (env[OPS_URL_ENV]) return env[OPS_URL_ENV];
  }
  await import("reflect-metadata");
  const { loadConfiguration } = await import("../configuration/loader");
  const { config, effectiveValues } = await loadConfiguration();
  const source = effectiveValues["persistence.postgres.connectionString"]?.source;
  if (!source || source === "defaults" || config.persistence?.backend !== "postgres")
    throw new Error("unconfigured-postgres");
  return config.persistence?.postgres?.connectionString ?? "";
}

export async function withLocalHistoryStore<T>(
  run: (store: CapacityHistoryStore) => Promise<T>,
  connectionString?: string
): Promise<T> {
  const options = localHistoryOptions(connectionString ?? (await configuredUrl()));
  // postgres.js splits scalar hosts on colons. Accept IPv4 loopback only.
  const client = postgres({
    ...options,
    // The sampler appends one transaction per provider concurrently. A lock
    // on one provider's rows must leave a connection for the other.
    max: 2,
    connect_timeout: 5,
    onnotice: () => {},
  });
  try {
    return await run(createPostgresHistoryStore(drizzle(client)));
  } finally {
    await client.end({ timeout: 5 });
  }
}
