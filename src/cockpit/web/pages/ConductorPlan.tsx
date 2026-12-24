import { useMemo } from "react";
import { LoadingState } from "../components/LoadingState";
import type { PlanReading } from "../lib/conductor-plan";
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

/**
 * The plan view that opens the Conductor page: one verdict sentence, the one thing the principal
 * must do, four short rows, the picture of the week, the three levels and the plans so far.
 * It lays out what the read decided and computes no verdict of its own.
 */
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
  const cantTell = view.tone === "cant-tell";
  return (
    <section aria-label="The plan" data-tone={view.tone}>
      <p
        className={cn(
          "font-mono text-xs",
          view.stamp.old ? "text-warn-amber" : "text-muted-foreground"
        )}
      >
        {view.stamp.text}
      </p>
      <div className={cn(columns, "lg:items-start")}>
        <div>
          <h1
            className={cn(
              "mt-2 text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl",
              cantTell && "text-warn-amber"
            )}
          >
            {view.verdict}
          </h1>
          <p className="mt-2 max-w-prose text-muted-foreground">{view.sub}</p>
          <dl className="mt-4 border-t">
            <Row label="You" line={view.you} need={view.you.need} />
            {view.rows.map((row) => (
              <Row key={row.label} label={row.label} line={row.line} />
            ))}
          </dl>
        </div>
        <ConductorPlanPicture picture={picture} clock={clock} />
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
            <p className="mt-1 py-2 text-sm text-muted-foreground">
              {reading?.state === "read" ? "None recorded." : "Unknown: the plan can't be read."}
            </p>
          )}
        </section>
      </div>
    </section>
  );
}
