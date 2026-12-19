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
 * A PR NUMBER is only meaningful inside one repository. The event record is
 * keyed by task, not by repository, and the forge read goes to whichever
 * repository the caller selected. So a recorded number is never accepted on
 * its own: see {@link findTaskPullRequestWithoutSession} for the ownership
 * check that stops repository B's unrelated PR #42 being returned for a task
 * whose PR #42 lives in repository A.
 *
 * The decision takes its IO as arguments (ADR-036), so the tests exercise the
 * routing with no database and no forge.
 */

import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "../../errors/index";
import { taskIdSchema } from "../../schemas/common";
import { systemEventsTable } from "../../storage/schemas/system-events-schema";
import { taskIdToBranchName } from "../../tasks/task-id";
import { createTimeoutFetch } from "../../github/octokit-timeout";
import { displayTaskId, toSingleLine } from "../session-context-resolver";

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

/** What the event record holds about a task's pull request. */
export interface RecordedTaskPullRequest {
  prNumber: number;
  /**
   * The PR's URL, when the event carried one (`pr.merged` does,
   * `changeset.created` does not). It is read ONLY for the forge host, the
   * repository and the PR number it names, never followed and never returned
   * to the caller.
   */
  prUrl?: string;
}

/** The two live forge reads the lookup needs. */
export interface TaskPrForgeLookup {
  /**
   * The forge host these reads go to, for example `github.com`. Optional so a
   * test double can omit it; the production client always sets it.
   */
  host?: string;
  /**
   * The repository these reads go to, as `owner/name`. Optional so a test
   * double can omit it; the production client always sets it.
   */
  repository?: string;
  /** Fetch one PR by number. `null` means the forge has no such PR. */
  fetchPullRequest: (prNumber: number) => Promise<TaskPullRequestSnapshot | null>;
  /** Find a PR in ANY state whose head branch is `branch`. `null` means none. */
  findPullRequestByBranch: (branch: string) => Promise<TaskPullRequestSnapshot | null>;
}

export interface TaskPullRequestLookupDeps extends TaskPrForgeLookup {
  /**
   * What the event record holds for this task, if anything. Optional because
   * reading events needs a database handle, which only some callers have;
   * without it the lookup goes straight to the head branch and says so.
   */
  findRecordedPr?: (taskId: string) => Promise<RecordedTaskPullRequest | undefined>;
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

/** Everything a pull request URL names: which forge, which repository, which PR. */
export interface PullRequestUrlIdentity {
  /** Lower-case host, with its port when the URL gives a non-default one. */
  host: string;
  /** Lower-case `owner/name`. */
  repository: string;
  prNumber: number;
}

/**
 * What a pull request URL names, or `undefined` when it is not an http(s) URL
 * shaped like `<host>/<owner>/<name>/pull/<number>`. Pure.
 *
 * All three parts are returned because all three are needed before the URL can
 * vouch for a recorded PR number: the same `owner/name` exists on more than
 * one forge, and a URL for PR 7 says nothing about PR 9.
 */
export function parsePullRequestUrl(prUrl: string | undefined): PullRequestUrlIdentity | undefined {
  if (!prUrl) return undefined;
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const [owner, name, kind, number] = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0);
  if (!owner || !name || kind !== "pull" || !number || !/^[0-9]+$/.test(number)) return undefined;
  const prNumber = Number(number);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  return { host: url.host.toLowerCase(), repository: `${owner}/${name}`.toLowerCase(), prNumber };
}

/**
 * Decide which pull request belongs to `taskId` when no session record does.
 *
 * **Ownership of a recorded number.** A number from the event record is used
 * only when something ties it to the repository being read. The event's PR URL
 * counts as that tie only when it names the recorded number itself; a URL for
 * a different PR is ignored as evidence. With a URL that does name the number:
 *
 * - it names the SAME forge host and the SAME repository the forge reads go
 *   to: the number is fetched and accepted;
 * - it names a DIFFERENT host or repository: the number is not fetched at all.
 *
 * In every other case (no URL, a URL for another PR number, or a forge that
 * does not say which host and repository it reads) the number is fetched, and
 * accepted only if that PR's head branch is this task's branch.
 *
 * In every rejected case the lookup falls through to the head-branch route,
 * which is keyed by the task itself.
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
  const branch = taskIdToBranchName(taskId);

  let recorded: RecordedTaskPullRequest | undefined;
  if (!deps.findRecordedPr) {
    checked.push("event record: not readable from this caller");
  } else {
    try {
      recorded = await deps.findRecordedPr(taskId);
      if (recorded === undefined) {
        checked.push("event record: no pull request recorded for this task");
      }
    } catch (error) {
      checked.push(`event record: could not be read (${getErrorMessage(error)})`);
    }
  }

  if (recorded !== undefined) {
    const named = parsePullRequestUrl(recorded.prUrl);
    const forgeHost = deps.host?.toLowerCase();
    const forgeRepository = deps.repository?.toLowerCase();

    // The URL vouches for the recorded number only when it names that number.
    let vouching: PullRequestUrlIdentity | undefined;
    if (named !== undefined && named.prNumber === recorded.prNumber) {
      vouching = named;
    } else if (named !== undefined) {
      checked.push(
        `event record: its URL names pull request #${named.prNumber} but its number is ` +
          `#${recorded.prNumber}, so the URL is not taken as proof of the repository`
      );
    }

    // Known only when BOTH sides give a host and a repository.
    const sameRepository =
      vouching !== undefined && forgeHost !== undefined && forgeRepository !== undefined
        ? vouching.host === forgeHost && vouching.repository === forgeRepository
        : undefined;

    if (vouching !== undefined && sameRepository === false) {
      checked.push(
        `event record: pull request #${recorded.prNumber} is recorded for ` +
          `${vouching.host}/${vouching.repository}, not ${forgeHost}/${forgeRepository}`
      );
    } else {
      try {
        const pullRequest = await deps.fetchPullRequest(recorded.prNumber);
        if (!pullRequest) {
          checked.push(
            `forge: pull request #${recorded.prNumber} from the event record does not exist`
          );
        } else if (sameRepository === true || pullRequest.branch === branch) {
          return { found: true, pullRequest, via: "event-record" };
        } else {
          checked.push(
            `forge: pull request #${recorded.prNumber} from the event record is not on head ` +
              `branch ${branch}, and the event does not tie it to this repository, so it is ` +
              `not taken as this task's`
          );
        }
      } catch (error) {
        checked.push(
          `forge: pull request #${recorded.prNumber} could not be fetched (${getErrorMessage(error)})`
        );
      }
    }
  }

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
export const PR_NUMBER_EVENT_TYPES = ["pr.merged", "changeset.created"] as const;
export type PrNumberEventType = (typeof PR_NUMBER_EVENT_TYPES)[number];

/** The event fields the selection reads. */
export interface PrNumberEvent {
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** A recorded PR together with when its event was written. */
interface DatedRecordedPr extends RecordedTaskPullRequest {
  at: number;
}

/** The usable PR an event names, or `undefined` when it names none. Pure. */
function usableRecordedPr(event: PrNumberEvent): DatedRecordedPr | undefined {
  if (!(PR_NUMBER_EVENT_TYPES as readonly string[]).includes(event.eventType)) return undefined;
  const prNumber = event.payload["prNumber"];
  if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
    return undefined;
  }
  const at = Date.parse(event.createdAt);
  if (Number.isNaN(at)) return undefined;
  const prUrl = event.payload["prUrl"];
  return { prNumber, at, ...(typeof prUrl === "string" && prUrl ? { prUrl } : {}) };
}

function newestOf(
  candidates: ReadonlyArray<DatedRecordedPr | undefined>
): DatedRecordedPr | undefined {
  let best: DatedRecordedPr | undefined;
  for (const candidate of candidates) {
    if (candidate && (!best || candidate.at > best.at)) best = candidate;
  }
  return best;
}

/**
 * Pick the recorded PR from a set of a task's events: the NEWEST `pr.merged`
 * or `changeset.created` event whose payload carries a usable `prNumber`.
 *
 * Newest wins because a task can have more than one PR over its life (one
 * closed and replaced), and the latest event names the one that matters now.
 * An event with a missing or malformed number is skipped rather than trusted.
 *
 * Pure, so the selection is tested without a database.
 */
export function pickRecordedPr(
  events: ReadonlyArray<PrNumberEvent>
): RecordedTaskPullRequest | undefined {
  const best = newestOf(events.map(usableRecordedPr));
  if (!best) return undefined;
  return { prNumber: best.prNumber, ...(best.prUrl ? { prUrl: best.prUrl } : {}) };
}

/** Rows asked for per page of events. */
export const RECORDED_PR_PAGE_SIZE = 50;
/**
 * Pages read per event type before the walk refuses to go on. Reaching it is
 * reported as an error, never read as "no pull request recorded".
 */
export const RECORDED_PR_MAX_PAGES = 200;

/**
 * Where a page ended: the position of its LAST row in the walk's order, which
 * is `(created_at, id)` descending. The next page holds only rows strictly
 * after this position, so a run of rows sharing one timestamp is walked
 * through row by row instead of being returned again.
 *
 * `createdAt` is the database's own text for the timestamp, at full precision.
 * It is a position to hand back to the reader, not a value to parse.
 */
export interface PrNumberEventCursor {
  createdAt: string;
  id: string;
}

/** One page of events, newest first, and where it ended. */
export interface PrNumberEventPage {
  events: PrNumberEvent[];
  /** Position of the last row. Absent when the page is empty. */
  next?: PrNumberEventCursor;
}

/**
 * One page of a task's events of one type, NEWEST FIRST, holding only rows
 * strictly after `after` in the walk's order (from the newest row when `after`
 * is omitted).
 */
export type PrNumberEventPageReader = (
  eventType: PrNumberEventType,
  after: PrNumberEventCursor | undefined
) => Promise<PrNumberEventPage>;

/**
 * Find the newest USABLE recorded PR, reading pages until one turns up.
 *
 * The usability test runs on every row before any row is discarded. The first
 * version asked for the five newest rows of each type and filtered afterwards,
 * so five newer rows with an unusable payload hid a valid sixth: the limit was
 * applied before the predicate. Here a page that holds no usable row leads to
 * the next, older page.
 *
 * The second version paged by timestamp alone, with an inclusive bound. A full
 * page of rows sharing one timestamp then came back unchanged, and the walk
 * stopped there without ever reaching an older valid row. The cursor is now the
 * pair `(created_at, id)`, which is unique per row, so every page starts
 * strictly after the last row of the one before and the walk always advances.
 *
 * The walk ends when a page comes back short. It has two guards that should
 * never fire against the real query, and both THROW rather than return
 * `undefined`, so a walk that could not finish is reported as an unreadable
 * event record and not mistaken for "no pull request recorded": a page that
 * ends where the previous one did, and more than `maxPages` pages.
 *
 * The page reader is injected, so this is tested without a database.
 */
export async function selectRecordedPr(
  readPage: PrNumberEventPageReader,
  options: { pageSize?: number; maxPages?: number } = {}
): Promise<RecordedTaskPullRequest | undefined> {
  const pageSize = options.pageSize ?? RECORDED_PR_PAGE_SIZE;
  const maxPages = options.maxPages ?? RECORDED_PR_MAX_PAGES;

  const newestUsableOfType = async (
    eventType: PrNumberEventType
  ): Promise<DatedRecordedPr | undefined> => {
    let after: PrNumberEventCursor | undefined;
    for (let page = 0; page < maxPages; page++) {
      const { events, next } = await readPage(eventType, after);
      // Pages arrive newest first, so the first page with a usable row holds
      // the newest usable row there is.
      const usable = newestOf(events.map(usableRecordedPr));
      if (usable) return usable;
      if (events.length < pageSize || !next) return undefined;
      if (after && next.createdAt === after.createdAt && next.id === after.id) {
        throw new Error(`paging through ${eventType} events made no progress`);
      }
      after = next;
    }
    throw new Error(
      `more than ${maxPages * pageSize} ${eventType} events for this task; stopped reading`
    );
  };

  const best = newestOf(await Promise.all(PR_NUMBER_EVENT_TYPES.map(newestUsableOfType)));
  if (!best) return undefined;
  return { prNumber: best.prNumber, ...(best.prUrl ? { prUrl: best.prUrl } : {}) };
}

/**
 * The WHERE conditions for one page of a task's events of one type.
 *
 * The cursor condition is a row comparison on `(created_at, id)`, the same pair
 * the page is ordered by, so "strictly after the last row" means the same thing
 * to the filter and to the ordering. The timestamp travels as the text the
 * database produced, cast back, because a JavaScript `Date` keeps milliseconds
 * and the column keeps microseconds: a truncated bound would skip rows.
 *
 * Exported so the SQL can be checked without a database.
 */
export function buildPrNumberEventPageConditions(
  taskId: string,
  eventType: PrNumberEventType,
  after: PrNumberEventCursor | undefined
): SQL[] {
  const conditions: SQL[] = [
    eq(systemEventsTable.relatedTaskId, taskId),
    eq(systemEventsTable.eventType, eventType),
  ];
  if (after) {
    conditions.push(
      sql`(${systemEventsTable.createdAt}, ${systemEventsTable.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`
    );
  }
  return conditions;
}

/** Read one page of a task's events of one type, newest first. */
export async function readPrNumberEventPage(
  db: PostgresJsDatabase,
  taskId: string,
  eventType: PrNumberEventType,
  after: PrNumberEventCursor | undefined,
  pageSize: number = RECORDED_PR_PAGE_SIZE
): Promise<PrNumberEventPage> {
  const rows = await db
    .select({
      id: systemEventsTable.id,
      eventType: systemEventsTable.eventType,
      payload: systemEventsTable.payload,
      createdAt: systemEventsTable.createdAt,
      position: sql<string>`${systemEventsTable.createdAt}::text`,
    })
    .from(systemEventsTable)
    .where(and(...buildPrNumberEventPageConditions(taskId, eventType, after)))
    .orderBy(desc(systemEventsTable.createdAt), desc(systemEventsTable.id))
    .limit(pageSize);

  const last = rows[rows.length - 1];
  return {
    events: rows.map((row) => ({
      eventType: row.eventType,
      payload: (row.payload ?? {}) as Record<string, unknown>,
      createdAt: row.createdAt.toISOString(),
    })),
    ...(last ? { next: { createdAt: last.position, id: last.id } } : {}),
  };
}

/** Read what the event record holds for `taskId`. */
export async function findRecordedPrForTask(
  db: PostgresJsDatabase,
  taskId: string
): Promise<RecordedTaskPullRequest | undefined> {
  return selectRecordedPr((eventType, after) =>
    readPrNumberEventPage(db, taskId, eventType, after)
  );
}

// ---------------------------------------------------------------------------
// Forge (GitHub)
// ---------------------------------------------------------------------------

/**
 * The host the client built below reads from. It is a constant, not derived
 * from the repository URL: the URL parser accepts only github.com remotes, and
 * the client is created with no base URL, so its requests go to github.com
 * whatever else is configured.
 */
export const GITHUB_HOST = "github.com";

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
    host: GITHUB_HOST,
    repository: `${owner}/${repo}`,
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
  /** See {@link TaskPullRequestLookupDeps.findRecordedPr}. */
  findRecordedPr?: (taskId: string) => Promise<RecordedTaskPullRequest | undefined>;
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
    findRecordedPr: deps.findRecordedPr,
  });
  return { taskId, result };
}

/** The longest a single checked-route line is allowed to be in the error text. */
export const MAX_CHECKED_LINE_LENGTH = 160;

/**
 * The not-found message both PR reads use when no route produced a PR.
 *
 * One line on purpose: the CLI error handler prints only the first line of an
 * error message, so anything after a newline would be invisible there. The
 * checked lines carry raw exception text from the database and the forge, which
 * can itself be multi-line or very long, so each one is flattened and bounded
 * here, at the user-facing boundary. So is the task id, which is caller input.
 */
export function describeSessionFreeLookupMiss(taskId: string, checked: string[]): string {
  const lines = checked.map((line) => toSingleLine(line, MAX_CHECKED_LINE_LENGTH));
  return (
    `No pull request found for task ${displayTaskId(taskId)}. It has no session record, so ` +
    `these were checked instead: ${lines.join("; ")}`
  );
}
