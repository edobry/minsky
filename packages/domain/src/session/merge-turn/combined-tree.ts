/**
 * A pull request together with the current base branch, as the merge would make it, in a repository
 * of its own in a temporary folder.
 *
 * That repository borrows the objects of the session's clone, so only what is new has to be
 * fetched, and nothing in the clone changes: no branch, no index, no lock that the chat working
 * there could run into.
 */
import { appendFile, mkdir, mkdtemp, realpath, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { executeCommand, safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../../errors/index";
import type { MergeTarget } from "../../repository/index";

/** Runs git and gives its output. Rejects when git fails or `signal` fires. */
export type RunGit = (
  args: string[],
  options: { cwd: string; signal: AbortSignal }
) => Promise<string>;

/** Variables of a git hook or a caller that would point git at another repository. */
const FOREIGN_GIT_VARIABLE = /^GIT_(?!SSH|SSL|EXEC_PATH|TRACE)/;

export const runGit: RunGit = async (args, { cwd, signal }) => {
  const own = Object.entries(process.env).filter(([name]) => !FOREIGN_GIT_VARIABLE.test(name));
  const { stdout } = await executeCommand(["git", ...args].map(safeShellQuote).join(" "), {
    cwd,
    stopSignal: signal,
    // With this server's own sign-in, for the fetch. Git runs no code of the branch here: the new
    // repository has no hooks, and `core.hooksPath` of the user is switched off below.
    env: { ...Object.fromEntries(own), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
  });
  return stdout.trim();
};

export interface CombinedTreeSource {
  /** Where both commits can be fetched from. */
  url: string;
  /** A clone of the same repository whose objects can be borrowed, when there is one. */
  clone?: string;
}

/** The two sides change the same lines, so there is no combination to check. */
export class CombinationConflict extends Error {
  constructor(readonly files: string[]) {
    super(`The pull request and the base branch change the same lines: ${files.join(", ")}`);
    this.name = "CombinationConflict";
  }
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const NO_ONE = ["-c", "user.name=Minsky", "-c", "user.email=minsky@localhost"];

export class CombinedTree {
  /** The files, once {@link checkOut} is done. */
  readonly path: string;
  /** An empty home folder for what runs in the tree. */
  readonly home: string;
  /** Where the check may write its result. */
  readonly resultFile: string;

  private constructor(
    private readonly folder: string,
    private readonly target: MergeTarget,
    /** The newest commit that both sides have. */
    readonly mergeBase: string,
    private readonly git: (...args: string[]) => Promise<string>
  ) {
    this.path = join(folder, "tree");
    this.home = join(folder, "home");
    this.resultFile = join(folder, "result.json");
  }

  /** Brings both commits into a new repository. The caller has to {@link remove} what it gets. */
  static async prepare(
    source: CombinedTreeSource,
    target: MergeTarget,
    signal: AbortSignal,
    run: RunGit = runGit
  ): Promise<CombinedTree> {
    // The real path: on macOS the temporary folder is behind a link, and a program that compares
    // its own path with that of a file would find two different ones.
    const folder = await realpath(await mkdtemp(join(tmpdir(), "minsky-combination-")));
    const cwd = join(folder, "tree");
    const git = (...args: string[]) => run([...NO_HOOKS, ...args], { cwd, signal });
    try {
      await mkdir(cwd);
      await mkdir(join(folder, "home"));
      await git("init", "--quiet");
      const borrowed = source.clone && (await objectsOf(source.clone, signal, run));
      if (borrowed) await appendFile(join(cwd, ".git/objects/info/alternates"), `${borrowed}\n`);
      await git("fetch", "--quiet", "--no-tags", source.url, target.baseSha, target.headSha);
      const mergeBase = await git("merge-base", target.baseSha, target.headSha);
      return new CombinedTree(folder, target, mergeBase, git);
    } catch (error) {
      await removeFolder(folder);
      throw error;
    }
  }

  /** The pull request has everything the base has: its own checks ran on what the merge makes. */
  get isCheckedAlready(): boolean {
    return this.mergeBase === this.target.baseSha;
  }

  /** A file of the base commit, or undefined when the base does not have it. */
  async readFromBase(file: string): Promise<string | undefined> {
    const found = await this.git("ls-tree", "--name-only", this.target.baseSha, "--", file);
    return found === "" ? undefined : this.git("show", `${this.target.baseSha}:${file}`);
  }

  /**
   * Writes the files of the combination.
   *
   * @throws CombinationConflict when there is none.
   */
  async checkOut(): Promise<void> {
    const { baseSha, headSha } = this.target;
    const tree = await this.git(
      "merge-tree",
      "--write-tree",
      "--name-only",
      baseSha,
      headSha
    ).catch((error: { code?: unknown; stdout?: unknown }) => {
      // Git's exit code for a conflict. The tree comes first, then the files, then an empty line.
      if (error.code !== 1) throw error;
      const [, ...lines] = String(error.stdout ?? "").split("\n");
      throw new CombinationConflict(lines.slice(0, lines.indexOf("")));
    });
    const commit = await this.git(
      ...[...NO_ONE, "commit-tree", tree, "-p", baseSha, "-p", headSha],
      ...["-m", "The pull request combined with its base"]
    );
    await this.git("checkout", "--quiet", "--detach", commit);
  }

  /** Never rejects: what is left in the temporary folder must not decide about a merge. */
  async remove(): Promise<void> {
    await removeFolder(this.folder);
  }
}

/** The folder with the objects of `clone`, unless it is no clone or lacks a part of the history. */
async function objectsOf(
  clone: string,
  signal: AbortSignal,
  run: RunGit
): Promise<string | undefined> {
  try {
    const options = { cwd: clone, signal };
    const answers = await run(
      ["rev-parse", "--path-format=absolute", "--is-shallow-repository", "--git-path", "objects"],
      options
    );
    const [isShallow, objects] = answers.split("\n");
    return isShallow === "false" ? objects : undefined;
  } catch (error) {
    log.debug("merge check: fetches everything, because the session's clone cannot be used", {
      error: getLoggableErrorSummary(error),
    });
    return undefined;
  }
}

async function removeFolder(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    log.warn(`merge check: could not remove ${folder}`, { error: getLoggableErrorSummary(error) });
  }
}
