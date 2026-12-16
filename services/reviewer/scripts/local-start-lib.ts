/**
 * Pure helpers for `local-start.ts` (mt#5249). No I/O — every decision the
 * launcher makes about WHERE a value comes from is computed here so it can be
 * tested without a Postgres, a Pulumi login, or a GitHub App key.
 */

export const DEFAULT_LOCAL_DB_URL = "postgresql://localhost:5432/minsky_reviewer";

/** Env vars whose values must never be printed, even partially. */
export const SECRET_ENV_VARS = [
  "MINSKY_REVIEWER_PRIVATE_KEY",
  "MINSKY_REVIEWER_WEBHOOK_SECRET",
  "MINSKY_PERSISTENCE_POSTGRES_URL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_AI_API_KEY",
  "MINSKY_MCP_AUTH_TOKEN",
] as const;

/** Background loops that stay off until a model provider actually works. */
export const EARLY_RUN_DEFAULTS: Readonly<Record<string, string>> = {
  MERGE_STATE_SWEEPER_ENABLED: "false",
  PR_WATCH_ENABLED: "false",
};

export interface LocalDbTarget {
  host: string;
  port: string;
  database: string;
  /** Only a loopback host is created automatically; a remote DB is never touched. */
  isLocal: boolean;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Parse a Postgres URL into the parts `createdb` needs. Returns null for a
 * string that is not a postgres URL — the caller then skips DB creation and
 * lets the server's own connection error speak.
 */
export function parseDbTarget(url: string): LocalDbTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") return null;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!database) return null;
  const host = parsed.hostname || "localhost";
  return {
    host,
    port: parsed.port || "5432",
    database,
    isLocal: LOOPBACK_HOSTS.has(host),
  };
}

/**
 * Apply early-run defaults without overriding anything the operator set.
 * Returns the names that were defaulted, so the launcher can say so.
 */
export function applyEarlyRunDefaults(env: Record<string, string | undefined>): string[] {
  const applied: string[] = [];
  for (const [name, value] of Object.entries(EARLY_RUN_DEFAULTS)) {
    if (env[name] === undefined || env[name] === "") {
      env[name] = value;
      applied.push(name);
    }
  }
  return applied;
}

/** `createdb` exits 1 with this text when the database is already there. */
export function isAlreadyExistsError(stderr: string): boolean {
  return /already exists/i.test(stderr);
}

/** The Minsky config dir: `$XDG_CONFIG_HOME/minsky`, else `<home>/.config/minsky`. */
export function minskyConfigDir(env: Record<string, string | undefined>, home: string): string {
  const base =
    env["XDG_CONFIG_HOME"] && env["XDG_CONFIG_HOME"] !== ""
      ? env["XDG_CONFIG_HOME"]
      : `${home}/.config`;
  return `${base}/minsky`;
}

/** Only https URLs are accepted as a webhook target: the payload carries PR content, and a typo'd scheme should fail here rather than at GitHub. */
export function validateWebhookUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}
