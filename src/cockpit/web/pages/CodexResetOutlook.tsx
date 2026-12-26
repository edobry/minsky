import type { ResetView } from "../lib/conductor-reset";

const local = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});
const pace = { hold: "On hold", normal: "Normal", elevated: "Faster", push: "Full push" };
const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
function points(value: number) {
  return value > 0 && value < 0.1 ? "<0.1" : amount.format(value);
}

function timing(view: ResetView, now: number) {
  if (view.confirmation === "observed") return "Reset confirmed on this account";
  if (view.status === "cancelled") return "Announcement cancelled";
  if (view.status === "confirmed") return "Public reset confirmed · Account reset unconfirmed";
  if (view.status === "expired") return "Reset unconfirmed · forecast expired";
  if (view.deadline !== null && view.deadline <= now) return "Reset unconfirmed · deadline passed";
  if (view.status === "uncertain" || view.deadline === null) return "Timing uncertain";
  return "Due by " + local.format(view.deadline);
}

export function CodexResetOutlook({ view, now }: { view: ResetView; now: number }) {
  if (view.status === "none" || view.asOf > now) return null;
  const { forecast, gains, expiresAt, usablePoints, deadline } = view;
  const current =
    view.status === "scheduled" &&
    view.confirmation !== "observed" &&
    expiresAt !== null &&
    expiresAt > now &&
    deadline !== null &&
    deadline > now;
  const showRange =
    forecast &&
    forecast.late > now &&
    view.status === "scheduled" &&
    view.confirmation !== "observed";
  return (
    <section
      aria-label="Codex reset"
      className="mb-4 rounded-lg border border-primary/25 bg-primary/5 px-4 py-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-semibold">
        <span>Codex reset</span>
        <span className="tabular-nums">{timing(view, now)}</span>
      </div>
      {showRange && (
        <p className="mt-1 text-muted-foreground">
          Expected public confirmation · {local.formatRange(forecast.early, forecast.late)}
        </p>
      )}
      {current && (
        <>
          <p className="mt-2">
            {usablePoints === null ? (
              "Extra room unknown"
            ) : (
              <>
                <strong>{points(usablePoints)}% of the Codex week</strong> for extra work
              </>
            )}{" "}
            until{" "}
            <span className="whitespace-nowrap">
              {local.format(Math.min(expiresAt, deadline))}.
            </span>
          </p>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            <strong>
              <span className="text-muted-foreground font-normal">In use </span>
              {view.applied ? pace[view.applied] : "Unconfirmed"}
            </strong>
            <span>
              <span className="text-muted-foreground">Recommended </span>
              {pace[view.recommended]}
            </span>
          </div>
          <p className="mt-1 text-muted-foreground">{view.reason}</p>
        </>
      )}
      <details className="mt-1 text-muted-foreground">
        <summary className="cursor-pointer py-1">
          {gains ? "Evidence and gains" : "Reset details"}
        </summary>
        <div className="space-y-1 break-words">
          <p>As of {local.format(view.asOf)}</p>
          {!current && <p>{view.reason}</p>}
          {forecast && (
            <p>
              Based on {forecast.samples} past announcements. Typical public confirmation around{" "}
              {local.format(forecast.typical)}. Your account may refill earlier, later or not at
              all.
            </p>
          )}
          {(current || gains) && (
            <p>
              One point is 1% of the Codex weekly allowance. Extra room excludes the reserve for
              ordinary work.
            </p>
          )}
          {current && view.targetPointsPerHour !== null && (
            <p>Target · {points(view.targetPointsPerHour)} weekly points per hour</p>
          )}
          {current && view.recentPointsPerHour !== null && (
            <p>Recent use · {points(view.recentPointsPerHour)} weekly points per hour</p>
          )}
          {gains && (
            <p>
              Estimated extra use · {points(gains.extraPointsLow)}–{points(gains.extraPointsHigh)}{" "}
              weekly points
            </p>
          )}
          {view.announcedAt !== null && <p>Announced {local.format(view.announcedAt)}</p>}
          {view.sourceUrl && (
            <a
              className="inline-block underline"
              href={view.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Original announcement
            </a>
          )}
        </div>
      </details>
    </section>
  );
}
