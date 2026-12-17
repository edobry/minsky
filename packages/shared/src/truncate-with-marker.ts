/**
 * Truncate `s` to at most `max` UTF-16 code units, appending the literal
 * `…[truncated]` marker when anything was cut (so the result may exceed `max`
 * by the marker length). Strings within `max` are returned unchanged.
 *
 * Not surrogate-pair-safe: for output that is re-serialized to JSON use
 * `safeTruncate` (`@minsky/shared/safe-truncate`) instead. This variant is for
 * human-readable log/diagnostic lines.
 *
 * Consolidates three byte-identical file-local copies in `.minsky/hooks`
 * (mt#5237). Dependency-free so hooks can import it via the
 * `@minsky/shared/truncate-with-marker` subpath.
 */
export function truncateWithMarker(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…[truncated]` : s;
}
