/**
 * The commits a session branch holds that its remote branch lacks, and whether `session_update`
 * publishes them (mt#6396). The branch-freshness hook merges main locally and does not push, so an
 * update that finds nothing to merge can still have something to publish. An update publishes only
 * onto a remote branch that exists, and only work that the base branch lacks: after a pull request
 * merged, a push would bring its deleted branch back.
 */
import { safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import type { GitServiceInterface } from "../git";
import { getLoggableErrorSummary, MinskyError } from "../errors/index";

/** Bound of the one network read here; the default of the git commands in `utils/git-exec.ts`. */
const REMOTE_READ_TIMEOUT_MS = 30_000;

/** Whether the remote branch holds what the update left in the workspace. */
export interface SessionRemoteState {
  /** True only after a push that was confirmed. */
  pushed: boolean;
  /** Commits the remote branch lacks. Absent when they could not be read, or there is no branch. */
  aheadCount?: number;
  message: string;
}

export interface UnpushedQuery {
  workdir: string;
  remote: string;
  branch: string;
  baseBranch: string;
  force?: boolean;
}

/** Match the source used by smart update or the forced local merge. */
export function integrationBase({ baseBranch, force }: UnpushedQuery) {
  const name = force ? baseBranch : `origin/${baseBranch}`;
  return { name, ref: force ? `refs/heads/${name}` : `refs/remotes/${name}` };
}

/** What was read of the branch before deciding on a push. `null`: git did not say. */
export interface BranchState {
  /** Whether the remote has the branch now, asked of the remote itself. */
  remoteBranchExists: boolean | null;
  /** The advertised destination commit, only when our tracking ref agrees. */
  destinationTip: string | null;
  /** Commits HEAD holds that the base branch lacks. */
  ownCommits: number | null;
  /** False when the base branch already holds everything here, as after a squash merge. */
  addsToBase: boolean | null;
  /** Commits HEAD holds that the remote branch lacks. */
  aheadCount: number | null;
}

type Git = Pick<GitServiceInterface, "execInRepository">;

/** The update reads a tracking ref and pushes by name, so both must identify one repository. */
export async function assertUpdateRemotes(query: UnpushedQuery, git: Git): Promise<void> {
  const { workdir, remote, baseBranch, force } = query;
  const quoted = safeShellQuote(remote);
  // Ask Git for effective URLs (including rewrite rules). Never include URLs in diagnostics.
  const fetchUrls = await git.execInRepository(workdir, `git remote get-url --all -- ${quoted}`);
  const pushUrls = await git.execInRepository(
    workdir,
    `git remote get-url --push --all -- ${quoted}`
  );
  const onlyUrl = fetchUrls.replace(/\n$/, "");
  if (!onlyUrl || onlyUrl.includes("\n") || fetchUrls !== pushUrls) {
    throw new MinskyError("Workspace updates require one matching fetch and push URL.");
  }

  // Git can apply remote.<name>.push even to an explicit source without a destination.
  // Read only key names. URL keys keep an ordinary remote's empty mapping list successful.
  const keys = await git.execInRepository(
    workdir,
    "git config --null --name-only --get-regexp '^remote[.].+[.](url|push)$'"
  );
  if (keys.split("\0").includes(`remote.${remote}.push`)) {
    throw new MinskyError("Workspace updates require a remote without a custom push mapping.");
  }

  if (force) return;
  // A named fetch still writes only FETCH_HEAD when origin's configured mapping
  // excludes the base. Smart merge and prediction both read origin/<base>.
  const configured = await git.execInRepository(
    workdir,
    "git config --get-all remote.origin.fetch"
  );
  const mappings = configured.trim().split("\n");
  const mapsBase = mappings.some((mapping) => {
    const refspec = mapping.replace(/^\+/, "");
    return (
      refspec === "refs/heads/*:refs/remotes/origin/*" ||
      refspec === `refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`
    );
  });
  if (!mapsBase || mappings.some((mapping) => mapping.startsWith("^"))) {
    throw new MinskyError(
      `Cannot confirm that fetching origin updates origin/${baseBranch}. ` +
        "Use a standard branch mapping without exclusions before retrying."
    );
  }
}

/** ls-remote also matches a suffix. An absent branch and an unreadable listing differ. */
function advertisedTip(listed: string | null, ref: string): string | null | undefined {
  if (listed === null) return null;
  if (!listed) return undefined;
  let tip: string | undefined;
  for (const line of listed.split("\n")) {
    const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(\S+)$/.exec(line);
    if (!match) return null;
    if (match[2] !== ref) continue;
    if (tip !== undefined) return null;
    tip = match[1];
  }
  return tip;
}

export async function readBranchState(query: UnpushedQuery, gitService: Git): Promise<BranchState> {
  const { workdir, remote, branch } = query;
  const run = async (command: string, timeoutMs?: number): Promise<string | null> => {
    try {
      const options = timeoutMs === undefined ? undefined : { timeoutMs };
      return (await gitService.execInRepository(workdir, command, options)).trim();
    } catch (error) {
      log.debug("Could not read the state of the branch", {
        command,
        error: getLoggableErrorSummary(error),
      });
      return null;
    }
  };
  const count = async (from: string): Promise<number | null> => {
    const out = await run(`git rev-list --count ${safeShellQuote(`${from}..HEAD`)}`);
    return out !== null && /^\d+$/.test(out) ? Number(out) : null;
  };

  const ref = `refs/heads/${branch}`;
  const listed = await run(
    `git ls-remote --heads ${safeShellQuote(remote)} ${safeShellQuote(ref)}`,
    REMOTE_READ_TIMEOUT_MS
  );
  const advertised = advertisedTip(listed, ref);
  const remoteBranchExists = advertised === null ? null : advertised !== undefined;

  const base = integrationBase(query).ref;
  const ownCommits = await count(base);
  let addsToBase: boolean | null = ownCommits === null ? null : ownCommits > 0;
  if (addsToBase) {
    const trees = await run(
      `git rev-parse ${safeShellQuote("HEAD^{tree}")} ${safeShellQuote(`${base}^{tree}`)}`
    );
    const [mine, theirs] = trees?.split("\n") ?? [];
    addsToBase = mine && theirs ? mine !== theirs : null;
  }

  // A narrow fetch can leave a stale tracking ref, even one equal to HEAD. Pin the
  // verified tip for both the ahead count and the deletion check.
  const tracking = `refs/remotes/${remote}/${branch}`;
  const tracked = advertised
    ? await run(`git rev-parse --verify --end-of-options ${safeShellQuote(tracking)}`)
    : null;
  const destinationTip = advertised && tracked === advertised ? advertised : null;
  const aheadCount = destinationTip ? await count(destinationTip) : null;

  return { remoteBranchExists, destinationTip, ownCommits, addsToBase, aheadCount };
}

/** Never creates a remote branch, and never pushes what the base branch already holds. */
export function mayPublish(state: BranchState): boolean {
  return (
    state.remoteBranchExists === true &&
    state.destinationTip !== null &&
    state.addsToBase === true &&
    (state.aheadCount ?? 0) > 0
  );
}

/**
 * `undefined` when there is nothing to say: the remote lacks nothing. `heldBecause` is why the
 * caller did not allow a push.
 */
export function describeUnpushed(
  query: UnpushedQuery,
  state: BranchState,
  pushed: boolean,
  heldBecause: string | null = null
): SessionRemoteState | undefined {
  const published = `${query.remote}/${query.branch}`;
  const base = integrationBase(query).name;
  const { remoteBranchExists, ownCommits, addsToBase, aheadCount } = state;

  if (remoteBranchExists === false) {
    // A branch with no commit of its own has nothing that a push would publish.
    if (ownCommits === 0) return undefined;
    const rest =
      addsToBase === false
        ? `No push is needed: ${base} already has all its content.`
        : "Nothing was pushed. Before git_push, which would create it, check whether its pull " +
          "request was merged or closed.";
    return {
      pushed: false,
      message: `${published} does not exist, and this update does not create it. ${rest}`,
    };
  }
  if (remoteBranchExists === null || aheadCount === null) {
    return {
      pushed: false,
      message:
        `Whether the branch is ahead of ${published} could not be read. Nothing was pushed. ` +
        "Run session_update again; if it still cannot be read, check the pull request before any push.",
    };
  }
  if (aheadCount === 0) return undefined;
  if (pushed) {
    return {
      pushed,
      aheadCount,
      message: `Pushed ${aheadCount} commit(s) that ${published} did not have.`,
    };
  }
  if (addsToBase === false) {
    return {
      pushed,
      aheadCount,
      message:
        `${aheadCount} commit(s) are not on ${published}. ` +
        `No push is needed: ${base} already has all their content.`,
    };
  }
  const ahead = `The branch is ahead of ${published} by ${aheadCount} commit(s), which are NOT pushed`;
  if (addsToBase === null) {
    return {
      pushed,
      aheadCount,
      message:
        `${ahead}. Whether ${base} already has them could not be read: run session_update again, ` +
        "and if it still cannot, check the pull request before any push.",
    };
  }
  const why = heldBecause === null ? "" : `: ${heldBecause}`;
  return { pushed, aheadCount, message: `${ahead}${why}. git_push publishes them.` };
}
