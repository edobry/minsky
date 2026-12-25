/**
 * Reads what a replayed review sees from a git clone: the diff of the merge commit, and the
 * two file tools at that commit.
 */

import { posix } from "node:path";
import { normalizeContentPath, type DirEntry, type DirEntryType } from "../src/github-client";
import type { ReplayTarget } from "../src/missed-faults-replay";
import { LEFT_OUT_FILES } from "../src/missed-faults-scoring";
import type { ReviewerToolContext } from "../src/tools";

const GIT_TIMEOUT_MS = 60_000;
const BINARY_SAMPLE_BYTES = 8192;

const TREE_ENTRY_TYPES: Record<string, DirEntryType> = {
  "040000": "dir",
  "120000": "symlink",
  "160000": "submodule",
};

/** Parses `git ls-tree -z`: `<mode> <type> <object>\t<path>`, ended by a null byte. */
export function parseTreeEntries(listing: string): DirEntry[] {
  return listing
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => ({
      name: posix.basename(entry.slice(entry.indexOf("\t") + 1)),
      type: TREE_ENTRY_TYPES[entry.slice(0, 6)] ?? "file",
    }));
}

/** The environment without git's own variables, which a hook sets for another repository. */
export function environmentWithoutGit(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}

export interface MergedChanges {
  /** Null when the merge commit or its first parent is not in the clone. */
  readDiff: (target: ReplayTarget) => string | null;
  toolsFor: (target: ReplayTarget) => ReviewerToolContext;
}

export function mergedChanges(repoRoot: string): MergedChanges {
  const run = (args: readonly string[]) =>
    Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args], {
      cwd: repoRoot,
      env: environmentWithoutGit(),
      timeout: GIT_TIMEOUT_MS,
    });

  const git = (args: readonly string[]): Buffer => {
    const result = run(args);
    if (result.success) return result.stdout;
    throw new Error(`git ${args.join(" ")} (exit ${result.exitCode}): ${String(result.stderr)}`);
  };

  const readDiff = ({ mergeCommit }: ReplayTarget): string | null => {
    const parent = `${mergeCommit}^1`;
    if (!run(["cat-file", "-e", `${parent}^{tree}`]).success) return null;
    return git([
      "diff-tree",
      "-p",
      "-M",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      parent,
      mergeCommit,
      "--",
      ":(top)",
      ...LEFT_OUT_FILES.map((pattern) => `:(top,exclude,glob)${pattern}`),
    ]).toString("utf8");
  };

  const toolsFor = ({ mergeCommit }: ReplayTarget): ReviewerToolContext => {
    const listTree = (path: string): DirEntry[] =>
      parseTreeEntries(
        git([
          "--literal-pathspecs",
          "ls-tree",
          "-z",
          "--full-tree",
          mergeCommit,
          ...(path === "" ? [] : ["--", path]),
        ]).toString("utf8")
      );
    const typeAt = (path: string): DirEntryType | null =>
      path === "" ? "dir" : (listTree(path)[0]?.type ?? null);
    const contentAt = (path: string) => git(["cat-file", "blob", `${mergeCommit}:${path}`]);

    // The errors for a wrong type are those of readFileAtRef and listDirectoryAtRef. Null
    // tells the model that the path does not exist.
    return {
      readFile: async (requested) => {
        let path = normalizeContentPath(requested);
        const type = typeAt(path);
        if (type === null) return null;
        if (type === "dir") throw new Error(`Path "${requested}" is a directory, not a file`);
        if (type === "symlink") {
          // GitHub answers a link to a file with the content of that file.
          path = posix.join(posix.dirname(path), contentAt(path).toString("utf8"));
        }
        if (type === "submodule" || (type === "symlink" && !isFile(path))) {
          throw new Error(`Path "${requested}" is not a file (type=${type})`);
        }
        const content = contentAt(path);
        return content.subarray(0, BINARY_SAMPLE_BYTES).includes(0)
          ? { kind: "binary", size: content.length, truncated: false }
          : { kind: "text", content: content.toString("utf8"), truncated: false };
      },
      listDirectory: async (requested) => {
        const path = normalizeContentPath(requested);
        const type = typeAt(path);
        if (type === null) return null;
        if (type !== "dir") throw new Error(`Path "${requested}" is not a directory`);
        return listTree(path === "" ? "" : `${path}/`);
      },
    };

    function isFile(path: string): boolean {
      return !path.startsWith("..") && !path.startsWith("/") && typeAt(path) === "file";
    }
  };

  return { readDiff, toolsFor };
}
