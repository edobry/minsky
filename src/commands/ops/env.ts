/**
 * Env-var readers shared by the ops tick commands. A leaf module: it imports
 * nothing from the other ops files, so any of them can import it without a cycle.
 */

/**
 * Parse a strictly-positive integer from an env var.
 * Throws at boot time on malformed values so they surface immediately.
 * Returns `fallback` when the var is absent or empty.
 */
export function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\+?\d+$/.test(raw)) {
    throw new Error(`minsky-ops: ${name} must be a positive integer (got "${raw}")`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`minsky-ops: ${name} must be a positive integer (got "${raw}")`);
  }
  return value;
}

/**
 * True only when the env var is exactly "true" or "1" (case-sensitive).
 * Deliberately stricter than `isTruthyEnvValue` in `@minsky/shared/env-flag`,
 * which also accepts "yes" and any casing; the tick execute flags keep this
 * narrower contract so existing deployments behave identically.
 */
export function envFlag(name: string): boolean {
  const raw = process.env[name];
  return raw === "true" || raw === "1";
}
