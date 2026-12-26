import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { ReviewerQueue } from "../widgets/ReviewerQueue";
import { ReviewerHistory } from "../widgets/ReviewerHistory";
import type { HistoryRequest } from "../widgets/reviewer-history-query";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";
import { changesetDisplayTitle } from "../lib/changeset-title";
import { useProject } from "../lib/project-context";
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
                    <Link
                      className="block hover:underline"
                      to={`/changeset/${encodeURIComponent(changesetId)}`}
                    >
                      <span className="mr-2 font-mono text-xs text-muted-foreground">
                        {changesetId.includes("#") ? changesetId : `#${changesetId}`}
                      </span>
                      {title}
                    </Link>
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
    heading.focus({ preventScroll: true });
    const align = () => heading.scrollIntoView?.({ block: "start" });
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
  const { selectedSlug, queryParam } = useProject();
  const { page, jump } = useSectionJump();
  const tracked = useTrackedChangesets(selectedSlug, queryParam, request);
  return (
    <div ref={page} className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 text-sm">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Reviewer</h1>
        <nav aria-label="Reviewer sections" className="flex flex-wrap items-center gap-3 text-xs">
          {(["Trends", "History"] as const).map((title) => {
            const target = `reviewer-${title.toLowerCase()}`;
            return (
              <button
                key={target}
                type="button"
                aria-controls={target}
                className="underline underline-offset-2"
                onClick={() => jump(target)}
              >
                {title}
              </button>
            );
          })}
          <Link to="/services#reviewer-bot-status" className="text-xs underline underline-offset-2">
            Service details
          </Link>
        </nav>
      </header>
      <ReviewerBotStatus title="Service · all projects" summary />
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
