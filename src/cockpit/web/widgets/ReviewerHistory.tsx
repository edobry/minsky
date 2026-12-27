import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ErrorState } from "../components/ErrorState";
import { LoadingState } from "../components/LoadingState";
import { PaginationBar } from "../components/PaginationBar";
import { Button } from "../components/ui/button";
import { SearchForm } from "./ReviewerHistoryFilters";
import { ReviewerPasses } from "./ReviewerPasses";
import { TrendsPanel, estimate, quantity, seconds } from "./ReviewerTrends";
import {
  PAGE_SIZE,
  joins,
  reference,
  outcomes,
  useReviewerHistory,
  type Filters,
  type HistoryRequest,
  type Period,
  type RecordRow,
} from "./reviewer-history-query";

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
    panel.current?.focus();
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
    "Estimated USD": estimate(row.estimatedUsd),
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
        <Link
          className="font-medium underline underline-offset-2 [overflow-wrap:anywhere]"
          to={`/changeset/${encodeURIComponent(ref)}`}
        >
          Open {ref}
        </Link>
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

const columns =
  "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1rem] items-center gap-2 px-3 py-2 text-left text-xs md:grid-cols-[1fr_1.6fr_1.25fr_1.35fr_.8fr_.8fr_1rem]";
type RowProps = { row: RecordRow; expanded: boolean; toggle: () => void };

function HistoryRow({ row, expanded, toggle }: RowProps) {
  const opener = useRef<HTMLButtonElement>(null);
  const id = useId();
  const label = outcomeFields(row).Outcome;
  const Icon = expanded ? ChevronDown : ChevronRight;
  const observed = row.passes?.filter((p) => p.calls > 0 && p.outcome !== "skipped") ?? [];
  const first = observed[0];
  const more = observed.length - 1;
  return (
    <li>
      <button
        ref={opener}
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-label={`Inspect ${reference(row)}, ${row.source} ${row.id}, ${row.at}, ${label}`}
        className={`${columns} w-full hover:bg-accent focus-visible:outline focus-visible:outline-ring`}
        onClick={toggle}
      >
        <span className="tabular-nums">
          {row.at.slice(11, 19)}
          <span className={`block ${muted}`}>{row.at.slice(0, 10)}</span>
        </span>
        <span className="[overflow-wrap:anywhere]">
          {reference(row)}
          <span className={`block font-mono ${muted}`}>{row.sha.slice(0, 8)}</span>
        </span>
        <span>
          {label}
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
          <span className="md:sr-only">Findings </span>
          {quantity(row.findings)}
        </span>
        <span>
          <span className="md:sr-only">Execution </span>
          {seconds(row.executionMs)}
        </span>
        <Icon
          aria-hidden="true"
          className="col-start-3 row-span-3 row-start-1 size-4 md:col-auto md:row-auto"
        />
      </button>
      {expanded && (
        <Details
          id={id}
          row={row}
          close={() => {
            toggle();
            opener.current?.focus();
          }}
        />
      )}
    </li>
  );
}

interface Props {
  project: string | null;
  request?: HistoryRequest;
}

function HistoryWindow({ project, request }: Props) {
  const [draft, setDraft] = useState<Filters>({});
  const [period, setPeriod] = useState<Period>("7d");
  const [filters, setFilters] = useState<Filters>({});
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<string>();
  const [pinned, setPinned] = useState<{ until: string; revision: number }>();
  const revision = useRef(0);
  const { base, results, isFiltered } = useReviewerHistory(
    project,
    period,
    filters,
    page,
    request,
    pinned
  );
  const top = useRef<HTMLHeadingElement>(null);
  const history = results.data;
  const total = history?.total ?? 0;
  const unknown = history?.enrichment?.unclassified ?? 0;
  const outside = filters.postedFrom ? (history?.enrichment?.periodUnclassified ?? 0) - unknown : 0;
  const otherUnavailable =
    history?.unavailable.filter((source) => source !== "observed identity") ?? [];
  const offset = (page - 1) * PAGE_SIZE;
  const shown = quantity(offset + (history?.rows.length ?? 0));
  const count =
    total === 1 ? "1 record" : `${quantity(offset + 1)}–${shown} of ${quantity(total)} records`;
  function moveTo(number: number) {
    setDetail(undefined);
    setPage(number);
  }
  function selectInterval(postedFrom?: string) {
    const selection = { ...filters };
    if (postedFrom) selection.postedFrom = postedFrom;
    else delete selection.postedFrom;
    setFilters(selection);
    moveTo(1);
  }
  function refresh() {
    selectInterval();
    if (pinned) setPinned(undefined);
    else void base.refetch();
  }
  function restart() {
    const until = base.data?.until ?? pinned?.until;
    if (!filters.postedFrom || !until) return refresh();
    moveTo(1);
    setPinned({ until, revision: ++revision.current });
  }
  return (
    <>
      <TrendsPanel
        base={base}
        period={period}
        refresh={refresh}
        postedFrom={filters.postedFrom}
        selectInterval={base.data?.enrichment && !base.isFetching ? selectInterval : undefined}
        onPeriod={(item) => {
          setPinned(undefined);
          setPeriod(item);
          selectInterval();
        }}
      />
      <section
        aria-labelledby="reviewer-history"
        className="space-y-3 rounded-md border bg-card p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 ref={top} className="scroll-mt-4 font-semibold" id="reviewer-history" tabIndex={-1}>
            History
          </h2>
          <p className={muted}>Records · {period} · UTC · filters leave trends unchanged</p>
        </div>
        {filters.postedFrom && (
          <div className="flex flex-wrap items-center gap-2 text-xs" role="status">
            <span>
              Posted verdicts · {filters.postedFrom.slice(0, 19).replace("T", " ")} UTC
              {" · "}
              {period === "24h" ? "1 hour" : "24 hours"}
            </span>
            <Button
              type="button"
              variant="outline"
              className={action}
              onClick={() => selectInterval()}
            >
              Clear interval
            </Button>
          </div>
        )}
        {base.data && (
          <SearchForm
            enrichment={base.data.enrichment}
            current={filters}
            draft={draft}
            setDraft={setDraft}
            apply={(selection) => {
              setFilters(selection);
              moveTo(1);
            }}
          />
        )}
        {base.isPending && <LoadingState message="Loading records…" />}
        {(base.isError || results.isError) && (
          <div className="flex flex-wrap items-center gap-3">
            {base.isError && (
              <p className={muted}>
                {base.data ? "Showing the last successful read." : "History unavailable."}
              </p>
            )}
            {results.isError && results !== base && <ErrorState message={results.error.message} />}
            <Button
              type="button"
              className={action}
              variant="outline"
              onClick={() => {
                top.current?.focus();
                restart();
              }}
            >
              {base.isError ? "Retry history" : "Restart history"}
            </Button>
          </div>
        )}
        {base.data && (
          <>
            {results.isPending && <LoadingState message="Loading records…" />}
            {history && (
              <>
                {unknown > 0 && (
                  <p role="status" className={muted}>
                    {quantity(unknown)} {unknown === 1 ? "record lacks" : "records lack"} enough
                    pass evidence to check the observed filters. Only confirmed matches are counted.
                  </p>
                )}
                {outside > 0 && (
                  <p role="status" className={muted}>
                    Outside this selection, {quantity(outside)}{" "}
                    {outside === 1 ? "record lacks" : "records lack"} enough pass evidence to check
                    the observed filters.
                  </p>
                )}
                {history !== base.data && otherUnavailable.length > 0 && (
                  <p role="status" className={muted}>
                    Partial results · unavailable sources · {otherUnavailable.join(", ")}
                  </p>
                )}
                {total === 0 ? (
                  <p role="status">
                    {unknown
                      ? "No confirmed matches."
                      : isFiltered
                        ? "No matching records. Try clearing filters."
                        : "No records in this period."}
                    {otherUnavailable.length > 0 && " Only available sources were searched."}
                  </p>
                ) : (
                  <div>
                    <div
                      className={`${columns} hidden border-b md:grid ${muted}`}
                      aria-hidden="true"
                    >
                      <span>Time · UTC</span>
                      <span>PR · commit</span>
                      <span>Outcome · source</span>
                      <span>Model evidence</span>
                      <span>Findings</span>
                      <span>Execution</span>
                    </div>
                    <ul className="divide-y">
                      {history.rows.map((row) => {
                        const key = JSON.stringify([row.repository, row.source, row.id]);
                        return (
                          <HistoryRow
                            key={key}
                            row={row}
                            expanded={key === detail}
                            toggle={() => setDetail(detail === key ? undefined : key)}
                          />
                        );
                      })}
                    </ul>
                    <PaginationBar
                      page={page}
                      pageCount={Math.ceil(total / PAGE_SIZE)}
                      onPage={(target) => {
                        moveTo(target);
                        top.current?.focus();
                      }}
                      spacingClassName="pt-2"
                      textClassName={muted}
                      label={<span aria-live="polite">{count}</span>}
                    />
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}

export function ReviewerHistory(props: Props) {
  return <HistoryWindow key={props.project} {...props} />;
}
