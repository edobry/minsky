/**
 * Line-level helpers shared by the CI scanners that police source text for
 * un-annotated patterns. Lives in `lib/` because the scanners run top-level
 * code on import and so cannot export helpers to each other.
 */

/** True for a line that is (part of) a comment: `*`, `//` or `/*` after indentation. */
export function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*");
}

/**
 * True when `marker` appears within the `lookbehind` lines above line index `i`.
 */
export function markedAbove(
  lines: string[],
  i: number,
  marker: string,
  lookbehind: number
): boolean {
  return lines
    .slice(Math.max(0, i - lookbehind), i)
    .join("\n")
    .includes(marker);
}
