/**
 * Type guard for a non-null object (arrays included).
 *
 * Narrows `unknown` JSON-ish payloads (hook tool results, parsed stdin) so
 * string-keyed fields can be probed without a cast.
 *
 * Consolidates three byte-identical file-local copies in `.minsky/hooks`
 * (mt#5237). Dependency-free so hooks (cold-start sensitive) can import it via
 * the `@minsky/shared/is-object` subpath.
 */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
