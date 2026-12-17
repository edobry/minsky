/**
 * Minimal `--key value` / `--flag` argv parser shared by the grant-* scripts.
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
