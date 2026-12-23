/**
 * Helpers shared by the knowledge source providers (Notion, Google Docs).
 */

/** Injectable fetch used by providers so tests can stub HTTP. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** True when `name` matches any exclude pattern (simple glob: `*` wildcard, case-insensitive). */
export function matchesExcludePattern(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const regexStr = pattern
      .split("*")
      .map((segment) => segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    const regex = new RegExp(`^${regexStr}$`, "i");
    return regex.test(name);
  });
}
