import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { resolvePostgresTlsConnection, type PostgresTlsDeps } from "../persistence/postgres-tls";
import type { CapacityHistoryStore } from "./history-store";
import { createPostgresHistoryStore } from "./postgres-history-store";

// Supply a numeric host and explicit port to postgres.js. Never let a second
// URL parser, multi-host syntax or PGHOST change the validated destination.
export function localHistoryOptions(connectionString: string, deps?: PostgresTlsDeps) {
  const tls = resolvePostgresTlsConnection(connectionString, deps);
  if (tls) {
    if (tls.host !== "localhost" && tls.host !== "127.0.0.1") {
      throw new Error("invalid-local-target");
    }
    return { ...tls, host: "127.0.0.1" };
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

export async function configuredUrl() {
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
