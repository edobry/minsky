import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { ReviewerHistory } from "../../routes/reviewer-history";
import { apiFetch, type ApiFetchParams } from "../lib/api-client";

export type HistoryData = Exclude<ReviewerHistory, { status: "unavailable" }>;
export type RecordRow = HistoryData["rows"][number];
export type Period = "24h" | "7d" | "30d";
export type HistoryRequest = (path: string, params: ApiFetchParams) => Promise<Response>;
export type Filters = Partial<
  Record<
    | "repository"
    | "pr"
    | "sha"
    | "outcome"
    | "provider"
    | "model"
    | "lens"
    | "observedModel"
    | "observedProvider"
    | "branch"
    | "postedFrom",
    string
  >
>;
export const PAGE_SIZE = 8;
export const outcomes = {
  approve: "Approved",
  request_changes: "Changes requested",
  comment: "Commented",
  skipped: "Skipped",
  failure: "Latest failure",
  unknown: "Unknown",
};
export const joins = {
  matched: "Matched",
  ambiguous: "Ambiguous",
  unmatched: "Unmatched",
  "head-only": "Head only",
};
export const fields = [
  {
    name: "repository",
    label: "Repository",
    placeholder: "owner/repo",
    pattern: "[\\w.\\-]+\\/[\\w.\\-]+",
  },
  { name: "pr", label: "PR", placeholder: "123", pattern: "[0-9]+" },
  { name: "sha", label: "Full SHA", placeholder: "40 hex digits", pattern: "[a-fA-F0-9]{40}" },
  { name: "branch", label: "Branch", placeholder: "Contains…", pattern: undefined },
  { name: "observedProvider", label: "Observed provider", placeholder: "Any", pattern: undefined },
  { name: "observedModel", label: "Observed model", placeholder: "Any", pattern: undefined },
  { name: "provider", label: "Timing provider", placeholder: "Any", pattern: undefined },
  { name: "model", label: "Timing model", placeholder: "Any", pattern: undefined },
] as const;

export function reference(row: RecordRow) {
  return `${row.repository}#${row.pr}`;
}

export function normalizeFilters(input: Filters): Filters {
  const entries = Object.entries(input)
    .map(([key, value]) => [key, key === "sha" ? value.trim().toLowerCase() : value.trim()])
    .filter(([, value]) => value);
  return Object.fromEntries(entries);
}

// The server allows one read, including SQL still running after a browser disconnect.
// Abort queued selections only. Let an active request settle before starting the next.
const tails = new WeakMap<QueryClient, Promise<void>>();
export function enqueueHistory<T>(
  client: QueryClient,
  signal: AbortSignal,
  read: () => Promise<T>
) {
  const previous = tails.get(client) ?? Promise.resolve();
  const result = previous.then(() => {
    signal.throwIfAborted();
    return read();
  });
  // The caller gets the original rejection. The next selection must still be able to run.
  tails.set(
    client,
    result.then(
      () => undefined,
      () => undefined
    )
  );
  return result;
}

const changed = "History changed. Refresh history to restart on the first page.";
const unsupported = "This Cockpit backend does not support Reviewer history.";
const unavailable = "Reviewer history is unavailable. Try refreshing history.";

export async function readHistory(
  request: HistoryRequest,
  params: ApiFetchParams
): Promise<HistoryData> {
  const response = await request("/api/reviewer/history", params);
  if (response.status === 409) throw new Error(changed);
  if (response.status === 400) throw new Error("Check the repository, PR number and full SHA.");
  if (response.status === 404) throw new Error(unsupported);
  if (response.status === 503) {
    const problem = await response.text();
    if (problem.includes("busy")) throw new Error("Reviewer history is busy. Try again shortly.");
    if (problem.includes("project"))
      throw new Error("Reviewer history is unavailable for this project.");
  }
  if (!response.ok) throw new Error(unavailable);
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new Error(unsupported);
  const data: ReviewerHistory = await response.json();
  const passFilter = params.lens || params.observedModel || params.observedProvider;
  if (data?.enrichment && passFilter && data.enrichment.passes !== "available") {
    throw new Error("Pass evidence unavailable. Clear observed filters or retry.");
  }
  if (data?.status === "unavailable") throw new Error(unavailable);
  if ((params.branch || params.postedFrom || passFilter) && !data?.enrichment) {
    throw new Error("This Cockpit backend does not support these filters. Clear them or refresh.");
  }
  if (
    !data?.snapshot ||
    !data.totals ||
    !Array.isArray(data.rows) ||
    !Array.isArray(data.buckets)
  ) {
    throw new Error(unsupported);
  }
  if (
    (params.until && data.until !== params.until) ||
    (params.snapshot && data.snapshot !== params.snapshot)
  )
    throw new Error(changed);
  if (params.project !== "all" && data.rows.some((row) => row.repository !== params.project)) {
    throw new Error("History did not match the selected project.");
  }
  // The browser bundle and backend can briefly run different versions.
  const { totals } = data;
  if (
    !data.from ||
    !data.until ||
    !Array.isArray(data.unavailable) ||
    !Array.isArray(totals.models) ||
    !totals.executionMs ||
    !totals.estimatedUsd ||
    !totals.findings ||
    !totals.inputTokens ||
    !totals.outputTokens ||
    !totals.cachedTokens ||
    !totals.reasoningTokens
  )
    throw new Error(unsupported);
  return data;
}

function useRead(
  request: HistoryRequest,
  params: ApiFetchParams,
  enabled: boolean,
  windowId?: string
) {
  return useQuery({
    queryKey: ["reviewer-history", params, windowId],
    queryFn: ({ client, signal }) =>
      enqueueHistory(client, signal, () => readHistory(request, params)),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A page within a fixed window is immutable. Only an explicit refresh advances it.
    staleTime: params.until ? Infinity : 0,
  });
}

export function useReviewerHistory(
  project: string | null,
  period: Period,
  filters: Filters,
  page: number,
  request: HistoryRequest = apiFetch,
  restart?: { until: string; revision: number }
) {
  const scope = { project: project ?? "all", period, limit: PAGE_SIZE, passes: "1" };
  // A restart reruns both queries, even when their source revisions are unchanged.
  const revision = restart?.revision.toString();
  const base = useRead(
    request,
    restart ? { ...scope, until: restart.until } : scope,
    true,
    revision
  );
  const isFiltered = Object.keys(filters).length > 0;
  // A drill-down from the full chart must describe the exact overview the user saw.
  // A narrower search is a separate population, with its own paging snapshot.
  const fromChart = filters.postedFrom && Object.keys(filters).length === 1;
  const selection = {
    ...scope,
    ...filters,
    until: base.data?.until,
    ...(fromChart ? { overview: base.data?.snapshot } : {}),
  };
  // A refresh can change the evidence at the same until. Discard cached searches
  // from the previous base snapshot without sending that token for a different filter.
  const filtered = useRead(
    request,
    selection,
    isFiltered && !!base.data && !base.isFetching,
    restart ? `restart-${revision}-${base.data?.snapshot}` : base.data?.snapshot
  );
  const first = isFiltered ? filtered : base;
  const paged = useRead(
    request,
    { ...selection, offset: (page - 1) * PAGE_SIZE, snapshot: first.data?.snapshot },
    page > 1 && !!first.data && !first.isFetching && !base.isFetching,
    revision
  );
  return { base, results: page === 1 ? first : paged, isFiltered };
}
