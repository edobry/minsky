import type postgres from "postgres";

/**
 * postgres-js can reconnect after a TLS peer closes during authentication.
 * Its connect_timeout resets on each attempt. Limit the whole initial probe
 * and retire the client on expiry so a pending operation cannot retry later.
 * Only use this with a fresh client, before it is handed to another caller.
 */
export async function withPostgresStartupDeadline<T>(
  client: ReturnType<typeof postgres>,
  probe: () => PromiseLike<T>,
  seconds = 10
): Promise<T> {
  if (!client.options?.ssl) return probe();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("PostgreSQL TLS startup deadline exceeded"));
      // The owner also closes the client on failure. End is idempotent and
      // cannot delay delivery of the timeout to the caller.
      void client.end({ timeout: 0 }).catch(() => {
        // intentional-swallow: preserve the startup error over cleanup.
      });
    }, seconds * 1000);
  });
  try {
    return await Promise.race([probe(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
