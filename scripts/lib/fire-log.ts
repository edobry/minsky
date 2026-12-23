/**
 * Read-only access to the guard fire log, shared by the interceptor audit scripts.
 */
import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Path of the fire log: `$MINSKY_STATE_DIR` or `~/.local/state/minsky`. */
export function fireLogPath(): string {
  const stateDir = process.env["MINSKY_STATE_DIR"] ?? join(homedir(), ".local", "state", "minsky");
  return join(stateDir, "fire-log.jsonl");
}

export interface ReadFireLogOptions {
  /**
   * Count records whose `guardName` is the empty string. Default false (skipped).
   * The coordinates audit historically accepted empty names; the descriptions
   * audit skipped them.
   */
  readonly includeEmptyNames?: boolean;
}

/**
 * Stream the fire log, collecting distinct `guardName` values with record counts.
 * Unparseable lines (e.g. a truncated tail of an append-only log being written
 * concurrently) are counted and reported on stderr rather than aborting.
 */
export async function readFireLogCounts(
  path: string,
  options: ReadFireLogOptions = {}
): Promise<Map<string, number>> {
  const includeEmptyNames = options.includeEmptyNames ?? false;
  const counts = new Map<string, number>();
  const rl = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  let malformed = 0;
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let name: unknown;
    try {
      name = (JSON.parse(line) as { guardName?: unknown }).guardName;
    } catch {
      malformed += 1;
      continue;
    }
    if (typeof name !== "string" || (name === "" && !includeEmptyNames)) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  if (malformed > 0) {
    process.stderr.write(`note: skipped ${malformed} unparseable fire-log line(s)\n`);
  }
  return counts;
}
