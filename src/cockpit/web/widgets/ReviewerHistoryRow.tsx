import { useEffect, useId, useRef } from "react";
import { focusInReviewer } from "./reviewer-focus";
import { ReviewerChangesetLink } from "./ReviewerChangesetLink";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "../components/ui/button";
import { ReviewerPasses } from "./ReviewerPasses";
import { estimate, quantity, seconds } from "./ReviewerTrends";
import { joins, reference, outcomes, type RecordRow } from "./reviewer-history-query";

const muted = "text-xs text-subtle dark:text-muted-foreground";
const action = "h-8 px-3 text-xs";
function recordedTime(at: string | null) {
  return at ? <time dateTime={at}>{at.replace("T", " ").replace(/Z$/, " UTC")}</time> : null;
}

function outcomeFields(row: RecordRow) {
  const verdict = outcomes[row.outcome];
  return row.source === "timing" && row.join === "matched"
    ? { Outcome: "Timing only", "Verdict from post outside this period": verdict }
    : { Outcome: verdict };
}

function Details({ row, close, id }: { row: RecordRow; close: () => void; id: string }) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    focusInReviewer(panel.current);
  }, []);
  const ref = reference(row);
  const values = {
    Source: row.source,
    ...outcomeFields(row),
    "Record ID": row.id,
    "Full SHA": row.sha,
    Iteration: row.iteration,
    "Source time": recordedTime(row.at),
    "Timing recorded": recordedTime(row.timingAt),
    Join: joins[row.join],
    Branch: row.branch,
    "Timing provider": row.provider,
    "Timing model": row.model,
    Execution: seconds(row.executionMs),
    Findings: quantity(row.findings),
    "Estimated USD at API list prices": estimate(row.estimatedUsd),
    "Input tokens": quantity(row.inputTokens),
    "Output tokens": quantity(row.outputTokens),
    "Cached tokens": quantity(row.cachedTokens),
    "Reasoning tokens": quantity(row.reasoningTokens),
  };
  return (
    <section
      id={id}
      ref={panel}
      tabIndex={-1}
      aria-label={`Record for ${ref}`}
      onKeyDown={(event) => {
        if (event.key === "Escape") close();
      }}
      className="space-y-3 bg-muted/50 p-3 text-xs focus-visible:outline focus-visible:outline-ring"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ReviewerChangesetLink
          className="font-medium underline underline-offset-2 [overflow-wrap:anywhere]"
          change={ref}
        >
          Open {ref}
        </ReviewerChangesetLink>
        <Button type="button" variant="outline" className={action} onClick={close}>
          Close record
        </Button>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {Object.entries(values).map(([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className={muted}>{term}</dt>
            <dd className="font-mono [overflow-wrap:anywhere]">{value ?? "Unknown"}</dd>
          </div>
        ))}
      </dl>
      <ReviewerPasses passes={row.passes} />
    </section>
  );
}

export const columns =
  "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1rem] items-center gap-2 px-3 py-2 text-left text-xs [overflow-wrap:anywhere] lg:grid-cols-[1fr_1.6fr_1.25fr_1.35fr_.8fr_.8fr_1rem]";
export function recordKey(row: RecordRow) {
  return JSON.stringify([row.repository, row.source, row.id]);
}

type RowProps = {
  row: RecordRow;
  expanded: boolean;
  toggle: (opener: HTMLButtonElement) => void;
};

export function LatestRecord({ row, expanded, toggle }: RowProps) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={(event) => toggle(event.currentTarget)}
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 rounded-sm text-left text-xs hover:underline focus-visible:outline focus-visible:outline-ring [overflow-wrap:anywhere]"
    >
      <span className={muted}>Latest record</span>
      <span className="font-medium text-primary">
        {reference(row)} · {outcomeFields(row).Outcome}
      </span>
      <time className={muted} dateTime={row.at}>
        {row.at.slice(0, 19).replace("T", " ")} UTC
      </time>
    </button>
  );
}

export function HistoryRow({ row, expanded, toggle, close }: RowProps & { close: () => void }) {
  const id = useId();
  const label = outcomeFields(row).Outcome;
  const Icon = expanded ? ChevronDown : ChevronRight;
  const observed = row.passes?.filter((p) => p.calls > 0 && p.outcome !== "skipped") ?? [];
  const first = observed[0];
  const more = observed.length - 1;
  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-label={`Inspect ${reference(row)}, ${row.source} ${row.id}, ${row.at}, ${label}`}
        className={`${columns} w-full hover:bg-accent focus-visible:outline focus-visible:outline-ring`}
        onClick={(event) => toggle(event.currentTarget)}
      >
        <span className="min-w-0 tabular-nums">
          {row.at.slice(11, 19)}
          <span className={`block ${muted}`}>{row.at.slice(0, 10)}</span>
        </span>
        <span className="[overflow-wrap:anywhere]">
          {reference(row)}
          <span className={`block font-mono ${muted}`}>{row.sha.slice(0, 8)}</span>
        </span>
        <span>
          <span
            className={
              row.outcome === "failure"
                ? "text-destructive"
                : label === outcomes.request_changes
                  ? "text-warn-amber"
                  : "font-medium"
            }
          >
            {label}
          </span>
          <span className={`block ${muted}`}>
            {row.source} · iteration {row.iteration ?? "—"}
          </span>
        </span>
        <span className="[overflow-wrap:anywhere]">
          {first ? (
            <>
              {first.provider ?? "Unknown"} / {first.model ?? "Unknown"}
              <span className={`block ${muted}`}>
                {first.mode ?? "unknown lens"} · observed
                {more > 0 && ` · +${more} ${more === 1 ? "pass" : "passes"}`}
              </span>
            </>
          ) : (
            <>
              {row.model ?? "Unknown"}
              <span className={`block ${muted}`}>{row.provider ?? "Unknown"} · timing</span>
            </>
          )}
        </span>
        <span>
          <span className="lg:sr-only">Findings </span>
          {quantity(row.findings)}
        </span>
        <span>
          <span className="lg:sr-only">Execution </span>
          {seconds(row.executionMs)}
        </span>
        <Icon
          aria-hidden="true"
          className="col-start-3 row-span-3 row-start-1 size-4 lg:col-auto lg:row-auto"
        />
      </button>
      {expanded && <Details id={id} row={row} close={close} />}
    </li>
  );
}
