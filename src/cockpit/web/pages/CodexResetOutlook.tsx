import type { WorkLane } from "@minsky/shared/work-outlook";
import { duration } from "./WorkTimeline";
import type { ResetView } from "../lib/conductor-reset";

const local = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});
const pace = {
  hold: "On hold",
  reduced: "Slower",
  normal: "Normal",
  elevated: "Faster",
  push: "Full push",
};
const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
function points(value: number) {
  return value > 0 && value < 0.1 ? "<0.1" : amount.format(value);
}

function timing(view: ResetView, now: number) {
  if (view.confirmation === "observed") return "Reset confirmed on this account";
  if (view.status === "cancelled") return "Announcement cancelled";
  if (view.status === "confirmed") return "Public reset confirmed · Account reset unconfirmed";
  if (view.status === "expired") return "Reset unconfirmed · notice expired";
  if (view.deadline !== null && view.deadline <= now) return "Reset unconfirmed · deadline passed";
  if (view.deadline === null) return "No stated deadline";
  if (view.status === "uncertain")
    return "Announced deadline · " + local.format(view.deadline) + " · Timing unconfirmed";
  return "Due by " + local.format(view.deadline);
}

export function CodexResetOutlook({
  view,
  now,
  lane,
}: {
  view: ResetView;
  now: number;
  lane?: WorkLane;
}) {
  if (
    view.status === "none" ||
    view.asOf > now ||
    view.announcedAt === null ||
    view.announcedAt > view.asOf ||
    !view.sourceUrl
  )
    return null;
  const { expiresAt, usablePoints, deadline } = view;
  const current =
    view.status === "scheduled" &&
    view.confirmation !== "observed" &&
    (expiresAt === null || expiresAt > now) &&
    deadline !== null &&
    deadline > now;
  const compare =
    lane?.route === "codex" &&
    lane.until !== null &&
    lane.until > now &&
    view.status === "scheduled" &&
    view.confirmation === "pending" &&
    deadline !== null &&
    deadline > now &&
    (lane.state === "available" || lane.state === "low") &&
    (lane.kind === "runs-out" || lane.kind === "on-pace");
  // A disputed deadline can still have a live instruction. It cannot establish extra room.
  const active =
    view.status !== "cancelled" &&
    view.status !== "expired" &&
    (deadline === null || deadline > now) &&
    (expiresAt === null || expiresAt > now);
  const showPace =
    (active && view.status === "uncertain") ||
    (current && view.confirmation === "pending") ||
    view.confirmation === "observed";
  const applied =
    view.appliedAt != null && (view.appliedAt < view.announcedAt || view.appliedAt > view.asOf)
      ? null
      : view.applied;
  const issued = applied && view.appliedAt != null ? local.format(view.appliedAt) : null;
  const minutes = active && applied === "reduced" && issued ? view.appliedMinutesPerHour : null;
  return (
    <section
      aria-label="Codex reset"
      className="mb-4 rounded-lg border border-primary/25 bg-primary/5 px-4 py-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-semibold">
        <span>Codex reset</span>
        <span className="tabular-nums">{timing(view, now)}</span>
      </div>
      <p className="mt-1 text-muted-foreground">
        <a className="underline" href={view.sourceUrl} target="_blank" rel="noopener noreferrer">
          @thsottiaux
        </a>
        {view.confirmation !== "observed" &&
          (view.status === "scheduled" || view.status === "uncertain") &&
          deadline !== null &&
          deadline > now &&
          " · Awaiting account confirmation"}
      </p>
      {compare &&
        (lane.until >= deadline ? (
          <p className="mt-1 font-semibold">
            Should last through the announced reset at this pace.
          </p>
        ) : (
          lane.kind === "runs-out" && (
            <p className="mt-1 font-semibold text-warn-amber">
              At this pace, Codex runs out {duration(deadline - lane.until)} before the announced
              reset.
            </p>
          )
        ))}
      {current && (
        <p className="mt-2">
          {view.confirmation !== "pending" || usablePoints === null || expiresAt === null ? (
            "Extra room unknown"
          ) : (
            <>
              <strong>Up to {points(Math.floor(usablePoints * 10) / 10)}% of the Codex week</strong>{" "}
              for extra work until{" "}
              <span className="whitespace-nowrap">
                {local.format(Math.min(expiresAt, deadline))}.
              </span>
            </>
          )}
        </p>
      )}
      {!showPace && applied && (
        <p className="mt-1">
          Last confirmed pace · {pace[applied]}
          {issued && ` · ${issued}`}
        </p>
      )}
      {showPace && (
        <>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            <strong>
              <span className="text-muted-foreground font-normal">In use </span>
              {active && applied ? pace[applied] : "Unconfirmed"}
            </strong>
            <span>
              <span className="text-muted-foreground">Recommended </span>
              {pace[view.recommended]}
            </span>
          </div>
          {active && issued && (
            <p className="mt-1">
              {minutes != null && (
                <strong className="block tabular-nums">
                  {minutes} min/hour for background work
                </strong>
              )}
              <span className="text-muted-foreground">Instruction issued {issued}</span>
            </p>
          )}
          <p className="mt-1 text-muted-foreground">{view.reason}</p>
        </>
      )}
      <details className="mt-1 text-muted-foreground">
        <summary className="cursor-pointer py-1">Reset details</summary>
        <div className="space-y-1 break-words">
          <p>Recommendation as of {local.format(view.asOf)}</p>
          {showPace && (
            <p>
              In use shows the supervisor’s confirmed instruction. Recommended shows Conductor’s
              advice, even when reset timing is uncertain. A dated slowdown can limit background
              minutes each hour. This adds no quota and does not guarantee a start.
            </p>
          )}
          {!showPace && <p>{view.reason}</p>}
          {current && (
            <p>
              One point is 1% of the Codex weekly allowance. Extra room excludes the reserve for
              ordinary work.
            </p>
          )}
          {current && showPace && view.targetPointsPerHour !== null && (
            <p>Total target · {points(view.targetPointsPerHour)} weekly points per hour</p>
          )}
          {current && view.recentPointsPerHour !== null && (
            <p>Recent use · {points(view.recentPointsPerHour)} weekly points per hour</p>
          )}
          <p>Announced {local.format(view.announcedAt)}</p>
          {deadline !== null && (!current || view.status !== "scheduled") && (
            <p>Stated deadline · {local.format(deadline)}</p>
          )}
        </div>
      </details>
    </section>
  );
}
