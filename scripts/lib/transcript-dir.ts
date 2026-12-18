/**
 * Transcript-directory resolution shared by the measurement scripts.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Value following `name` in `process.argv`, or undefined when absent or empty. */
export function flag(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const at = argv.indexOf(name);
  const value = at >= 0 ? argv[at + 1] : undefined;
  return value !== undefined && value !== "" ? value : undefined;
}

/**
 * Claude Code derives its per-project transcript directory from the checkout
 * path with separators replaced by `-`. Scripts usually run from a SESSION
 * workspace, whose path is NOT that key, so deriving from `cwd` would silently
 * take the SKIP branch. Resolve by explicit flag, then by unique `*-minsky`
 * match, and report rather than guess when neither settles it.
 */
export function resolveTranscriptDir(): string | null {
  const explicit = flag("--transcripts") ?? process.env["MINSKY_TRANSCRIPTS_DIR"];
  if (explicit !== undefined && explicit !== "") return explicit;

  const projects = join(homedir(), ".claude", "projects");
  if (!existsSync(projects)) return null;
  try {
    const matches = readdirSync(projects).filter((n) => n.endsWith("-minsky"));
    if (matches.length === 1) return join(projects, matches[0] as string);
    process.stderr.write(
      `Ambiguous transcript store: ${matches.length} candidates under ${projects}.\n` +
        `Pass --transcripts <dir> to choose one.\n`
    );
    return null;
  } catch {
    // intentional-swallow: an unreadable projects dir is the same as an absent
    // one here, and the caller reports it as a SKIP either way.
    return null;
  }
}
