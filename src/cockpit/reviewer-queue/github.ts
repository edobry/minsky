import { z } from "zod";
import {
  hasCurrentReviewerApproval,
  type ReviewVerdictFields,
  isDecisionBearing,
  MINSKY_REVIEWER_LOGIN,
  MINSKY_REVIEWER_USER_ID,
  pickLatestSubmitted,
  reviewedHeadFromBody,
} from "@minsky/domain/repository/review-verdict";
import { repoRefFromProjectSlug, type ChangesetRepoRef } from "@minsky/shared/changeset-id";

export type RequestGraph = (
  document: string,
  variables: Record<string, unknown>
) => Promise<unknown>;
export const head = z.string().regex(/^[a-f0-9]{40}$/);
export const number = z.number().int().positive();
export type Head = ChangesetRepoRef & { pr: number; sha: string };

const actorFields = "author { __typename login ... on Bot { databaseId } }";
const actor = z
  .object({
    __typename: z.string(),
    login: z.string(),
    databaseId: number.nullish(),
  })
  .nullable();

const review = z.object({
  author: actor,
  state: z.string(),
  body: z.string(),
  submittedAt: z.string().nullable(),
  commit: z.object({ oid: head }).nullable(),
  url: z.string(),
});

const pull = z.object({
  number,
  title: z.string(),
  headRefName: z.string(),
  headRefOid: head,
  isDraft: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  reviews: z.unknown(),
});

const reviewPage = z.object({
  pageInfo: z.object({ hasPreviousPage: z.boolean() }),
  nodes: z.array(review.nullable()),
});

const list = z.object({
  repository: z.object({
    nameWithOwner: z.string(),
    pullRequests: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
      nodes: z.array(z.unknown()),
    }),
  }),
});

// Never infer an empty queue or a standing decision from a clipped connection. Request the
// original review body solely to validate its head marker. Creation order keeps the cursor
// stable: a PR updated between two pages would move ahead of an update-time cursor.
const openPulls = `query ReviewerQueue($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    pullRequests(
      states: [OPEN], first: 50, after: $after, orderBy: {field: CREATED_AT, direction: DESC}
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title headRefName headRefOid isDraft createdAt updatedAt
        reviews(last: 20) {
          pageInfo { hasPreviousPage }
          nodes { ${actorFields} state body submittedAt commit { oid } url }
        }
      }
    }
  }
}`;

function repoMatches(repo: ChangesetRepoRef, actual: string) {
  return `${repo.owner}/${repo.repo}`.toLowerCase() === actual.toLowerCase();
}

function botIdentity(author: z.infer<typeof actor>) {
  if (!author) return "unknown";
  const bot = author.__typename === "Bot";
  const raw = author.login.toLowerCase();
  // GraphQL Bot.login can be the bare app name. Only Bot actors get the REST suffix.
  const login = bot && !raw.endsWith("[bot]") ? `${raw}[bot]` : raw;
  const nameMatches = login === MINSKY_REVIEWER_LOGIN;
  const idMatches = author.databaseId === MINSKY_REVIEWER_USER_ID;
  if (bot && nameMatches && idMatches) return "bot";
  if (nameMatches || idMatches || (bot && !author.databaseId)) return "unknown";
  return "other";
}

function linkFor(pr: Head, href: string) {
  const base = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.pr}`.toLowerCase();
  return href.toLowerCase().startsWith(`${base}#`) ||
    href.toLowerCase().startsWith(`${base}/files#`)
    ? href
    : null;
}

// The same bot posts non-review COMMENTs on empty output and sanitizer failure.
// The latter can carry the normal attribution header. Match the start of the body
// after that header, never a quotation in substantive findings or self-review.
function isFailureNotice(body: string): boolean {
  let text = body.replaceAll("\r\n", "\n");
  if (reviewedHeadFromBody(text)) text = text.slice(text.indexOf("\n") + 1);
  const divider = "\n\n---\n\n";
  if (
    text.startsWith("**Independent adversarial review (Chinese-wall)**\n") &&
    text.includes(divider)
  ) {
    text = text.slice(text.indexOf(divider) + divider.length);
  }
  return (
    text.startsWith("⚠️ **Automated review skipped**") ||
    text.startsWith("**reviewer-service error: chain-of-thought leakage detected**")
  );
}

const headPrefix = "<!-- minsky-reviewed-head:";
const unknown = {
  noticeAt: null,
  noticeUrl: null,
  reviewed: null,
  reviewUrl: null,
  postedAt: null,
  verdict: null,
  complete: false,
  single: false,
};

interface SubmittedReview {
  body: string;
  user: { login: string; id: number };
  commit_id: string | null;
  state: string;
  submitted_at: string;
  url: string | null;
}

const bySubmission: ReviewVerdictFields<SubmittedReview> = {
  reviewerLogin: (entry) => entry.user.login,
  state: (entry) => entry.state,
  submittedAt: (entry) => entry.submitted_at,
};

function standing(key: Head, raw: unknown) {
  const parsed = reviewPage.safeParse(raw);
  if (!parsed.success || parsed.data.pageInfo.hasPreviousPage) return unknown;
  const reviews = parsed.data;
  const verified: SubmittedReview[] = [];
  let noticeAt: string | null = null;
  let noticeUrl: string | null = null;
  for (const entry of reviews.nodes) {
    if (!entry) return unknown;
    const identity = botIdentity(entry.author);
    if (identity === "unknown") return unknown;
    if (identity === "other" || entry.state === "PENDING") continue;
    if (
      (!isDecisionBearing(entry.state) && entry.state !== "COMMENTED") ||
      !entry.submittedAt ||
      !Number.isFinite(Date.parse(entry.submittedAt))
    )
      return unknown;
    if (entry.state === "COMMENTED" && isFailureNotice(entry.body)) {
      if (
        reviewedHeadFromBody(entry.body) === key.sha &&
        entry.body.lastIndexOf(headPrefix) === 0 &&
        entry.commit?.oid === key.sha &&
        (!noticeAt || Date.parse(entry.submittedAt) > Date.parse(noticeAt))
      ) {
        noticeAt = entry.submittedAt;
        noticeUrl = linkFor(key, entry.url);
      }
      continue;
    }
    verified.push({
      body: entry.body,
      user: { login: MINSKY_REVIEWER_LOGIN, id: MINSKY_REVIEWER_USER_ID },
      commit_id: entry.commit?.oid ?? null,
      state: entry.state,
      submitted_at: entry.submittedAt,
      url: linkFor(key, entry.url),
    });
  }
  const decisions = verified.filter((entry) => isDecisionBearing(entry.state));
  const decision = pickLatestSubmitted(decisions, bySubmission);
  const newest = pickLatestSubmitted(verified, bySubmission);
  // A substantive comment can establish delivery on a new head. A same-head
  // comment cannot dismiss a decision or manufacture an approval.
  const freshComment =
    newest?.state === "COMMENTED" &&
    reviewedHeadFromBody(newest.body) === key.sha &&
    newest.commit_id === key.sha &&
    decision &&
    Date.parse(newest.submitted_at) > Date.parse(decision.submitted_at) &&
    reviewedHeadFromBody(decision.body) !== key.sha;
  const candidates = decision && !freshComment ? decisions : verified;
  const latest = decision && !freshComment ? decision : newest;
  if (!latest) return { ...unknown, noticeAt, noticeUrl, complete: true };
  const sameTime = candidates.filter(
    (entry) => Date.parse(entry.submitted_at) === Date.parse(latest.submitted_at)
  );
  const reviewed = reviewedHeadFromBody(latest.body);
  if (
    sameTime.length !== 1 ||
    !reviewed ||
    !latest.url ||
    latest.body.lastIndexOf(headPrefix) !== 0 ||
    latest.state === "DISMISSED"
  )
    return unknown;
  const current = reviewed === key.sha && latest.commit_id === key.sha;
  if (reviewed === key.sha && !current) return unknown;
  const verdict = !current
    ? null
    : hasCurrentReviewerApproval(verified, key.sha)
      ? ("approved" as const)
      : latest.state === "CHANGES_REQUESTED"
        ? ("changes_requested" as const)
        : latest.state === "COMMENTED"
          ? ("commented" as const)
          : null;
  return {
    reviewed,
    noticeAt,
    noticeUrl,
    reviewUrl: latest.url,
    postedAt: latest.submitted_at,
    verdict,
    complete: true,
    single:
      current &&
      verified.filter(
        (entry) => reviewedHeadFromBody(entry.body) === key.sha || entry.commit_id === key.sha
      ).length === 1,
  };
}

function parsePage(repo: ChangesetRepoRef, raw: unknown) {
  const { repository } = list.parse(raw);
  // Match the registered project first, then keep the spelling GitHub uses in webhooks.
  const canonical = repoRefFromProjectSlug(repository.nameWithOwner);
  if (!canonical || !repoMatches(repo, repository.nameWithOwner))
    throw new Error("Repository mismatch");
  const { nodes, pageInfo } = repository.pullRequests;
  const ids = new Set<number>();
  let partial = pageInfo.hasNextPage && !pageInfo.endCursor;
  const pulls = nodes.flatMap((node) => {
    const parsed = pull.safeParse(node);
    if (!parsed.success) {
      partial = true;
      return [];
    }
    const item = parsed.data;
    if (ids.has(item.number)) throw new Error("Duplicate pull request");
    ids.add(item.number);
    const key = { ...canonical, pr: item.number, sha: item.headRefOid };
    return [
      {
        ...key,
        title: item.title,
        branch: item.headRefName,
        draft: item.isDraft,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ...standing(key, item.reviews),
      },
    ];
  });
  return { pulls, partial, next: pageInfo.hasNextPage ? pageInfo.endCursor : null };
}

// Repositories read in parallel draw their further pages from the same budget.
export type PageBudget = { furtherPages: number; elapsed: Promise<null> };

export async function readOpen(repo: ChangesetRepoRef, request: RequestGraph, budget: PageBudget) {
  const { pulls, ...first } = parsePage(repo, await request(openPulls, { ...repo }));
  const ids = new Set(pulls.map((item) => item.pr));
  let { partial, next } = first;
  while (next && budget.furtherPages > 0) {
    budget.furtherPages--;
    try {
      const read = request(openPulls, { ...repo, after: next });
      const raw = await Promise.race([read, budget.elapsed]);
      if (raw === null) break;
      const page = parsePage(repo, raw);
      for (const item of page.pulls) {
        if (ids.has(item.pr)) continue;
        ids.add(item.pr);
        pulls.push(item);
      }
      partial ||= page.partial;
      next = page.next;
    } catch {
      // intentional-swallow: keep the pages already read. The remaining cursor marks the list partial.
      break;
    }
  }
  return { pulls, partial: partial || Boolean(next) };
}

export type QueuePull = Awaited<ReturnType<typeof readOpen>>["pulls"][number];

const threadQuery = `query ReviewerQueueDetail($owner: String!, $repo: String!, $pr: Int!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    pullRequest(number: $pr) {
      number headRefOid state
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          path line isResolved isOutdated
          comments(first: 1) { nodes { ${actorFields} url pullRequestReview { url } } }
        }
      }
    }
  }
}`;

const detail = z.object({
  repository: z.object({
    nameWithOwner: z.string(),
    pullRequest: z.object({
      number,
      headRefOid: head,
      state: z.string(),
      reviewThreads: z.unknown(),
    }),
  }),
});
const comments = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(
    z.object({
      path: z.string(),
      line: number.nullable(),
      isResolved: z.boolean(),
      isOutdated: z.boolean(),
      comments: z.object({
        nodes: z.array(
          z.object({
            author: actor,
            url: z.string(),
            pullRequestReview: z.object({ url: z.string() }).nullable(),
          })
        ),
      }),
    })
  ),
});

export class HeadChangedError extends Error {}

export async function readThreads(key: Head, request: RequestGraph) {
  const { owner, repo, pr } = key;
  const { repository } = detail.parse(await request(threadQuery, { owner, repo, pr }));
  const item = repository.pullRequest;
  if (!repoMatches(key, repository.nameWithOwner) || item.number !== pr) {
    throw new Error("Pull request mismatch");
  }
  if (item.state !== "OPEN" || item.headRefOid !== key.sha) {
    throw new HeadChangedError("Pull request closed or head changed");
  }
  const parsed = comments.safeParse(item.reviewThreads);
  if (!parsed.success || parsed.data.pageInfo.hasNextPage) return null;
  const threads: {
    file: string;
    line: number | null;
    url: string | null;
    reviewUrl: string | null;
  }[] = [];
  for (const thread of parsed.data.nodes) {
    if (thread.isResolved || thread.isOutdated) continue;
    const first = thread.comments.nodes[0];
    if (!first || botIdentity(first.author) === "unknown") return null;
    if (botIdentity(first.author) !== "bot") continue;
    threads.push({
      file: thread.path,
      line: thread.line,
      url: linkFor(key, first.url),
      reviewUrl: first.pullRequestReview ? linkFor(key, first.pullRequestReview.url) : null,
    });
  }
  return threads;
}
