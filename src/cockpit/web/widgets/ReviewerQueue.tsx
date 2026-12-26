import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { ReviewerQueueDetail, ReviewerQueueSnapshot } from "../../routes/reviewer-queue";
import { Button } from "../components/ui/button";
import { TRACKED_CHANGESETS_FRESH_MS, type TrackedRequest } from "../pages/ChangesetsPage";

type Row = ReviewerQueueSnapshot["rows"][number];
// Both reads are bounded server-side. Let TanStack share an in-flight request across
// remounts instead of consuming its abort signal and restarting the same GitHub reads.
const queuePath = "/api/reviewer/queue";
const listKey = (project: string | null) => ["reviewer-queue", project] as const;
const headChanged = "Head changed or pull request closed during the detail check.";
const muted = "text-xs text-muted-foreground";
const smallLink = "underline underline-offset-2";
const labels = {
  unreviewed: "No review yet",
  running: "Running",
  delayed: "Delayed",
  skipped: "Skipped",
  stale: "Stale",
  failed: "Failed",
  posted: "Posted",
  unknown: "Unknown",
};
const verdicts = {
  approved: "Approved",
  changes_requested: "Changes requested",
  commented: "Commented",
};

function repository(row: Row) {
  return `${row.owner}/${row.repo}`;
}

function reference(row: Row) {
  return `${repository(row)}#${row.pr}`;
}

function queryPath(project: string | null, row?: Row) {
  const params = new URLSearchParams();
  if (project) params.set("project", project);
  if (row) {
    params.set("repository", repository(row));
    params.set("pr", String(row.pr));
    params.set("sha", row.sha);
  }
  return params.size ? `${queuePath}?${params}` : queuePath;
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function utc(at: string) {
  return `${at.slice(0, 10)} ${at.slice(11, 19)} UTC`;
}

function Passes({ row }: { row: Row }) {
  return (
    <section className="space-y-1">
      <h4 className="font-medium">Observed passes</h4>
      {!row.passes?.length && (
        <p className={muted}>Provider, model, lens and coverage unknown for this review.</p>
      )}
      {row.passes?.map((pass) => (
        <div className="text-xs" key={pass.index}>
          <p>
            {pass.role} · {pass.mode ?? "unknown lens"} ·{" "}
            {pass.calls > 0
              ? `${pass.provider ?? "Unknown provider"} / ${pass.model ?? "unknown model"}`
              : "No model call recorded"}
          </p>
          <p className="text-muted-foreground">
            {pass.scope === "incremental"
              ? "Incremental diff"
              : pass.scope === "full"
                ? "Full diff"
                : "Scope unknown"}
            {" · "}
            {pass.supplied} of {pass.total ?? "unknown"} {pass.unit}
            {" · "}
            {pass.coverage} delivery{pass.truncated === true ? " · truncated" : ""}
            {" · "}
            {pass.outcome} · {pass.calls} {pass.calls === 1 ? "call" : "calls"} ·{" "}
            {pass.retries ?? "unknown"} {pass.retries === 1 ? "retry" : "retries"}
          </p>
        </div>
      ))}
    </section>
  );
}

interface PullProps {
  row: Row;
  project: string | null;
  request: TrackedRequest;
}

function Detail({ row, project, request, stale }: PullProps & { stale: boolean }) {
  const query = useQuery({
    queryKey: ["reviewer-queue-detail", project, repository(row), row.pr, row.sha],
    queryFn: async ({ client }) => {
      const response = await request(queryPath(project, row));
      if (response.status === 409) {
        // An earlier list read may have captured this exact head before the push.
        // Supersede it on every matching conflict, even in an inactive project cache.
        const key = listKey(project);
        const snapshot = client.getQueryData<ReviewerQueueSnapshot>(key);
        if (
          snapshot?.rows.some((item) => reference(item) === reference(row) && item.sha === row.sha)
        ) {
          const filter = { queryKey: key, exact: true };
          // Discard the old result before invalidating. A busy server can reject
          // the new read, in which case the queue must stay stale until recovery.
          void client.cancelQueries(filter);
          void client.invalidateQueries(filter);
        }
        throw new Error(headChanged);
      }
      if (!response.ok) throw new Error("Detail unavailable");
      const detail: ReviewerQueueDetail = await response.json();
      if (
        detail?.sha !== row.sha ||
        typeof detail.at !== "string" ||
        (detail.threads !== null && !Array.isArray(detail.threads))
      ) {
        throw new Error("Detail unavailable");
      }
      return detail;
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Retain the dated detail read across a slow refresh of this head. Unmounting
  // here would close the panel or fetch per-PR evidence on every list refresh.
  if (stale) {
    return query.error?.message === headChanged ? (
      <p role="alert" className="px-3 pb-2 text-xs">
        {headChanged}
      </p>
    ) : null;
  }
  const ci = query.data?.ci;
  const threads = query.data?.threads;
  return (
    <div className="grid gap-3 border-t bg-muted/30 p-3 text-xs [overflow-wrap:anywhere] sm:grid-cols-2">
      <section className="space-y-1">
        <h4 className="font-medium">Review evidence</h4>
        <p>
          Branch · <code>{row.branch}</code>
        </p>
        <p>
          Latest · <code>{row.sha}</code>
        </p>
        <p>
          Reviewed · <code>{row.reviewed ?? "Unknown"}</code>
        </p>
        {row.reviewUrl && (
          <a href={row.reviewUrl} className={smallLink}>
            Bot review
          </a>
        )}
        {row.noticeUrl && (
          <p>
            <a href={row.noticeUrl} className={smallLink}>
              Failure notice
            </a>
            {row.noticeAt && ` · ${utc(row.noticeAt)}`}
          </p>
        )}
        {row.verdict && <p>Standing decision · {verdicts[row.verdict]}</p>}
        {row.postedAt && <p>Posted · {utc(row.postedAt)}</p>}
        <p>
          {row.activityFromPR ? "PR updated" : "Last activity"} · {utc(row.activityAt)}
        </p>
        <p>
          {row.deliveries
            ? `${row.deliveries} trigger ${row.deliveries === 1 ? "delivery" : "deliveries"}`
            : "No delivery confirmed"}
          {row.duplicates
            ? ` · ${row.duplicates} concurrent duplicate${row.duplicates === 1 ? "" : "s"}`
            : ""}
          {row.deliverySince && ` · since ${utc(row.deliverySince)}`}
        </p>
      </section>
      <Passes row={row} />
      <section className="space-y-1">
        <h4 className="font-medium">Recorded findings</h4>
        {row.findings?.length ? (
          <ul>
            {row.findings.map((item, index) => (
              <li key={index}>
                {item.severity} ·{" "}
                <code>
                  {item.file}
                  {item.line !== null ? `:${item.line}` : ""}
                </code>
                {" · "}
                {item.disposition ?? "Unevaluated"}
              </li>
            ))}
            {row.moreFindings && <li>More findings in the review</li>}
          </ul>
        ) : (
          <p className={muted}>No finding locations confirmed.</p>
        )}
      </section>
      <section className="space-y-1">
        <h4 className="font-medium">Checks and discussions</h4>
        {query.isPending ? (
          <p role="status">Loading CI and threads…</p>
        ) : query.isError ? (
          <p role="alert">
            {query.error.message === headChanged ? headChanged : "CI and threads unavailable"}
          </p>
        ) : (
          <>
            <p>
              {ci
                ? `CI · ${ci.passed} passed · ${ci.failed} failed · ${ci.pending} pending${ci.incomplete ? " · partial" : ""}`
                : "CI unavailable"}
            </p>
            <p>
              {threads
                ? `${threads.length} open bot ${threads.length === 1 ? "thread" : "threads"} on this PR`
                : "Open bot threads unknown"}
            </p>
            {threads?.map((thread, index) => (
              <p key={index}>
                {thread.url ? (
                  <a href={thread.url} className={smallLink}>
                    {thread.file}
                    {thread.line ? `:${thread.line}` : ""}
                  </a>
                ) : (
                  thread.file
                )}
                {thread.reviewUrl && thread.reviewUrl === row.reviewUrl && " · on this review"}
              </p>
            ))}
            <p className={muted}>Checked {utc(query.data.at)}</p>
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh details
        </Button>
      </section>
    </div>
  );
}

function QueueItem({
  row,
  project,
  stale,
  grouped,
  request,
}: PullProps & {
  stale: boolean;
  grouped: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const ref = reference(row);
  const state = row.state === "posted" && row.verdict ? verdicts[row.verdict] : labels[row.state];
  const since =
    row.elapsedMs == null
      ? `${row.activityFromPR ? "PR updated" : "Last activity"} ${duration(row.quietMs)} ago`
      : `Running for ${duration(row.elapsedMs)}`;
  const urgent =
    row.state === "failed" || row.state === "delayed" || row.verdict === "changes_requested";
  return (
    <li className="min-w-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(12rem,32%)_auto]">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <Link
            id={`review-${row.changesetId}`}
            to={`/changeset/${encodeURIComponent(row.changesetId)}`}
            className="font-medium hover:underline"
          >
            <span className="mr-2 font-mono text-xs text-muted-foreground">{ref}</span>
            {row.title}
          </Link>
          <p className={muted}>
            {stale ? "Last seen" : row.draft ? "Draft" : "Open"} · <code>{row.branch}</code> ·{" "}
            <code>{row.sha.slice(0, 8)}</code>
          </p>
          {!stale && <p className={muted}>{since}</p>}
        </div>
        <div className="col-span-2 row-start-2 sm:col-span-1 sm:col-start-2 sm:row-start-1">
          {stale ? (
            <span>Current status unknown</span>
          ) : (
            <>
              <p className={urgent ? "font-medium text-destructive" : "font-medium"}>{state}</p>
              {row.state !== "posted" && row.verdict && (
                <p
                  className={
                    row.verdict === "changes_requested" ? "font-medium text-destructive" : "text-xs"
                  }
                >
                  Standing review · {verdicts[row.verdict]}
                </p>
              )}
              <p className={muted}>
                {[
                  grouped ? null : row.reason,
                  row.failures && row.failures > 1 ? `${row.failures} consecutive failures` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </>
          )}
        </div>
        {!stale && (
          <div className="col-start-2 row-start-1 text-right sm:col-start-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Details for ${ref}`}
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              Details
              {expanded ? (
                <ChevronDown aria-hidden="true" size={14} />
              ) : (
                <ChevronRight aria-hidden="true" size={14} />
              )}
            </Button>
            {!expanded && <p className={muted}>CI not loaded</p>}
          </div>
        )}
      </div>
      {expanded && <Detail project={project} row={row} request={request} stale={stale} />}
    </li>
  );
}

interface QueueProps {
  project: string | null;
  refreshSignal: number;
  fallback: ReactNode;
  request: TrackedRequest;
  nowMs: () => number;
}

export function ReviewerQueue({ project, refreshSignal, fallback, request, nowMs }: QueueProps) {
  // A remount or a hidden tab can resume with an old cached result before the tracked
  // query settles. Re-evaluate its timestamp immediately without another polling clock.
  const [visibleAt, setVisibleAt] = useState(nowMs);
  useEffect(() => {
    const resume = () => {
      if (!document.hidden) setVisibleAt(nowMs());
    };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, [nowMs]);
  const query = useQuery({
    queryKey: listKey(project),
    queryFn: async () => {
      const response = await request(queryPath(project));
      if (!response.ok) throw new Error("Queue unavailable");
      const value: ReviewerQueueSnapshot = await response.json();
      if (
        !Array.isArray(value?.rows) ||
        !Array.isArray(value.unavailable) ||
        typeof value.at !== "string"
      ) {
        throw new Error("Queue unavailable");
      }
      return { ...value, receivedAt: nowMs() };
    },
    // The query observer notifies us at expiry even if a refresh is still in flight.
    // Subtract time spent loading the snapshot. A fast clock on the server cannot
    // extend its useful life beyond one Changesets interval.
    staleTime: ({ state: { data, dataUpdatedAt } }) => {
      if (!data) return 0;
      const age = (data.receivedAt ?? dataUpdatedAt) - Date.parse(data.at);
      return Number.isFinite(age) ? Math.max(0, TRACKED_CHANGESETS_FRESH_MS - Math.max(0, age)) : 0;
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // The existing changeset query is the only refresh clock. Its first settlement
  // accompanies our own initial fetch. Subsequent successes and failures both tick.
  const previous = useRef({ project, refreshSignal });
  const { refetch } = query;
  useEffect(() => {
    const prior = previous.current;
    previous.current = { project, refreshSignal };
    if (prior.project === project && prior.refreshSignal && prior.refreshSignal !== refreshSignal) {
      void refetch({ cancelRefetch: false });
    }
  }, [project, refreshSignal, refetch]);

  const data = query.data;
  const dated = data ? Date.parse(data.at) : 0;
  const expired =
    data &&
    (query.isStale ||
      !Number.isFinite(dated) ||
      Math.max(visibleAt, nowMs(), data.receivedAt ?? 0) - dated >= TRACKED_CHANGESETS_FRESH_MS);
  const stale = query.isRefetchError || query.isPaused || Boolean(expired);
  const rows = data?.rows ?? [];
  const repeated = new Map<string, number>();
  for (const row of rows) {
    if (row.state === "failed" || row.state === "unknown") {
      repeated.set(row.reason, (repeated.get(row.reason) ?? 0) + 1);
    }
  }
  const outstanding = rows.filter(
    (row) => row.state !== "posted" || row.verdict === "changes_requested"
  );
  const oldest = outstanding.reduce<Row | null>(
    (chosen, row) => (!chosen || row.quietMs > chosen.quietMs ? row : chosen),
    null
  );
  return (
    <section aria-labelledby="open-prs" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="open-prs" className="font-semibold">
          Open pull requests
        </h2>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => void refetch()}
        >
          Refresh queue
        </Button>
      </div>
      {query.isPending ? (
        <p role="status">Loading open pull requests…</p>
      ) : !data ? (
        <>
          <p role="alert">Live queue unavailable.</p>
          {fallback}
        </>
      ) : (
        <>
          {stale && (
            <p role="alert">
              {query.isRefetchError
                ? "Refresh failed."
                : expired
                  ? "Snapshot expired."
                  : "Refresh paused."}{" "}
              Current reviews and activity are unknown.
            </p>
          )}
          {!stale &&
            [...repeated].map(
              ([reason, count]) =>
                count > 1 && (
                  <p key={reason} className="text-sm">
                    {count} PRs · {reason}
                  </p>
                )
            )}
          {data.unavailable.length > 0 && (
            <p role="status">
              Partial queue · unavailable or incomplete {data.unavailable.join(", ")}.
            </p>
          )}
          <div className={`flex flex-wrap items-center justify-between gap-2 ${muted}`}>
            <p>
              Snapshot from {utc(data.at)} · {rows.length} shown
            </p>
            {!stale && oldest && (
              <button
                type="button"
                className={smallLink}
                aria-controls={`review-${oldest.changesetId}`}
                onClick={() => {
                  const link = document.getElementById(`review-${oldest.changesetId}`);
                  link?.focus({ preventScroll: true });
                  link?.scrollIntoView?.({ block: "center" });
                }}
              >
                Longest without activity · {reference(oldest)}
              </button>
            )}
          </div>
          {!rows.length && !data.unavailable.length && !stale && (
            <p>No open or draft pull requests.</p>
          )}
          {rows.length > 0 && (
            <ul className="divide-y rounded-md border bg-card">
              {rows.map((row) => (
                <QueueItem
                  key={`${project}/${reference(row)}@${row.sha}`}
                  project={project}
                  request={request}
                  row={row}
                  stale={stale}
                  grouped={(repeated.get(row.reason) ?? 0) > 1}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
