import { useMemo } from "react";
import { LoadingState } from "../components/LoadingState";
import type { PlanReading } from "../lib/conductor-plan";
import { pct } from "../lib/conductor-plan-format";
import { pictureOf } from "../lib/conductor-plan-picture";
import { planView, type Line } from "../lib/conductor-plan-words";
import { cn } from "../lib/utils";
import { ConductorPlanPicture } from "./ConductorPlanPicture";

const eyebrow = "font-mono text-[11px] uppercase tracking-widest text-muted-foreground";
const columns = "lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-12";
// A link is at least 44 px high, so it can be hit with a thumb, and stands on a line of its
// own: after a sentence that ends the line's text it would otherwise touch the last word.
const link =
  "flex w-fit min-h-11 items-center rounded-sm text-primary underline underline-offset-4 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function Row({ label, line, need = false }: { label: string; line: Line; need?: boolean }) {
  const you = label === "You";
  return (
    <div className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 border-b py-3 lg:grid-cols-[6rem_minmax(0,1fr)]">
      <dt className={cn(eyebrow, "pt-1")}>{label}</dt>
      <dd
        data-need={need || undefined}
        className={cn(
          "leading-snug",
          you && "font-semibold",
          // The warning colour marks only what needs the principal, and "can't tell".
          need && "text-warn-amber",
          line.dim && "text-muted-foreground"
        )}
      >
        {line.text}
        {line.detail && (
          <span className="mt-0.5 block text-sm font-normal text-muted-foreground">
            {line.detail}
          </span>
        )}
        {line.link && (
          <a className={cn(link, "font-normal")} href={line.link.href}>
            {line.link.label}
          </a>
        )}
      </dd>
    </div>
  );
}

export function ConductorPlan({
  reading,
  loading,
  nowMs,
  timeZone,
}: {
  reading: PlanReading | null;
  loading: boolean;
  nowMs: number;
  /** The reader's time zone; the browser's when left out. */
  timeZone?: string;
}) {
  const clock = useMemo(() => ({ now: nowMs, timeZone }), [nowMs, timeZone]);
  const view = useMemo(() => (reading ? planView(reading, clock) : null), [reading, clock]);
  const picture = useMemo(
    () => (reading?.state === "read" ? pictureOf(reading.read, clock) : null),
    [reading, clock]
  );
  if (!view) return loading ? <LoadingState message="Reading the plan…" /> : null;
  const read = reading?.state === "read" ? reading.read : null;
  const point = view.point;
  const named =
    read?.plan.state === "active" &&
    (!read.plan.validUntil.known || read.plan.validUntil.value > nowMs)
      ? read.plan.name
      : null;
  const expired =
    read?.plan.state === "active" &&
    read.plan.validUntil.known &&
    read.plan.validUntil.value <= nowMs;
  const current = picture?.state === "drawn" && !picture.old && picture.to > nowMs && !expired;
  const summary = !current
    ? picture?.state === "drawn"
      ? "The last reading no longer supports a current forecast."
      : "No weekly forecast available."
    : read?.verdict.value === "stopped-for-today"
      ? read.verdict.line === "today-limit"
        ? "Today’s Claude budget is spent. Conductor recommends a pause until tomorrow."
        : "Conductor recommends a pause to keep the remaining Claude allowance in reserve."
      : read?.verdict.value === "paused-by-five-hour-window"
        ? "Claude’s five-hour allowance is spent. " + view.verdict
        : point?.kind === "renews-with"
          ? `Claude could have ${point.leftRange} left at renewal, based on the gap to its ${pct(point.planPercent)} budget.`
          : view.verdict
              .replace(/^On plan\./, "Claude usage is on budget.")
              .replace(/^Ahead of plan\./, "Claude usage is above budget.")
              .replace(/^Behind plan\./, "Claude usage is below budget.");
  const cantTell = view.tone === "cant-tell";
  return (
    <section aria-label="The plan" data-tone={view.tone} className="border-b">
      {view.you.need && (
        <dl>
          <Row label="You" line={view.you} need />
        </dl>
      )}
      <details className="pb-1">
        <summary className="cursor-pointer py-3 text-sm font-medium hover:text-primary">
          Claude budget and usage history
        </summary>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {named && <span>Claude budget · {named}</span>}
          <span className={cn("tabular-nums", view.stamp.old && "text-warn-amber")}>
            {view.stamp.text}
          </span>
        </div>
        {summary && (
          <p className="my-2 max-w-prose text-base font-medium leading-snug">{summary}</p>
        )}
        {picture?.state === "drawn" && picture.to > nowMs && !expired && (
          <ConductorPlanPicture picture={picture} clock={clock} />
        )}
        <details className="mt-2">
          <summary className="cursor-pointer py-2 text-sm text-muted-foreground">
            Forecast assumptions and history
          </summary>
          <div className="text-sm">
            <div>
              <h2 className={cn("mt-2 text-base font-medium", cantTell && "text-warn-amber")}>
                {view.verdict}
              </h2>
              <p className="mt-2 text-muted-foreground">{view.sub}</p>
              <dl className="mt-4 border-t">
                {!view.you.need && <Row label="You" line={view.you} />}
                {view.rows.map((row) => (
                  <Row key={row.label} label={row.label} line={row.line} />
                ))}
              </dl>
            </div>
            {picture?.state !== "drawn" && <ConductorPlanPicture picture={picture} clock={clock} />}
          </div>
          <div className={cn(columns, "mt-6")}>
            <ul aria-label="Levels" className="border-t">
              {view.levels.map((level) => (
                <li
                  key={level.name}
                  className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 border-b py-2.5 text-sm"
                >
                  <span className="font-medium">{level.name}</span>
                  <span className="text-muted-foreground">{level.text}</span>
                </li>
              ))}
            </ul>
            <section aria-label="Plans so far" className="mt-6 lg:mt-0">
              <h2 className={eyebrow}>Plans so far</h2>
              {view.plans.length > 0 ? (
                <ul className="mt-1">
                  {view.plans.map((plan) => (
                    <li
                      key={`${plan.name}-${plan.text}`}
                      className="border-b py-2 text-sm text-muted-foreground"
                    >
                      <span className="font-medium text-foreground">{plan.name}</span> · {plan.text}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 py-2 text-sm text-muted-foreground">{view.plansNote}</p>
              )}
            </section>
          </div>
        </details>
      </details>
    </section>
  );
}
