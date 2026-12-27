/**
 * Keep `init`'s machine-local writes out of git (mt#5014).
 *
 * `init` creates `.minsky/config.local.yaml`, and `setup db` later writes the
 * Postgres connection string — password included — into that same file. Two
 * comments in `config-content.ts` already called the file "gitignored"; nothing
 * made it true. On a fresh repository `init` wrote no `.gitignore` at all, so
 * the file sat untracked-and-unignored, which is precisely the state where
 * `git add -A`, `git add .`, or an editor's "stage all" commits it.
 *
 * Reproduced 2026-09-08: `minsky init --backend minsky` in a directory holding
 * only a `package.json` produced `.minsky/config.local.yaml` and no
 * `.gitignore`. The blast radius is a live credential in a git history, which
 * deleting the file in a later commit does not undo.
 *
 * The exposure window opens at `init` — when the file becomes committable — and
 * only becomes credential-bearing at `setup db`. So the entry is written at
 * CREATION time rather than when the secret arrives: by then a `git add -A` may
 * already have staged it.
 *
 * ## Why the ignore probe is injected
 *
 * "Is this path already ignored?" is a question only git can answer, because
 * the answer may come from a parent directory's `.gitignore`, the user's global
 * excludes file, or `.git/info/exclude` — none of which are visible in the
 * repository's own `.gitignore`. Writing a redundant entry in those cases is
 * the failure this module's caller explicitly does not want.
 *
 * Taking that probe as a parameter (rather than reaching for git inside) is
 * what lets the tests drive every branch — already-ignored, absent-file,
 * existing-file, no-git — against real filesystem doubles without a subprocess
 * and without patching a module the code reaches itself.
 */

import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import type { FsLike } from "../interfaces/fs-like";

/**
 * `execFile`, NOT the repo's `execGitWithTimeout` (PR #3682 R1).
 *
 * That helper composes a shell string — `git -C ${workdir} ${command}` handed to
 * `execAsync` — so interpolating a path into it is a shell-injection vector.
 * `entry` is a module constant today, but `ensurePathIgnored` takes it as a
 * parameter, so the exported surface would carry the hazard regardless.
 *
 * `execFile` spawns without a shell and passes each argv element verbatim, which
 * makes the path uninterpretable as syntax. Same class as mt#1674 ("use
 * execFile / argv array"), and the reason `--` is also present below.
 */
const execFileAsync = promisify(execFile);

/**
 * The path `init` must keep out of git. Exported so the test and any future
 * caller assert against the same literal the writer uses.
 */
export const LOCAL_CONFIG_GITIGNORE_ENTRY = ".minsky/config.local.yaml";

/** What `ensurePathIgnored` did, so the caller can log it and tests can assert it. */
export type EnsurePathIgnoredAction =
  /** git already ignores it — via this file, a parent, or a global excludes file. */
  | "already-ignored"
  /** `.gitignore` existed and the entry was appended, leaving every prior line intact. */
  | "appended"
  /** No `.gitignore` existed; one was created carrying just this entry. */
  | "created";

export interface EnsurePathIgnoredResult {
  readonly action: EnsurePathIgnoredAction;
  readonly gitignorePath: string;
}

/**
 * Answers "does git already ignore this path?" — the real implementation.
 *
 * `git check-ignore --quiet` exits 0 when the path is ignored and 1 when it is
 * not, and it consults the FULL ignore chain, which is the whole reason this is
 * a git call rather than a read of one file.
 *
 * **Fails to `false`, deliberately.** A missing git, a directory that is not a
 * repository, or any other error means we could not establish that the path is
 * ignored — and the safe response to "unknown" here is to write the entry. A
 * redundant line in a `.gitignore` is harmless; a credential that is committable
 * because a probe errored is not. The one cost is a possible duplicate entry in
 * a non-repo directory, and the text check in `ensurePathIgnored` catches that.
 */
async function gitIgnoresPath(repoPath: string, entry: string): Promise<boolean> {
  try {
    // Argv array, and `--` so a path beginning with `-` cannot be read as a
    // flag. Nothing here reaches a shell.
    await execFileAsync("git", ["-C", repoPath, "check-ignore", "--quiet", "--", entry], {
      timeout: 5000,
    });
    return true;
  } catch {
    // intentional-swallow: a non-zero exit is the documented "not ignored"
    // answer, and every other failure is deliberately treated the same way —
    // see the fail-to-false rationale above.
    return false;
  }
}

/**
 * Does this `.gitignore` text already carry `entry` as a line of its own?
 *
 * **Exact-line only, deliberately (PR #3682 R1).** A `.gitignore` already
 * covering the path by PATTERN — `.minsky/*`, `*.local.yaml` — is not
 * recognised here, so the entry would be appended redundantly.
 *
 * That is the correct trade because of WHEN this runs: it is reached only after
 * `gitIgnoresPath` failed to confirm, which in practice means git is absent or
 * the directory is not a repository. Whenever git IS available it is the
 * authority and answers the pattern question properly, so the gap costs one
 * redundant line in exactly the case where nothing is reading `.gitignore` yet.
 * Implementing gitignore pattern semantics by hand to close it would be
 * re-implementing git, badly, for that case alone.
 */
function textAlreadyLists(gitignoreText: string, entry: string): boolean {
  return gitignoreText
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line === entry);
}

/**
 * Ensure `entry` is ignored by git under `repoPath`, without disturbing
 * anything already there.
 *
 * Idempotent: a second call finds the path ignored and writes nothing. The
 * append path never rewrites existing content — it only adds a line, and adds
 * a separating newline first when the file does not already end in one.
 *
 * @param ignoreProbe injected so tests can drive the already-ignored branch;
 *   defaults to a real `git check-ignore`.
 */
export async function ensurePathIgnored(
  repoPath: string,
  entry: string,
  fileSystem: FsLike,
  ignoreProbe: (repoPath: string, entry: string) => Promise<boolean> = gitIgnoresPath
): Promise<EnsurePathIgnoredResult> {
  const gitignorePath = path.join(repoPath, ".gitignore");

  // SC3: a project that already ignores this path — through a parent
  // `.gitignore`, a global excludes file, or an entry it wrote itself — is left
  // alone rather than given a redundant line.
  if (await ignoreProbe(repoPath, entry)) {
    return { action: "already-ignored", gitignorePath };
  }

  if (!(await fileSystem.exists(gitignorePath))) {
    await fileSystem.writeFile(gitignorePath, `${entry}\n`);
    return { action: "created", gitignorePath };
  }

  const existing = await fileSystem.readFile(gitignorePath, "utf8");

  // Belt-and-braces for the case the probe could not answer (no git, not a
  // repository): without this, a fail-to-false probe would append the same line
  // on every run.
  if (textAlreadyLists(existing, entry)) {
    return { action: "already-ignored", gitignorePath };
  }

  const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  await fileSystem.writeFile(gitignorePath, `${existing}${separator}${entry}\n`);
  return { action: "appended", gitignorePath };
}

/**
 * The two lines that enclose the block of generated paths in a project's `.gitignore`. `init`
 * and `setup` own everything between them and nothing outside.
 */
export const GENERATED_BLOCK_START =
  "# >>> minsky: files generated from .minsky/ (this block is rewritten by `minsky init` and `minsky setup`) >>>";
export const GENERATED_BLOCK_END = "# <<< minsky: files generated from .minsky/ <<<";

/** The block for these paths, each anchored at the repository root. */
function generatedBlock(paths: readonly string[]): string {
  return [GENERATED_BLOCK_START, ...paths.map((p) => `/${p}`), GENERATED_BLOCK_END].join("\n");
}

/**
 * The `.gitignore` text with the block of generated paths in it: an existing block is replaced
 * where it stands, otherwise the block is added at the end. Every line outside the block is kept
 * as it is. `null` is "no file yet". With no paths an existing block is removed.
 */
export function withGeneratedIgnoreBlock(
  existing: string | null,
  paths: readonly string[]
): IgnoreBlockEdit {
  const lines = (existing ?? "").split("\n");
  const markerLines = (marker: string) =>
    lines.flatMap((line, index) => (line.trim() === marker ? [index] : []));
  const starts = markerLines(GENERATED_BLOCK_START);
  const ends = markerLines(GENERATED_BLOCK_END);

  if (starts.length === 0 && ends.length === 0) {
    if (paths.length === 0) return { text: existing };
    const block = generatedBlock(paths);
    if (existing === null || existing.length === 0) return { text: `${block}\n` };
    return { text: `${existing}${existing.endsWith("\n") ? "\n" : "\n\n"}${block}\n` };
  }

  const [start] = starts;
  const [end] = ends;
  // One start line with one end line after it is a block. Anything else (an end line lost in a
  // hand edit or a merge, a marker twice) does not say where the block ends, and a guess could
  // remove the user's own lines: the text is left as it is.
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    start === undefined ||
    end === undefined ||
    start > end
  ) {
    return { text: existing, damagedAtLine: Math.min(...starts, ...ends) + 1 };
  }

  if (paths.length > 0) {
    return {
      text: [...lines.slice(0, start), generatedBlock(paths), ...lines.slice(end + 1)].join("\n"),
    };
  }
  // Nothing is generated any more: the block goes, with the empty line that set it apart.
  const before = lines.slice(0, start);
  if (before.length > 0 && before[before.length - 1] === "") before.pop();
  return { text: [...before, ...lines.slice(end + 1)].join("\n") };
}

/** The paths an intact block lists, without the leading `/`. None when there is no such block. */
export function generatedBlockPaths(existing: string | null): string[] {
  const lines = (existing ?? "").split("\n").map((line) => line.trim());
  const start = lines.indexOf(GENERATED_BLOCK_START);
  const end = lines.indexOf(GENERATED_BLOCK_END);
  if (start === -1 || end < start) return [];
  if (lines.lastIndexOf(GENERATED_BLOCK_START) !== start) return [];
  return lines.slice(start + 1, end).map((line) => line.replace(/^\//, ""));
}

/** The `.gitignore` text after the edit, and where the block is damaged when it is. */
export interface IgnoreBlockEdit {
  /** `null` is "no file, and none to write". */
  text: string | null;
  /** The 1-based line of the first marker of a block that has no clear end. Nothing changed. */
  damagedAtLine?: number;
}

export type GeneratedIgnoreBlockAction =
  | "created"
  | "updated"
  | "unchanged"
  /** Nothing is generated any more, and the block that was there is gone. */
  | "removed"
  | "nothing-to-ignore"
  /** The block's markers do not pair up. The file was not changed. */
  | "damaged";

export interface GeneratedIgnoreBlockResult {
  action: GeneratedIgnoreBlockAction;
  damagedAtLine?: number;
}

/**
 * Brings the block of generated paths in the project's `.gitignore` up to date: written,
 * replaced, or removed when no path is left. A damaged block is reported and not touched.
 */
export async function ensureGeneratedIgnoreBlock(
  repoPath: string,
  paths: readonly string[],
  fileSystem: FsLike
): Promise<GeneratedIgnoreBlockResult> {
  const gitignorePath = path.join(repoPath, ".gitignore");
  const existing = (await fileSystem.exists(gitignorePath))
    ? await fileSystem.readFile(gitignorePath, "utf8")
    : null;
  const edit = withGeneratedIgnoreBlock(existing, paths);
  if (edit.damagedAtLine !== undefined) {
    return { action: "damaged", damagedAtLine: edit.damagedAtLine };
  }
  if (edit.text === null || edit.text === existing) {
    return { action: paths.length === 0 ? "nothing-to-ignore" : "unchanged" };
  }
  await fileSystem.writeFile(gitignorePath, edit.text);
  if (paths.length === 0) return { action: "removed" };
  return { action: existing === null ? "created" : "updated" };
}

/**
 * Whether git ignores the path: `true`, `false`, or `null` when git could not say (no git, not
 * a repository). Unlike the probe above, which reads "unknown" as "not ignored" in order to
 * write the line, this one is for telling the user what is true.
 */
export type ProbePathIgnored = (repoPath: string, entry: string) => Promise<boolean | null>;

export const probePathIgnored: ProbePathIgnored = async (repoPath, entry) => {
  try {
    await execFileAsync("git", ["-C", repoPath, "check-ignore", "--quiet", "--", entry], {
      timeout: 5000,
    });
    return true;
  } catch (error) {
    // intentional-swallow: exit code 1 is git's "not ignored"; any other failure is "unknown".
    return (error as { code?: unknown } | null)?.code === 1 ? false : null;
  }
};

/**
 * The files git tracks under the given paths, or `null` when git could not say (no git, not a
 * repository). `null` is "unknown", never "none".
 */
export type ListTrackedFiles = (
  repoPath: string,
  paths: readonly string[]
) => Promise<string[] | null>;

export const listTrackedFiles: ListTrackedFiles = async (repoPath, paths) => {
  if (paths.length === 0) return [];
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repoPath, "ls-files", "-z", "--", ...paths],
      { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }
    );
    return stdout.split("\0").filter((file) => file.length > 0);
  } catch {
    // intentional-swallow: a folder that is not a repository has no tracked files to report,
    // and the caller says "unknown" instead of "none".
    return null;
  }
};
