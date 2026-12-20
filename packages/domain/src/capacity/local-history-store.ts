import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { CapacityHistoryStore } from "./history-store";
import { createPostgresHistoryStore } from "./postgres-history-store";

// Supply a numeric host and explicit port to postgres.js. Never let a second
// URL parser, multi-host syntax or PGHOST change the validated destination.
export function localHistoryOptions(connectionString: string) {
  try {
    const url = new URL(connectionString);
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      (host === "127.0.0.1" || host === "[::1]") &&
      !url.search &&
      !url.hash &&
      url.pathname.length > 1 &&
      url.port !== "0"
    ) {
      return {
        host: host === "[::1]" ? "::1" : host,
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

async function configuredUrl() {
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
  // postgres.js splits scalar hosts on colons. Preserve IPv6 literally.
  const client = postgres({
    ...options,
    host: [options.host],
    port: [options.port],
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
  try {
    return await run(createPostgresHistoryStore(drizzle(client)));
  } finally {
    await client.end({ timeout: 5 });
  }
}
