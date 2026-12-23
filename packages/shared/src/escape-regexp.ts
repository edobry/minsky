/**
 * Escape RegExp metacharacters in `s` so it can be interpolated into a
 * `new RegExp(...)` template as a LITERAL substring match.
 *
 * `$` is a legal JS/TS identifier character and would otherwise act as an
 * end-anchor, silently changing what the pattern matches (PR #3454 R1).
 *
 * Consolidates eleven byte-identical file-local copies (mt#5233). Dependency-free
 * so hooks (cold-start sensitive) and separately-deployed services can import
 * it via the `@minsky/shared/escape-regexp` subpath.
 */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
