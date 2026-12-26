import { Link } from "react-router-dom";
import { ReviewerQueue } from "../widgets/ReviewerQueue";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";
import { changesetDisplayTitle } from "../lib/changeset-title";
import { useProject } from "../lib/project-context";
import { useTrackedChangesets, type TrackedRequest } from "./ChangesetsPage";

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

export function ReviewerPage({
  request = fetch,
  nowMs = Date.now,
}: { request?: TrackedRequest; nowMs?: () => number } = {}) {
  const { selectedSlug, queryParam } = useProject();
  const tracked = useTrackedChangesets(selectedSlug, queryParam, request);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 text-sm">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Reviewer</h1>
        <Link to="/services#reviewer-bot-status" className="text-xs underline underline-offset-2">
          Service details
        </Link>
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
    </div>
  );
}
