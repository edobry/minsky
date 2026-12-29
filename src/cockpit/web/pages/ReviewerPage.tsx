import { useEffect, useLayoutEffect, useRef } from "react";
import { Link, useNavigationType } from "react-router-dom";
import { focusInReviewer } from "../widgets/reviewer-focus";
import { ReviewerQueue } from "../widgets/ReviewerQueue";
import { ReviewerHistory } from "../widgets/ReviewerHistory";
import type { HistoryRequest } from "../widgets/reviewer-history-query";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";
import { changesetDisplayTitle } from "../lib/changeset-title";
import { ReviewerChangesetLink } from "../widgets/ReviewerChangesetLink";
import { projectLabelBySlug, useProject } from "../lib/project-context";
import {
  TRACKED_CHANGESETS_FRESH_MS,
  useTrackedChangesets,
  type TrackedRequest,
} from "./ChangesetsPage";

function TrackedPullRequests({ query }: { query: ReturnType<typeof useTrackedChangesets> }) {
  const items = query.data?.changesets;
  if (query.isPending) return <p role="status">Loading tracked pull requests…</p>;
  if (!Array.isArray(items)) return <p role="alert">Tracked pull requests unavailable.</p>;

  const active = items.filter(({ pr }) => pr.state === "open" || pr.state === "draft");
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Workspace snapshot read {new Date(query.dataUpdatedAt).toISOString()}
      </p>
      {query.isRefetchError && (
        <p role="alert" className="font-medium text-foreground">
          Refresh failed. Showing stale pull requests.
        </p>
      )}
      {active.length === 0 ? (
        <p>No tracked open or draft pull requests.</p>
      ) : (
        <ul className="divide-y rounded-md border bg-card">
          {active.map(({ pr, session, changesetId }) => {
            const title = changesetDisplayTitle(pr, session);
            return (
              <li
                key={changesetId ?? session.sessionId}
                className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-3 py-3 sm:grid-cols-[1fr_4rem_12rem]"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  {changesetId ? (
                    <ReviewerChangesetLink className="block hover:underline" change={changesetId}>
                      <span className="mr-2 font-mono text-xs text-muted-foreground">
                        {changesetId.includes("#") ? changesetId : `#${changesetId}`}
                      </span>
                      {title}
                    </ReviewerChangesetLink>
                  ) : (
                    <span>{title} · Detail unavailable</span>
                  )}
                </div>
                <span className="text-xs">{pr.state === "draft" ? "Draft" : "Open"}</span>
                <span className="col-span-2 text-xs text-muted-foreground sm:col-span-1 sm:text-right">
                  Bot review on head · <span>Unknown</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

// A queue that finishes after a keyboard jump can push the focused heading
// off screen. Follow that jump only while the initial layout settles, at most
// one queue refresh interval. Any new interaction returns control to the reader.
function useSectionJump() {
  const page = useRef<HTMLDivElement>(null);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  function jump(target: string) {
    cancel.current?.();
    const heading = document.getElementById(target);
    if (!heading) return;
    const align = () => focusInReviewer(heading, "start");
    align();
    if (!page.current || typeof ResizeObserver === "undefined") return;

    const listeners = new AbortController();
    const observer = new ResizeObserver(() => {
      if (!listeners.signal.aborted && document.activeElement === heading) align();
    });
    const stop = () => {
      listeners.abort();
      observer.disconnect();
      clearTimeout(timer);
      cancel.current = null;
    };
    const timer = setTimeout(stop, TRACKED_CHANGESETS_FRESH_MS);
    cancel.current = stop;
    const options = { capture: true, signal: listeners.signal };
    heading.addEventListener("blur", stop, options);
    for (const intent of ["wheel", "touchstart", "keydown", "pointerdown"]) {
      window.addEventListener(intent, stop, options);
    }
    observer.observe(page.current);
  }
  return { page, jump };
}

export function ReviewerPage({
  request = fetch,
  historyRequest,
  nowMs = Date.now,
}: { request?: TrackedRequest; historyRequest?: HistoryRequest; nowMs?: () => number } = {}) {
  const { projects, selectedSlug, queryParam } = useProject();
  const { page, jump } = useSectionJump();
  const navigationType = useNavigationType();
  const entryNavigationType = useRef(navigationType);
  // Reset the shared content pane only on a fresh route mount (PUSH/REPLACE);
  // leave browser Back/Forward (POP) restoration and same-page updates intact.
  useLayoutEffect(() => {
    if (entryNavigationType.current === "POP") return;
    const pane = page.current?.closest("main");
    if (pane) pane.scrollTop = 0;
  }, [page]);
  const tracked = useTrackedChangesets(selectedSlug, queryParam, request);
  return (
    <div
      ref={page}
      className="mx-auto grid w-full min-w-0 max-w-screen-2xl grid-cols-1 items-start gap-3 p-3 text-sm sm:gap-4 sm:p-5 xl:grid-cols-[minmax(0,1.75fr)_minmax(22rem,1fr)] xl:px-6"
    >
      <header className="col-span-full flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-3">
          <h1 className="text-h1 font-semibold">Reviewer</h1>
          <span
            role="group"
            aria-label="Queue and history scope"
            className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]"
          >
            {projectLabelBySlug(projects, selectedSlug) ?? "All projects"}
          </span>
        </div>
        <nav aria-label="Reviewer sections" className="flex flex-wrap items-center gap-x-4 text-xs">
          {(
            [
              ["Open PRs", "open-prs"],
              ["Trends", "reviewer-trends"],
              ["History", "reviewer-history"],
            ] as const
          ).map(([title, target]) => (
            <button
              key={target}
              type="button"
              aria-controls={target}
              className="rounded-sm py-2 font-medium text-muted-foreground hover:text-primary focus-visible:outline focus-visible:outline-ring"
              onClick={() => jump(target)}
            >
              {title}
            </button>
          ))}
          <Link
            to="/services#reviewer-bot-status"
            className="rounded-sm py-2 text-muted-foreground hover:text-primary focus-visible:outline focus-visible:outline-ring"
          >
            Service details
          </Link>
        </nav>
      </header>
      <div className="col-span-full min-w-0 rounded-lg border bg-card px-3 py-2.5 sm:px-4">
        <ReviewerBotStatus variant="page-body" title="Service · all projects" summary />
      </div>
      <ReviewerQueue
        key={selectedSlug}
        project={selectedSlug}
        request={request}
        nowMs={nowMs}
        refreshSignal={Math.max(tracked.dataUpdatedAt, tracked.errorUpdatedAt)}
        fallback={
          // The tracked API can fall back to all projects when resolution fails. It has
          // no canonical project ID on each row, so never substitute it for one project.
          selectedSlug ? (
            <p>Tracked pull requests unavailable for this project.</p>
          ) : (
            <section aria-labelledby="tracked-prs" className="space-y-2">
              <h2 id="tracked-prs" className="font-semibold">
                Tracked pull requests
              </h2>
              <p className="text-xs text-muted-foreground">
                Workspace snapshots can’t confirm a bot review on the latest commit.
              </p>
              <TrackedPullRequests query={tracked} />
            </section>
          )
        }
      />
      <ReviewerHistory project={selectedSlug} request={historyRequest} />
    </div>
  );
}
