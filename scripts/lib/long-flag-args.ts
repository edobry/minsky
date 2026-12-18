/**
 * Minimal `--key value` / `--flag` argv helpers shared by the grant-* and verify/measure scripts.
 *
 * A `--key` followed by a token that does not start with `--` takes that token
 * as its value; otherwise the key is a boolean flag recorded as `"true"`.
 * Tokens that are not `--`-prefixed and not consumed as a value are ignored.
 */
export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

/**
 * Value of `flag` read from `process.argv` (the token after it), or `undefined`
 * when the flag is absent or is the last token.
 */
export function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx === -1 ? undefined : process.argv[idx + 1];
}

/**
 * Positive-integer value of `flag` read from `process.argv`; `fallback` when the
 * flag is absent, has no value, or does not parse to a positive integer.
 */
export function parseIntArg(flag: string, fallback: number): number {
  const raw = argValue(flag);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
