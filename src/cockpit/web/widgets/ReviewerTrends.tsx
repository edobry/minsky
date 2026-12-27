import { useRef, useState, type ReactNode } from "react";
import { ErrorState } from "../components/ErrorState";
import { LoadingState } from "../components/LoadingState";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import type { HistoryData, Period, useReviewerHistory } from "./reviewer-history-query";

type Totals = HistoryData["totals"];
const muted = "text-xs text-subtle dark:text-muted-foreground";
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

export function quantity(value: number | null) {
  return value === null ? "Unknown" : number.format(value);
}

export function seconds(ms: number | null) {
  return ms === null ? "Unknown" : `${number.format(ms / 1000)}s`;
}

export function estimate(value: number | null) {
  if (value === null) return "Unknown";
  if (value > 0 && value < 0.000001) return "<$0.000001";
  return usd.format(value);
}

function count(value: number, unit: string) {
  return `${quantity(value)} ${unit}${value === 1 ? "" : "s"}`;
}

function shortUtc(time: string) {
  return time.slice(0, 16).replace("T", " ");
}

interface SelectionProps {
  postedFrom?: string;
  selectInterval?: (from?: string) => void;
}

type ChartProps = { data: HistoryData; period: Period } & SelectionProps;
function PostedChart({ data, period, postedFrom, selectInterval }: ChartProps) {
  const { buckets, totals, from, until } = data;
  const [position, setPosition] = useState(buckets.length - 1);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const [hover, setHover] = useState<number>();
  const peak = Math.max(1, ...buckets.map((bucket) => bucket.posted));
  const active = hover ?? position;
  const breakdown = buckets.map(
    ({ approve, requestChanges, comment }) =>
      `${quantity(approve)} approved · ${quantity(requestChanges)} changes requested · ${quantity(comment)} commented`
  );
  const labels = buckets.map((bucket, i) => {
    const end = buckets[i + 1]?.from ?? until;
    return `${shortUtc(bucket.from)} – ${shortUtc(end)} UTC · ${quantity(bucket.posted)} posted`;
  });

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <strong className="text-base font-semibold tabular-nums">
          {count(totals.posted, "posted verdict")}
        </strong>
        <span className={muted}>
          {period === "24h" ? "1-hour" : "24-hour"} intervals
          {selectInterval && " · Select a bar to filter history"}
        </span>
      </div>
      <div
        role="group"
        aria-label="Posted verdicts by post time. Use the arrow keys to inspect each interval."
        className="flex h-24 items-end border-b bg-muted/30"
        onMouseLeave={() => setHover(undefined)}
      >
        {buckets.map((bucket, index) => (
          <button
            type="button"
            key={bucket.from}
            ref={(el) => {
              buttons.current[index] = el;
            }}
            className={cn(
              "flex h-full min-w-0 flex-1 items-end justify-center px-px focus-visible:z-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
              bucket.from === postedFrom && "bg-accent ring-1 ring-inset ring-primary"
            )}
            aria-label={`${labels[index]} · ${breakdown[index]}`}
            aria-pressed={selectInterval ? bucket.from === postedFrom : position === index}
            tabIndex={position === index ? 0 : -1}
            onFocus={() => {
              setHover(undefined);
              setPosition(index);
            }}
            onClick={() => {
              setPosition(index);
              selectInterval?.(postedFrom === bucket.from ? undefined : bucket.from);
            }}
            onMouseEnter={() => setHover(index)}
            onKeyDown={(event) => {
              const next = {
                ArrowLeft: index - 1,
                ArrowRight: index + 1,
                Home: 0,
                End: buckets.length - 1,
              }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              buttons.current[next]?.focus();
            }}
          >
            <span
              className={cn(
                "w-full max-w-10 rounded-t-sm bg-primary/60",
                active === index && "bg-primary"
              )}
              style={{
                height: `${(bucket.posted / peak) * 100}%`,
                minHeight: bucket.posted ? 1 : 0,
              }}
            />
          </button>
        ))}
      </div>
      <div className={cn("flex justify-between tabular-nums", muted)}>
        <span>{shortUtc(from)}</span>
        <span>{shortUtc(until)} UTC</span>
      </div>
      <div className="text-xs tabular-nums">
        <p>{labels[active] ?? "No intervals recorded"}</p>
        <p className={muted}>{breakdown[active]}</p>
      </div>
    </div>
  );
}

function Metric({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <dt className={muted}>{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
      {detail && <dd className={muted}>{detail}</dd>}
    </div>
  );
}

function TimingModels({ models }: { models: Totals["models"] }) {
  const known = models.reduce((sum, item) => sum + item.samples, 0);
  return (
    <div className="min-w-0 space-y-2">
      <h3 className="text-xs font-medium">Timing records by provider and model</h3>
      {known === 0 ? (
        <p className={muted}>No labels recorded</p>
      ) : (
        <ul className="space-y-2 text-xs">
          {[...models]
            .sort((a, b) => b.samples - a.samples)
            .map(({ provider, model, samples }) => (
              <li key={JSON.stringify([provider, model])}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="[overflow-wrap:anywhere]">
                    {provider ?? "Unknown"} / {model ?? "Unknown"}
                  </span>
                  <span className="tabular-nums">{quantity(samples)}</span>
                </div>
                <div className="mt-1 h-1 rounded bg-muted">
                  <div
                    className="h-full rounded bg-primary/70"
                    style={{ width: `${(samples / known) * 100}%` }}
                  />
                </div>
              </li>
            ))}
        </ul>
      )}
      <p className={muted}>
        Labels may reflect configuration. Records without either label are omitted.
      </p>
    </div>
  );
}

export function ReviewerTrends({ data, period, ...selection }: ChartProps) {
  const { totals, unavailable } = data;
  const { executionMs, findings, estimatedUsd } = totals;
  const missingFindings = unavailable.includes("findings");
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-[1.4fr_1fr_1fr]">
        <PostedChart data={data} period={period} {...selection} key={`${period}:${data.until}`} />
        <div className="space-y-2">
          <dl className="grid grid-cols-2 gap-3">
            <Metric label="Median execution" value={seconds(executionMs.median)} />
            <Metric label="P95 execution" value={seconds(executionMs.p95)} />
            <Metric
              label="Findings"
              value={missingFindings ? "Unavailable" : quantity(findings.total)}
              detail={!missingFindings && count(findings.samples, "sample")}
            />
            <Metric
              label="Estimated USD"
              value={estimate(estimatedUsd.total)}
              detail={
                <strong className="font-medium text-foreground">
                  {count(estimatedUsd.samples, "priced timing record")}
                </strong>
              }
            />
          </dl>
          <p className={muted}>{count(executionMs.samples, "execution sample")} · skips excluded</p>
        </div>
        <TimingModels models={totals.models} />
      </div>
      <dl className="grid grid-cols-2 gap-3 border-t pt-3 sm:grid-cols-3 lg:grid-cols-6">
        <Metric label="Approved" value={quantity(totals.approve)} />
        <Metric label="Changes requested" value={quantity(totals.requestChanges)} />
        <Metric label="Commented" value={quantity(totals.comment)} />
        <Metric label="Skipped" value={quantity(totals.skipped)} />
        <Metric label="Unknown outcome" value={quantity(totals.unknown)} />
        <Metric
          label="Retained latest failures"
          value={
            totals.retainedFailures === null ? "Unavailable" : quantity(totals.retainedFailures)
          }
        />
      </dl>
      <div className="space-y-2 border-t pt-3">
        <h3 className="text-xs font-medium">Measured tokens</h3>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ["Input", totals.inputTokens],
              ["Output", totals.outputTokens],
              ["Cached", totals.cachedTokens],
              ["Reasoning", totals.reasoningTokens],
            ] as const
          ).map(([label, measure]) => (
            <Metric
              key={label}
              label={label}
              value={quantity(measure.total)}
              detail={count(measure.samples, "sample")}
            />
          ))}
        </dl>
      </div>
      <p className={muted}>
        Verdicts use post time. Execution, tokens and estimates use timing records. Billing,
        request-to-post time and historical failure totals are unavailable. Open a record for
        observed passes.
      </p>
    </div>
  );
}

interface PanelProps extends SelectionProps {
  base: ReturnType<typeof useReviewerHistory>["base"];
  period: Period;
  onPeriod: (period: Period) => void;
  refresh: () => void;
}

export function TrendsPanel({ base, period, onPeriod, refresh, ...selection }: PanelProps) {
  return (
    <section aria-labelledby="reviewer-trends" className="space-y-3 rounded-md border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="scroll-mt-4 font-semibold" id="reviewer-trends" tabIndex={-1}>
          Trends
        </h2>
        <div
          role="group"
          aria-label="Period for trends and history"
          className="flex flex-wrap items-center gap-1"
        >
          {(["24h", "7d", "30d"] as const).map((item) => (
            <Button
              type="button"
              className="h-8 px-3 text-xs"
              key={item}
              aria-pressed={item === period}
              variant={item === period ? "default" : "outline"}
              onClick={() => onPeriod(item)}
            >
              {item}
            </Button>
          ))}
          <Button
            type="button"
            className="h-8 px-3 text-xs"
            variant="outline"
            disabled={base.isFetching}
            onClick={refresh}
          >
            Refresh history
          </Button>
        </div>
      </div>
      {base.isPending && <LoadingState message="Loading review history…" />}
      {base.isError && (
        <ErrorState
          message={base.data ? "Refresh failed. Showing stale history." : base.error.message}
        />
      )}
      {base.data && (
        <>
          {base.data.unavailable.length > 0 && (
            <p role="status" className={muted}>
              Partial history · unavailable sources · {base.data.unavailable.join(", ")}
            </p>
          )}
          <ReviewerTrends data={base.data} period={period} {...selection} />
        </>
      )}
    </section>
  );
}
