/**
 * Pure helpers for `local-start.ts` (mt#5249). No I/O — every decision the
 * launcher makes about WHERE a value comes from is computed here so it can be
 * tested without a database, a Pulumi login, or a GitHub App key.
 */

import { RETRIGGER_TOKEN_ENV_VAR } from "../src/config";

/** Env vars whose values must never be printed, even partially. */
export const SECRET_ENV_VARS = [
  "MINSKY_REVIEWER_PRIVATE_KEY",
  "MINSKY_REVIEWER_WEBHOOK_SECRET",
  "MINSKY_PERSISTENCE_POSTGRES_URL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_AI_API_KEY",
  "MINSKY_MCP_AUTH_TOKEN",
  RETRIGGER_TOKEN_ENV_VAR,
] as const;

/**
 * Where the token for the reviewer's `/retrigger` route comes from, and what to add to the
 * reviewer's environment for it. `configured` is `mcp.auth.token`, the value the
 * `reviewer.retrigger` command sends. `source` is safe to print.
 */
export function resolveRetriggerToken(
  env: Record<string, string | undefined>,
  configured: string | undefined
): { set: Record<string, string>; source: string } {
  if (env[RETRIGGER_TOKEN_ENV_VAR]) return { set: {}, source: "env" };
  if (configured) {
    return {
      set: { [RETRIGGER_TOKEN_ENV_VAR]: configured },
      source: "mcp.auth.token (from Minsky config)",
    };
  }
  return { set: {}, source: "not configured, so POST /retrigger answers 503" };
}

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
