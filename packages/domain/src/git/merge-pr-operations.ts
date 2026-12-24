import type { SessionProviderInterface } from "../session";
import type { MergePrOptions, MergePrResult } from "./types";
import { safeShellQuote } from "@minsky/shared/exec";

// Declared in ./types; re-exported for importers of this module
export type { MergePrOptions, MergePrResult };

export interface MergePrDependencies {
  sessionDb: SessionProviderInterface;
  getSessionWorkdir: (session: string) => string;
  execInRepository: (workdir: string, command: string) => Promise<string>;
}

/**
 * Merges a pull request branch into the base branch
 *
 * @param options - PR merge options
 * @param deps - Injected dependencies
 * @returns PR merge result
 */
export async function mergePrImpl(
  options: MergePrOptions,
  deps: MergePrDependencies
): Promise<MergePrResult> {
  let workdir: string;
  const baseBranch = options.baseBranch || "main";

  // 1. Determine working directory
  if (options.session) {
    const record = await deps.sessionDb.getSession(options.session);
    if (!record) {
      throw new Error(`Session '${options.session}' not found.`);
    }
    workdir = deps.getSessionWorkdir(options.session);
  } else if (options.repoPath) {
    workdir = options.repoPath;
  } else {
    // Try to infer from current directory
    workdir = process.cwd();
  }

  // 2. Make sure we're on the base branch
  await deps.execInRepository(workdir, `git checkout ${safeShellQuote(baseBranch)} --`);

  // 3. Make sure we have the latest changes
  await deps.execInRepository(workdir, `git pull origin ${safeShellQuote(baseBranch)}`);

  // 4. Merge the PR branch
  await deps.execInRepository(workdir, `git merge --no-ff ${safeShellQuote(options.prBranch)}`);

  // 5. Get the commit hash of the merge
  const commitHash = (await deps.execInRepository(workdir, "git rev-parse HEAD")).trim();

  // 6. Get merge date and author
  const mergeDate = new Date().toISOString();
  const mergedBy = (await deps.execInRepository(workdir, "git config user.name")).trim();

  // 7. Push the merge to the remote
  await deps.execInRepository(workdir, `git push origin ${safeShellQuote(baseBranch)}`);

  // 8. Delete the PR branch from the remote
  await deps.execInRepository(
    workdir,
    `git push origin --delete ${safeShellQuote(options.prBranch)}`
  );

  return {
    prBranch: options.prBranch,
    baseBranch,
    commitHash,
    mergeDate,
    mergedBy,
  };
}
