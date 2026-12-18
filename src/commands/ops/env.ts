/**
 * Env-var readers shared by the ops tick commands. A leaf module: it imports
 * nothing from the other ops files, so any of them can import it without a cycle.
 */

import { parsePositiveIntEnvWithPrefix } from "@minsky/shared/parse-positive-int-env";

/**
 * Parse a strictly-positive integer from an env var.
 * Throws at boot time on malformed values so they surface immediately.
 * Returns `fallback` when the var is absent or empty.
 */
export function parsePositiveIntEnv(name: string, fallback: number): number {
  return parsePositiveIntEnvWithPrefix("minsky-ops", name, fallback);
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
