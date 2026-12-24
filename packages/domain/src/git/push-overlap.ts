/**
 * Which files a push of HEAD sends that main has changed as well (mt#6363).
 *
 * The files of the push are everything it would send, not only the newest commit: the difference
 * to the same pushed base as the mass-deletion gate uses (`findPushedBase`). A file that is as main
 * has it is left out. A merge of main brought it, so it is not the branch's work.
 *
 * The files of main are those it changed since a given commit, without what HEAD already contains.
 *
 * The commit tool and the branch-freshness hook (mt#6382) both ask this. The hook runs it from
 * source in its own process, so keep this module's imports to leaf modules.
 */
import { safeShellQuote } from "@minsky/shared/exec";
import { changedPaths, findPushedBase, type GitRunner } from "./commit-deletion-stats";

/** Both names of a moved file count. */
const ANY_CHANGE = "--no-renames";

/** Throws when git cannot answer: the caller must not take that for "none". */
export async function findFilesSharedWithMain(
  gitService: GitRunner,
  workdir: string,
  /** Without `since`: all that main has and HEAD does not. */
  main: { since?: string; current: string }
): Promise<string[]> {
  const contained = (
    await gitService.execInRepository(
      workdir,
      `git merge-base ${safeShellQuote(main.current)} HEAD`
    )
  ).trim();
  if (contained === main.current) return [];

  const changed = async (from: string, to: string) =>
    new Set(await changedPaths(gitService, workdir, ANY_CHANGE, from, to));

  const newOnMain = await changed(contained, main.current);
  const changedSince = main.since ? await changed(main.since, main.current) : newOnMain;
  const ownWork = await changed(contained, "HEAD");
  const base = await findPushedBase(gitService, workdir);
  const sent = base ? await changed(base, "HEAD") : ownWork;

  return [...sent]
    .filter((file) => ownWork.has(file) && newOnMain.has(file) && changedSince.has(file))
    .sort();
}
