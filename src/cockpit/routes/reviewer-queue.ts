import type express from "express";
import { z } from "zod";
import { listProjects } from "@minsky/domain/project/projects-repository";
import { isAllProjects, type ProjectScope } from "@minsky/domain/project/scope";
import type { ChecksResult } from "@minsky/domain/repository/github-pr-checks";
import {
  parseGitHubRepoRef,
  repoRefFromProjectSlug,
  sameRepoRef,
  type ChangesetRepoRef,
} from "@minsky/shared/changeset-id";
import {
  describeServerPersistenceUnavailability,
  getContextInspectorDb,
  getDefaultChangesetRepoRef,
  getReviewerQueueGraph,
  getServerChecksReader,
} from "../db-providers";
import { ALL_PROJECTS_PARAM } from "../project-scope";
import { respondIfDatabaseUnavailable } from "../db-unavailable-response";
import { buildQueryRows, WINDOW_24H_MS, type QueryRowsFn } from "../widgets/reviewer-bot-status";
import { createPassLoader } from "../reviewer-history/passes";
import {
  activity,
  headKey,
  passEvidence,
  type LoadPasses,
  type OptionalRead,
} from "../reviewer-queue/activity";
import {
  head,
  HeadChangedError,
  number,
  readOpen,
  readThreads,
  type PageBudget,
  type RequestGraph,
} from "../reviewer-queue/github";
import { earlierDeliveriesReason, makeRow } from "../reviewer-queue/rows";
import { createHistoryGate, createQueueListGate, deadline } from "./reviewer-history";

const selector = z.object({ project: z.string().min(1).max(256).optional() }).strict();
const rowSelector = selector.extend({
  repository: z
    .string()
    .max(256)
    .regex(/^[\w.-]+\/[\w.-]+$/),
  pr: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(number.max(2147483647)),
  sha: head,
});
const filters = z.union([selector, rowSelector]);

export interface QueueSources {
  projects: () => Promise<{ id: string; slug: string; repoUrl: string | null }[]>;
  defaultRepo: () => Promise<ChangesetRepoRef | null>;
  github: (repo: ChangesetRepoRef) => Promise<RequestGraph | null>;
  checks: (repo: ChangesetRepoRef) => Promise<((sha: string) => Promise<ChecksResult>) | null>;
  query: () => Promise<QueryRowsFn>;
  loadPasses?: LoadPasses;
}

class QueueUnavailable extends Error {}

export class ProjectRegistryUnavailable extends QueueUnavailable {
  constructor(description: string) {
    // The canonical description includes raw driver details after its diagnostic
    // prefix. Only project the known causes, even for an unfamiliar provider.
    const reason = description.startsWith("Persistence is not configured:")
      ? "Persistence is not configured"
      : description.startsWith("Postgres IS configured, but persistence failed to initialize:") ||
          description.startsWith("Postgres IS configured, but initialization failed AT BOOT:")
        ? "Postgres initialization failed"
        : "Check project storage";
    super(`Project registry unavailable. ${reason}.`);
  }
}

const production: QueueSources = {
  projects: async () => {
    const db = await getContextInspectorDb();
    if (!db) throw new ProjectRegistryUnavailable(await describeServerPersistenceUnavailability());
    return listProjects(db);
  },
  defaultRepo: getDefaultChangesetRepoRef,
  github: getReviewerQueueGraph,
  checks: getServerChecksReader,
  query: buildQueryRows,
  loadPasses: createPassLoader(buildQueryRows),
};

// The middleware intentionally degrades failed slug resolution to ALL. Do not perform
// credentialed reads on that fallback, or accept an arbitrary repo supplied by the browser.
async function repositories(
  project: string | undefined,
  scope: ProjectScope | undefined,
  sources: QueueSources
) {
  const explicit = project !== undefined && project !== ALL_PROJECTS_PARAM;
  // A missing database turns an explicit project into ALL in the middleware. Read
  // the registry for its safe outage diagnosis, never to widen the resolved scope.
  const rows = await sources.projects();
  if (!scope || explicit === isAllProjects(scope))
    throw new QueueUnavailable("Project unavailable");
  const selected = explicit ? rows.filter((row) => row.slug === project && row.id === scope) : rows;
  if (!selected.length) throw new QueueUnavailable("Project unavailable");
  const unique = new Map<string, ChangesetRepoRef>();
  let partial = false;
  for (const row of selected) {
    const ref =
      row.repoUrl == null ? repoRefFromProjectSlug(row.slug) : parseGitHubRepoRef(row.repoUrl);
    if (!ref || !repoRefFromProjectSlug(`${ref.owner}/${ref.repo}`)) {
      partial = true;
      continue;
    }
    unique.set(`${ref.owner}/${ref.repo}`.toLowerCase(), ref);
  }
  if (!unique.size || (explicit && (partial || selected.length !== 1))) {
    throw new QueueUnavailable("Repository unavailable");
  }
  return { repos: Array.from(unique.values()), partial };
}

// One query for each of eight repositories plus eight further pages shared between them
// cap one open page at 3,840 list queries/hour at the tracked list cadence, under GitHub's
// 5,000 points at one point per query. Never queue later pages in the background.
// Selecting a project addresses it directly.
const repositoryLimit = 8;
const furtherPageLimit = 8;
// Counted from the start of the read. A slow further page must not use up the 15-second
// window of the whole list, nor the first half of it that the pass details need.
const furtherPageMs = 5_000;

export async function readQueue(
  input: z.infer<typeof selector>,
  scope: ProjectScope | undefined,
  sources: QueueSources,
  nowMs = Date.now(),
  optional?: OptionalRead,
  start = deadline
) {
  const { repos, partial } = await repositories(input.project, scope, sources);
  const limit = start(furtherPageMs);
  const budget: PageBudget = {
    furtherPages: furtherPageLimit,
    elapsed: limit.elapsed.then(() => {
      budget.furtherPages = 0;
      return null;
    }),
  };
  const pages = await Promise.allSettled(
    repos.slice(0, repositoryLimit).map(async (repo) => {
      const request = await sources.github(repo);
      if (!request) throw new QueueUnavailable("GitHub unavailable");
      return readOpen(repo, request, budget);
    })
  );
  limit.clear();
  const available = pages.flatMap((page) => (page.status === "fulfilled" ? [page.value] : []));
  if (!available.length) throw new QueueUnavailable("Queue unavailable");
  const unavailable = new Set<string>();
  if (partial || available.length !== repos.length) unavailable.add("repositories");
  if (available.some((page) => page.partial)) unavailable.add("pull requests");
  const pulls = available.flatMap((page) => page.pulls);
  const [batch, defaultRepo] = await Promise.all([
    activity(pulls, sources.query, new Date(nowMs - WINDOW_24H_MS).toISOString(), repos),
    sources.defaultRepo(),
  ]);
  const { records } = batch;
  const keys = pulls.flatMap((item) => {
    const record = records.get(headKey(item));
    if (!record) unavailable.add(batch.unavailable ? "activity query" : "activity records");
    if (!item.complete) unavailable.add("bot reviews");
    if (!item.single || !record?.iteration) return [];
    const { owner, repo, pr, sha } = item;
    return [{ owner, repo, pr, sha, iteration: record.iteration }];
  });
  const passes = await passEvidence(keys, sources.loadPasses, "github", optional);
  if (passes.unavailable) unavailable.add("pass evidence");
  const rows = pulls.map((item) => makeRow(item, records, passes.records, defaultRepo, nowMs));
  if (rows.some((row) => row.reason === earlierDeliveriesReason)) {
    unavailable.add("earlier deliveries");
  }
  rows.sort(
    (a, b) => a.rank - b.rank || b.quietMs - a.quietMs || a.changesetId.localeCompare(b.changesetId)
  );
  return { at: new Date(nowMs).toISOString(), rows, unavailable: [...unavailable] };
}

async function readChecks(sources: QueueSources, repo: ChangesetRepoRef, sha: string) {
  try {
    const reader = await sources.checks(repo);
    if (!reader) return null;
    const checks = await reader(sha);
    const { total, passed, failed, pending } = checks.summary;
    return {
      total,
      passed,
      failed,
      pending,
      incomplete: Boolean(
        checks.checkRunsIncomplete ||
          checks.workflowRunsUnreadable ||
          checks.legacyStatusesUnreadable ||
          checks.timedOut
      ),
    };
  } catch {
    // intentional-swallow: CI is independent of thread activity, and errors may include private URLs.
    return null;
  }
}

export async function readQueueDetail(
  input: z.infer<typeof rowSelector>,
  scope: ProjectScope | undefined,
  sources: QueueSources,
  nowMs = Date.now()
) {
  const { repos } = await repositories(input.project, scope, sources);
  const requested = repoRefFromProjectSlug(input.repository);
  const repo = repos.find((r) => sameRepoRef(r, requested));
  if (!repo) throw new QueueUnavailable("Repository unavailable");
  // Bind the requested SHA to the open pull before reading its checks.
  const threads = await detailThreads(sources, repo, input.pr, input.sha);
  const ci = await readChecks(sources, repo, input.sha);
  return { at: new Date(nowMs).toISOString(), sha: input.sha, threads, ci };
}

async function detailThreads(
  sources: QueueSources,
  repo: ChangesetRepoRef,
  pr: number,
  sha: string
) {
  try {
    const request = await sources.github(repo);
    if (!request) throw new QueueUnavailable("GitHub unavailable");
    return await readThreads({ ...repo, pr, sha }, request);
  } catch (error) {
    if (error instanceof HeadChangedError || error instanceof QueueUnavailable) throw error;
    throw new QueueUnavailable("GitHub unavailable", { cause: error });
  }
}

export type ReviewerQueueSnapshot = Awaited<ReturnType<typeof readQueue>>;
export type ReviewerQueueDetail = Awaited<ReturnType<typeof readQueueDetail>>;

// Separate slots so a manual detail request cannot displace the regular list read.
const listGate = createQueueListGate();
const detailGate = createHistoryGate();

export function mountReviewerQueueRoutes(
  app: express.Express,
  sources = production,
  clock: () => number = Date.now,
  runList = listGate
) {
  app.get("/api/reviewer/queue", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const parsed = filters.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid reviewer queue filters" });
      return;
    }
    const input = parsed.data;
    try {
      const result =
        "repository" in input
          ? await detailGate(() => readQueueDetail(input, req.projectScope, sources, clock()))
          : await runList((optional) =>
              readQueue(input, req.projectScope, sources, clock(), optional)
            );
      if (!result) {
        res.status(503).json({ error: "Reviewer queue busy or timed out" });
        return;
      }
      res.json(result);
    } catch (error) {
      if (error instanceof HeadChangedError) {
        res.status(409).json({ error: "Head changed. Refresh the queue." });
        return;
      }
      // Never return provider diagnostics, delivery contents or private credentials.
      if (error instanceof QueueUnavailable) {
        res.status(503).json({ error: error.message });
        return;
      }
      if (
        await respondIfDatabaseUnavailable(res, error, "reviewer-queue", {
          describeUnavailability: async () => "The project database connection failed.",
        })
      )
        return;
      res.status(500).json({ error: "Reviewer queue error" });
    }
  });
}
