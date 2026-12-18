/**
 * Shared low-level helpers for reading harness transcript lines.
 *
 * Dependency-free on purpose: the transcript sources and the origin readers
 * (`user-line-origin.ts`, `peer-message-origin.ts`) all import from here, so
 * keeping it import-free means none of them can form a cycle through it.
 */

/** Read a field off an arbitrary object without assuming its shape. */
export function readField(source: unknown, key: string): unknown {
  if (!source || typeof source !== "object") return undefined;
  return (source as Record<string, unknown>)[key];
}

/**
 * Parse one JSONL line, returning null when it is not valid JSON or its value
 * is not an object (`typeof === "object"`, non-null). A JSON array therefore
 * passes through, exactly as in the two per-file copies this replaced; callers
 * that need a keyed object tolerate arrays by reading fields that are absent.
 * Callers cast the result to their own local line interface.
 */
export function parseJsonlLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
