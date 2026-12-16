/**
 * Pure helpers for `local-start.ts` (mt#5249). No I/O — every decision the
 * launcher makes about WHERE a value comes from is computed here so it can be
 * tested without a database, a Pulumi login, or a GitHub App key.
 */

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

/**
 * A credential-free label for a Postgres URL (`host:port/db`), for logging
 * which database the launcher picked. The URL itself is a secret: it usually
 * carries a password.
 */
export function describeDbTarget(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unparseable URL";
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    return "non-postgres URL";
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  return `${parsed.hostname || "localhost"}:${parsed.port || "5432"}/${database}`;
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
