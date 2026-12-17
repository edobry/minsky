/**
 * Canonical parser for boolean-ish environment flags: case-insensitive
 * "1" / "true" / "yes", no trimming. Unset, empty, or any other value is false.
 */
export function isTruthyEnvValue(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}
