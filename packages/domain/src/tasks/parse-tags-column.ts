/**
 * Parse the JSON `tags` column of a task row. A null, empty, malformed, or
 * non-array value reads as untagged so the row is still evaluated; non-string
 * entries are dropped.
 */
export function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string") : [];
  } catch {
    // intentional-swallow: a malformed tags column reads as untagged; the row is still evaluated.
    return [];
  }
}
