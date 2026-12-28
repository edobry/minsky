import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { ChevronDown, ChevronRight, ChevronUp, Clock3 } from "lucide-react";
import { focusInReviewer } from "./reviewer-focus";
import { ReviewerChangesetLink } from "./ReviewerChangesetLink";
import type { ReviewerQueueSnapshot } from "../../routes/reviewer-queue";
import { cn } from "../lib/utils";

type Row = ReviewerQueueSnapshot["rows"][number];
const muted = "text-xs text-muted-foreground";
const focus = "rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const previewSize = 5;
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
export const verdicts = {
  approved: "Approved",
  changes_requested: "Changes requested",
  commented: "Commented",
};

export function repository(row: Row) {
  return `${row.owner}/${row.repo}`;
}

export function reference(row: Row) {
  return `${repository(row)}#${row.pr}`;
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function status(row: Row) {
  return row.state === "posted" && row.verdict ? verdicts[row.verdict] : labels[row.state];
}

function tone(row: Row) {
  if (row.state === "failed") return "text-destructive";
  if (row.state === "running") return "text-primary";
  if (row.state === "delayed" || row.state === "stale" || row.verdict === "changes_requested") {
    return "text-warn-amber";
  }
  return row.state === "unknown" ? "text-muted-foreground" : "text-foreground";
}

function ObservedModel({ row }: { row: Row }) {
  const passes = row.passes?.filter((pass) => pass.calls > 0 && pass.outcome !== "skipped");
  const first = passes?.[0];
  if (!passes || !first) return null;
  return (
    <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {first.provider ?? "Unknown provider"} / {first.model ?? "unknown model"} ·{" "}
      {first.mode ?? "unknown lens"}
      {passes.length > 1 && ` · +${passes.length - 1} more`}
    </span>
  );
}

interface View {
  stale: boolean;
  renderDetail: (row: Row) => ReactNode;
}

function QueueItem({ row, stale, grouped, renderDetail }: View & { row: Row; grouped: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLLIElement>(null);
  const ref = reference(row);

  // A fresh list can replace the commit or move this PR out of the preview.
  // Recover only focus that would otherwise be lost with the removed row.
  useLayoutEffect(() => {
    const element = item.current;
    return () => {
      if (!element?.contains(document.activeElement)) return;
      const heading = document.getElementById("open-prs");
      // Let intentional jumps take focus first. Strict Mode can also clean up
      // effects without removing the element.
      queueMicrotask(() => {
        if (
          !element.isConnected &&
          heading?.isConnected &&
          document.activeElement === document.body
        ) {
          focusInReviewer(heading);
        }
      });
    };
  }, []);
  const since =
    row.elapsedMs == null
      ? `${row.activityFromPR ? "PR updated" : "Last activity"} ${duration(row.quietMs)} ago`
      : `Running for ${duration(row.elapsedMs)}`;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const title = `Details for ${ref}`;

  function close() {
    setExpanded(false);
    focusInReviewer(trigger.current);
  }

  function dismiss(event: KeyboardEvent) {
    if (expanded && event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  }

  return (
    <li ref={item} className={cn("min-w-0", expanded && !stale && "bg-primary/5")}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,32%)_auto] sm:px-4">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <ReviewerChangesetLink
            id={`review-${row.changesetId}`}
            change={row.changesetId}
            className={cn(
              "block font-medium leading-snug hover:text-primary hover:underline",
              focus
            )}
          >
            <span className={expanded ? "block" : "line-clamp-2"} title={row.title}>
              {row.title}
            </span>
            <span className="mt-0.5 block font-mono text-xs font-normal text-muted-foreground">
              {ref} · {row.sha.slice(0, 8)}
              {row.draft && " · Draft"}
              {!stale && !!row.findings?.length && (
                <span className="whitespace-nowrap font-sans">
                  {" · "}
                  {row.findings.length}
                  {row.moreFindings && "+"}{" "}
                  {row.findings.length === 1 && !row.moreFindings ? "finding" : "findings"}
                </span>
              )}
            </span>
          </ReviewerChangesetLink>
          {!stale && <ObservedModel row={row} />}
        </div>
        <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 text-xs sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:block">
          {stale ? (
            <span>Current status unknown</span>
          ) : (
            <>
              <p className={cn("font-medium sm:text-sm", tone(row))}>{status(row)}</p>
              {row.state !== "posted" && row.verdict && (
                <p className={row.verdict === "changes_requested" ? "text-warn-amber" : undefined}>
                  Standing review · {verdicts[row.verdict]}
                </p>
              )}
              <p className={muted}>{since}</p>
              {!grouped && row.state !== "posted" && row.state !== "running" && (
                <p className={muted}>{row.reason}</p>
              )}
              {row.failures != null && row.failures > 1 && (
                <p>{row.failures} consecutive failures</p>
              )}
            </>
          )}
        </div>
        {!stale && (
          <button
            ref={trigger}
            type="button"
            className={cn(
              "col-start-2 row-start-1 flex size-10 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground sm:col-start-3",
              focus
            )}
            aria-label={title}
            aria-expanded={expanded}
            aria-controls={expanded ? panel : undefined}
            title="Review details, checks and threads"
            onKeyDown={dismiss}
            onClick={() => setExpanded(!expanded)}
          >
            <Chevron aria-hidden="true" size={16} />
          </button>
        )}
      </div>
      {expanded && (
        <section id={panel} aria-label={title} onKeyDown={dismiss}>
          {renderDetail(row)}
          {!stale && (
            <button
              type="button"
              className={cn("mx-4 my-2 py-1 text-xs underline", focus)}
              onClick={close}
            >
              Close details
            </button>
          )}
        </section>
      )}
    </li>
  );
}

interface ListProps extends View {
  rows: Row[];
  unavailable: string[];
  timestamp: string;
}

export function ReviewerQueueList({
  rows,
  unavailable,
  stale,
  timestamp,
  renderDetail,
}: ListProps) {
  const [filter, setFilter] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const [target, setTarget] = useState<string>();
  const groups = new Map<string, number>();
  let oldest: Row | undefined;
  for (const row of rows) {
    const label = status(row);
    groups.set(label, (groups.get(label) ?? 0) + 1);

    if (
      (row.state !== "posted" || row.verdict === "changes_requested") &&
      (!oldest || row.quietMs > oldest.quietMs)
    )
      oldest = row;
  }
  // Expiry withdraws status claims, not the last snapshot's membership.
  // A fresh snapshot with no matches still belongs to the selected filter.
  if (filter && !groups.has(filter)) groups.set(filter, 0);
  const filtered = filter ? rows.filter((row) => status(row) === filter) : rows;
  const visible = showAll ? filtered : filtered.slice(0, previewSize);
  const repeated = new Map<string, number>();
  for (const row of filtered) {
    if (row.state === "failed" || row.state === "unknown") {
      repeated.set(row.reason, (repeated.get(row.reason) ?? 0) + 1);
    }
  }
  const reasons = [...repeated].filter(([, count]) => count > 1);

  useLayoutEffect(() => {
    if (!target) return;
    const link = document.getElementById(`review-${target}`);
    focusInReviewer(link);
    setTarget(undefined);
  }, [target]);

  function jumpTo(row: Row) {
    setFilter(undefined);
    setShowAll(rows.indexOf(row) >= previewSize);
    setTarget(row.changesetId);
  }

  return (
    <>
      <div className="space-y-2 px-3 pb-2 sm:px-4">
        <div className={cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-1", muted)}>
          <p>
            Snapshot from {timestamp}
            {stale && rows.length > 0 && ` · ${rows.length} last seen`}
          </p>
          {!stale && oldest && (
            <button
              type="button"
              className={cn(
                "inline-flex min-w-0 items-center gap-1 text-left hover:text-primary hover:underline [overflow-wrap:anywhere]",
                focus
              )}
              onClick={() => jumpTo(oldest)}
            >
              <Clock3 aria-hidden="true" size={12} className="shrink-0" />
              Longest without activity · {reference(oldest)}
            </button>
          )}
        </div>
        {!stale && (rows.length > 0 || filter) && (
          <div role="group" aria-label="Filter open pull requests" className="flex flex-wrap gap-1">
            {[[undefined, rows.length] as const, ...groups].map(([label, count]) => (
              <button
                key={label ?? "all"}
                type="button"
                className={cn(
                  "rounded-md border px-2.5 py-1.5 text-xs tabular-nums hover:bg-accent",
                  focus,
                  filter === label
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border text-muted-foreground"
                )}
                aria-pressed={filter === label}
                onClick={() => {
                  setFilter(label);
                  setShowAll(false);
                }}
              >
                {`${label ?? "All"} ${count}`}
              </button>
            ))}
          </div>
        )}
        {(unavailable.length > 0 || (!stale && reasons.length > 0)) && (
          <details
            key={filter ?? "all"}
            open={!stale && !!filter && reasons.length > 0}
            className={muted}
          >
            <summary className={cn("cursor-pointer py-0.5", focus)}>
              {unavailable.length > 0
                ? `Partial queue · unavailable or incomplete ${unavailable.join(", ")}.`
                : "Shared review issues"}
            </summary>
            <div className="mt-1 space-y-1 border-l pl-3">
              {!stale &&
                reasons.map(([reason, count]) => (
                  <p key={reason}>
                    {count} PRs · {reason}
                  </p>
                ))}
              <p>Checks and open threads load when you expand a pull request.</p>
            </div>
          </details>
        )}
        {!stale && visible.length > 0 && !unavailable.length && !reasons.length && (
          <p className={muted}>Expand a PR to load checks and open threads.</p>
        )}
      </div>
      {filter && !visible.length && !stale && (
        <p role="status" className="border-t py-3">
          No matching pull requests in this snapshot. Select All to clear the filter.
        </p>
      )}
      {filter && stale && (
        <p className="px-3 pb-2 text-xs text-muted-foreground sm:px-4">
          Showing the last snapshot’s filtered list.
        </p>
      )}
      {!filter && !rows.length && !unavailable.length && !stale && (
        <p className="border-t p-4">No open or draft pull requests.</p>
      )}
      {visible.length > 0 && (
        <ul className="divide-y border-t">
          {visible.map((row) => (
            <QueueItem
              key={`${reference(row)}@${row.sha}`}
              row={row}
              stale={stale}
              renderDetail={renderDetail}
              grouped={(repeated.get(row.reason) ?? 0) > 1}
            />
          ))}
        </ul>
      )}
      {filtered.length > previewSize && (
        <button
          type="button"
          aria-expanded={showAll}
          className={cn(
            "flex w-full items-center justify-center gap-1 border-t py-2.5 text-xs text-muted-foreground hover:bg-accent",
            focus
          )}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? (
            <ChevronUp aria-hidden="true" size={14} />
          ) : (
            <ChevronDown aria-hidden="true" size={14} />
          )}
          {showAll ? "Show fewer" : `Show all ${filtered.length} pull requests`}
        </button>
      )}
    </>
  );
}
