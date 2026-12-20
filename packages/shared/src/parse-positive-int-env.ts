/**
 * Parse a strictly-positive integer from an env var.
 * Throws at boot time on malformed values so they surface immediately.
 * Returns `fallback` when the var is absent or empty.
 *
 * `errorPrefix` is the leading label of the error message (for example
 * `"minsky-reviewer"`), so each caller keeps its own message text.
 */
export function parsePositiveIntEnvWithPrefix(
  errorPrefix: string,
  name: string,
  fallback: number,
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  // Strict integer parse: no leading whitespace, optional + sign, digits.
  if (!/^\+?\d+$/.test(raw)) {
    throw new Error(`${errorPrefix}: ${name} must be a positive integer (got "${raw}")`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${errorPrefix}: ${name} must be a positive integer (got "${raw}")`);
  }
  return value;
}
