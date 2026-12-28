import { useRef, useState } from "react";
import { focusInReviewer } from "./reviewer-focus";
import { ErrorState } from "../components/ErrorState";
import { LoadingState } from "../components/LoadingState";
import { PaginationBar } from "../components/PaginationBar";
import { Button } from "../components/ui/button";
import { HistoryRow, LatestRecord, columns, recordKey } from "./ReviewerHistoryRow";
import { SearchForm } from "./ReviewerHistoryFilters";
import { TrendsPanel, quantity } from "./ReviewerTrends";
import {
  PAGE_SIZE,
  useReviewerHistory,
  type Filters,
  type HistoryRequest,
  type Period,
} from "./reviewer-history-query";

const muted = "text-xs text-subtle dark:text-muted-foreground";
const action = "h-8 px-3 text-xs";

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
  const opener = useRef<HTMLButtonElement | null>(null);
  const history = results.data;
  // The API orders records newest first. A filtered or stale page cannot
  // identify the most recent record for this period.
  const latest =
    page === 1 && !isFiltered && !base.isError && !results.isError ? history?.rows[0] : undefined;
  function toggle(key: string, trigger: HTMLButtonElement) {
    opener.current = trigger;
    setDetail(detail === key ? undefined : key);
  }
  function close() {
    setDetail(undefined);
    focusInReviewer(opener.current);
  }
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
        className="col-span-full min-w-0 space-y-3 rounded-lg border bg-card p-3 sm:p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            ref={top}
            className="scroll-mt-4 text-base font-semibold"
            id="reviewer-history"
            tabIndex={-1}
          >
            History
          </h2>
          {latest && (
            <LatestRecord
              row={latest}
              expanded={detail === recordKey(latest)}
              toggle={(trigger) => toggle(recordKey(latest), trigger)}
            />
          )}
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
                focusInReviewer(top.current, "start");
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
                      className={`${columns} hidden border-b lg:grid ${muted}`}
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
                        const key = recordKey(row);
                        return (
                          <HistoryRow
                            key={key}
                            row={row}
                            expanded={key === detail}
                            toggle={(trigger) => toggle(key, trigger)}
                            close={close}
                          />
                        );
                      })}
                    </ul>
                    <PaginationBar
                      page={page}
                      pageCount={Math.ceil(total / PAGE_SIZE)}
                      onPage={(target) => {
                        moveTo(target);
                        focusInReviewer(top.current, "start");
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
