/**
 * Find a task's pull request WITHOUT a session record (mt#5438).
 *
 * `session pr get` and `session pr list` used to reach a pull request through
 * exactly one route: the task's session record. Post-merge cleanup removes that
 * record (and the forge deletes the task branch), so the question "what is the
 * PR for this task, and did it merge" stopped being answerable at the moment it
 * is most often asked.
 *
 * Two things survive the cleanup, and this module reads them in order:
 *
 * 1. **The event record.** `changeset.created` is emitted when the PR is
 *    opened and `pr.merged` when it merges, each with the task id and a
 *    `prNumber`. That number is the key; the PR itself is always fetched LIVE
 *    from the forge, so nothing stale in an event payload reaches the caller.
 * 2. **The head branch.** `task/<id>` is the canonical PR head, and the forge
 *    keeps the branch NAME on a pull request after the branch itself is
 *    deleted. This route covers a PR whose events were never written, and one
 *    opened before `changeset.created` existed.
 *
 * System events are best-effort — an emit that failed leaves no row — so an
 * absent event is not proof that no PR exists. That is why route 2 runs
 * whenever route 1 does not produce a PR, rather than only when the event
 * record is unreadable.
 *
 * The decision is {@link findTaskPullRequestWithoutSession}. It takes its IO as
 * arguments (ADR-036), so the tests exercise the routing with no database and
 * no forge.
 */

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "../../errors/index";
import { listEvents } from "../../events/query";
import { taskIdSchema } from "../../schemas/common";
import { taskIdToBranchName } from "../../tasks/task-id";
import { createTimeoutFetch } from "../../github/octokit-timeout";

/** A pull request as read live from the forge, reduced to what the PR reads return. */
export interface TaskPullRequestSnapshot {
  number: number;
  title: string;
  /** `merged` when the forge reports a merge time; otherwise the forge's own state. */
  status: string;
  url?: string;
  /** Head branch name, as the forge recorded it (it outlives the branch). */
  branch?: string;
  createdAt?: string;
  updatedAt?: string;
  description?: string | null;
  author?: string;
}

/** The two live forge reads the lookup needs. */
export interface TaskPrForgeLookup {
  /** Fetch one PR by number. `null` means the forge has no such PR. */
  fetchPullRequest: (prNumber: number) => Promise<TaskPullRequestSnapshot | null>;
  /** Find a PR in ANY state whose head branch is `branch`. `null` means none. */
  findPullRequestByBranch: (branch: string) => Promise<TaskPullRequestSnapshot | null>;
}

export interface TaskPullRequestLookupDeps extends TaskPrForgeLookup {
  /**
   * The PR number the event record holds for this task, if any. Optional
   * because reading events needs a database handle, which only some callers
   * have; without it the lookup goes straight to the head branch and says so.
   */
  findRecordedPrNumber?: (taskId: string) => Promise<number | undefined>;
}

export type TaskPullRequestLookupResult =
  | {
      found: true;
      pullRequest: TaskPullRequestSnapshot;
      /** Which route produced the PR. */
      via: "event-record" | "head-branch";
    }
  | {
      found: false;
      /**
       * One plain line per place that was checked and what it said. Goes into
       * the not-found error so the caller can tell "there is no PR" from "I
       * could not find out".
       */
      checked: string[];
    };

/**
 * Decide which pull request belongs to `taskId` when no session record does.
 *
 * Never throws: every failure of a route becomes a line in `checked`, because a
 * route that could not run is a different finding from a route that ran and
 * found nothing, and collapsing them would hide which one happened.
 */
export async function findTaskPullRequestWithoutSession(
  taskId: string,
  deps: TaskPullRequestLookupDeps
): Promise<TaskPullRequestLookupResult> {
  const checked: string[] = [];

  let recorded: number | undefined;
  if (!deps.findRecordedPrNumber) {
    checked.push("event record: not readable from this caller");
  } else {
    try {
      recorded = await deps.findRecordedPrNumber(taskId);
      if (recorded === undefined) {
        checked.push("event record: no pull request recorded for this task");
      }
    } catch (error) {
      checked.push(`event record: could not be read (${getErrorMessage(error)})`);
    }
  }

  if (recorded !== undefined) {
    try {
      const pullRequest = await deps.fetchPullRequest(recorded);
      if (pullRequest) {
        return { found: true, pullRequest, via: "event-record" };
      }
      checked.push(`forge: pull request #${recorded} from the event record does not exist`);
    } catch (error) {
      checked.push(
        `forge: pull request #${recorded} could not be fetched (${getErrorMessage(error)})`
      );
    }
  }

  const branch = taskIdToBranchName(taskId);
  try {
    const pullRequest = await deps.findPullRequestByBranch(branch);
    if (pullRequest) {
      return { found: true, pullRequest, via: "head-branch" };
    }
    checked.push(`forge: no pull request with head branch ${branch}`);
  } catch (error) {
    checked.push(`forge: head branch ${branch} could not be looked up (${getErrorMessage(error)})`);
  }

  return { found: false, checked };
}

// ---------------------------------------------------------------------------
// Event record
// ---------------------------------------------------------------------------

/** The two event types that carry a task's PR number. */
const PR_NUMBER_EVENT_TYPES = ["pr.merged", "changeset.created"] as const;

/**
 * Pick the PR number from a task's events: the NEWEST `pr.merged` or
 * `changeset.created` event whose payload carries a usable `prNumber`.
 *
 * Newest wins because a task can have more than one PR over its life (one
 * closed and replaced), and the latest event names the one that matters now.
 * An event with a missing or malformed number is skipped rather than trusted.
 *
 * Pure, so the selection is tested without a database.
 */
export function pickRecordedPrNumber(
  events: ReadonlyArray<{ eventType: string; payload: Record<string, unknown>; createdAt: string }>
): number | undefined {
  let best: { prNumber: number; at: number } | undefined;
  for (const event of events) {
    if (!(PR_NUMBER_EVENT_TYPES as readonly string[]).includes(event.eventType)) continue;
    const prNumber = event.payload["prNumber"];
    if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) continue;
    const at = Date.parse(event.createdAt);
    if (Number.isNaN(at)) continue;
    if (!best || at > best.at) {
      best = { prNumber, at };
    }
  }
  return best?.prNumber;
}

/**
 * Read the PR number the event record holds for `taskId`.
 *
 * A few rows of each type rather than one, so a newest row with a malformed
 * payload does not hide a usable older one.
 */
export async function findRecordedPrNumberForTask(
  db: PostgresJsDatabase,
  taskId: string
): Promise<number | undefined> {
  const perType = await Promise.all(
    PR_NUMBER_EVENT_TYPES.map((eventType) =>
      listEvents(db, { relatedTaskId: taskId, eventType, limit: 5 })
    )
  );
  return pickRecordedPrNumber(perType.flat());
}

// ---------------------------------------------------------------------------
// Forge (GitHub)
// ---------------------------------------------------------------------------

/** The fields of a GitHub pull request payload this module reads. */
interface GitHubPullPayload {
  number: number;
  html_url: string;
  state: string;
  title: string;
  body?: string | null;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  head: { ref: string };
  user: { login: string } | null;
}

/** Map a GitHub pull request payload to the snapshot the PR reads return. Pure. */
export function toTaskPullRequestSnapshot(pr: GitHubPullPayload): TaskPullRequestSnapshot {
  return {
    number: pr.number,
    title: pr.title,
    status: pr.merged_at ? "merged" : pr.state,
    url: pr.html_url,
    branch: pr.head.ref,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    description: pr.body ?? null,
    author: pr.user?.login,
  };
}

/**
 * Build the live GitHub reads for the repository a session-free PR read is
 * about: the explicit `repo` when given, otherwise the project's configured
 * repository — the same resolution the changeset commands use.
 *
 * @throws when the repository is not on GitHub or no GitHub token is configured
 */
export async function createGithubTaskPrForgeLookup(options: {
  repo?: string;
}): Promise<TaskPrForgeLookup> {
  const { getRepositoryBackendFromConfig, resolveRepositoryAndBackend, extractGitHubInfoFromUrl } =
    await import("../repository-backend-detection");
  const { repoUrl } = options.repo
    ? await resolveRepositoryAndBackend({ repoParam: options.repo })
    : await getRepositoryBackendFromConfig();

  const githubInfo = extractGitHubInfoFromUrl(repoUrl);
  if (!githubInfo) {
    throw new Error(`repository is not on GitHub: ${repoUrl}`);
  }
  const { owner, repo } = githubInfo;

  const { getConfiguration } = await import("../../configuration/index");
  const githubToken = getConfiguration().github.token;
  if (!githubToken) {
    throw new Error("no GitHub token is configured");
  }

  const { Octokit } = await import("@octokit/rest");
  // Bound every request (see octokit-timeout.ts).
  const octokit = new Octokit({ auth: githubToken, request: { fetch: createTimeoutFetch() } });

  return {
    fetchPullRequest: async (prNumber) => {
      try {
        const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
        return toTaskPullRequestSnapshot(data);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    },
    findPullRequestByBranch: async (branch) => {
      const { data } = await octokit.rest.pulls.list({
        owner,
        repo,
        head: `${owner}:${branch}`,
        state: "all",
        per_page: 100,
      });
      // The head filter is the forge's; the equality check is ours, so a
      // filter that matched loosely can never hand back another branch's PR.
      const matches = data.filter((pr) => pr.head.ref === branch);
      matches.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      const [newest] = matches;
      return newest ? toTaskPullRequestSnapshot(newest) : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Entry point shared by the two PR reads
// ---------------------------------------------------------------------------

/** Seams the PR read subcommands accept for the session-free lookup. */
export interface SessionFreePrLookupDeps {
  /** See {@link TaskPullRequestLookupDeps.findRecordedPrNumber}. */
  findRecordedPrNumber?: (taskId: string) => Promise<number | undefined>;
  /** Defaults to {@link createGithubTaskPrForgeLookup}. */
  createTaskPrForgeLookup?: (options: { repo?: string }) => Promise<TaskPrForgeLookup>;
}

/**
 * Look up the pull request for `params.task` with no session record.
 *
 * Returns the validated task id alongside the result so both callers report
 * the id that was looked up.
 */
export async function lookUpTaskPullRequestWithoutSession(
  params: { task: string; repo?: string },
  deps: SessionFreePrLookupDeps
): Promise<{ taskId: string; result: TaskPullRequestLookupResult }> {
  const taskId = taskIdSchema.parse(params.task);
  const createForge = deps.createTaskPrForgeLookup ?? createGithubTaskPrForgeLookup;

  let forge: TaskPrForgeLookup;
  try {
    forge = await createForge({ repo: params.repo });
  } catch (error) {
    // No forge client at all. Keep going: the decision function reports each
    // forge read as failed, with this reason, instead of one opaque throw.
    log.debug("session-free PR lookup: forge client unavailable", {
      taskId,
      error: getLoggableErrorSummary(error),
    });
    const unavailable = async (): Promise<never> => {
      throw error;
    };
    forge = { fetchPullRequest: unavailable, findPullRequestByBranch: unavailable };
  }

  const result = await findTaskPullRequestWithoutSession(taskId, {
    ...forge,
    findRecordedPrNumber: deps.findRecordedPrNumber,
  });
  return { taskId, result };
}

/**
 * The not-found message both PR reads use when no route produced a PR.
 *
 * One line on purpose: the CLI error handler prints only the first line of an
 * error message, so anything after a newline would be invisible there.
 */
export function describeSessionFreeLookupMiss(taskId: string, checked: string[]): string {
  return (
    `No pull request found for task ${taskId}. It has no session record, so these were ` +
    `checked instead: ${checked.join("; ")}`
  );
}
