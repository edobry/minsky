/**
 * Is a database live, or a throwaway one that a test may change freely?
 *
 * The rule, stated here only: **a database is live unless its own server says it
 * is a throwaway.** The server says so through Postgres's `cluster_name`, which is
 * read once, from the server's start-up configuration. A connection string, a
 * client, a role and a restored dump cannot set it.
 *
 * The address takes no part in it. The live Minsky database answers on 127.0.0.1,
 * as every test container does, and a port-forward can put any database there.
 * That is also why the mark goes on the throwaway servers: a live database that
 * nobody marked, or whose answer cannot be read, is still treated as live.
 */
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

/** The `cluster_name` of a server whose databases may be thrown away. */
export const THROWAWAY_CLUSTER_NAME = "minsky-throwaway";

/** Start-up arguments that mark a server, for the end of a `docker run <image>` command. */
export const THROWAWAY_SERVER_ARGS = ["-c", `cluster_name=${THROWAWAY_CLUSTER_NAME}`];

/** The part of a postgres.js client this needs. */
export interface ServerSettingsClient {
  unsafe(query: string): PromiseLike<unknown>;
}

/** Why the database counts as live, completing "because ...", or null for a throwaway. */
export async function whyDatabaseIsLive(sql: ServerSettingsClient): Promise<string | null> {
  try {
    const rows = await sql.unsafe("SELECT current_setting('cluster_name') AS name");
    const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
    const name = (first as { name?: unknown } | undefined)?.name;
    return name === THROWAWAY_CLUSTER_NAME ? null : "its server is not marked as a throwaway";
  } catch (error) {
    log.warn("Could not read cluster_name; treating the database as live", {
      error: getLoggableErrorSummary(error),
    });
    return "its server did not say whether it is a throwaway";
  }
}
