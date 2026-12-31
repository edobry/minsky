import type { WorkLane } from "@minsky/shared/work-outlook";
import { localDateTime as local, timeLeft } from "../lib/conductor-allowance";
import type { ResetDay, ResetView } from "../lib/conductor-reset";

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

function deadlineLabel(view: ResetView) {
  if (view.bound === "at") return "Scheduled for";
  return view.bound === "by" ? "Due by" : "Announced reset ·";
}

function timing(view: ResetView, now: number) {
  if (view.confirmation === "observed") return "Reset confirmed on this account";
  if (view.status === "cancelled") return "Announcement cancelled";
  if (view.status === "confirmed") return "Public reset confirmed · Account reset unconfirmed";
  if (view.status === "expired") return "Reset unconfirmed · notice expired";
  if (view.deadline !== null && view.deadline <= now) return "Reset unconfirmed · deadline passed";
  if (view.deadline === null) return "No stated deadline";
  if (view.status === "uncertain") {
    const label = view.bound === "by" ? "Announced deadline ·" : deadlineLabel(view);
    return label + " " + local.format(view.deadline) + " · Timing unconfirmed";
  }
  return deadlineLabel(view) + " " + local.format(view.deadline);
}

function hasAnnouncement(
  view: ResetView,
  now: number
): view is ResetView & { announcedAt: number; sourceUrl: string } {
  return (
    view.status !== "none" &&
    view.asOf <= now &&
    view.announcedAt !== null &&
    view.announcedAt <= view.asOf &&
    !!view.sourceUrl
  );
}

// The public date can be known even when the account has no recent pace measurement.
export function upcomingReset(view: ResetView | undefined, now: number) {
  if (
    !view ||
    !hasAnnouncement(view, now) ||
    view.expiresAt === null ||
    view.expiresAt <= now ||
    (view.status !== "scheduled" && view.status !== "uncertain") ||
    view.confirmation === "observed" ||
    view.deadline === null ||
    view.deadline <= now
  )
    return undefined;
  return {
    at: view.deadline,
    bound: view.bound,
    uncertain: view.status === "uncertain" || view.confirmation === "unknown",
  };
}

// Keep the comparison with the binding limit, even when the notice is below the first screen.
export function resetImpact(view: ResetView, lane: WorkLane, now: number, reassessAt?: number) {
  if (!hasAnnouncement(view, now)) return null;
  const { deadline } = view;
  const compare =
    lane.route === "codex" &&
    lane.until !== null &&
    lane.until > now &&
    view.status === "scheduled" &&
    view.confirmation === "pending" &&
    (view.expiresAt === null || view.expiresAt > now) &&
    deadline !== null &&
    deadline > now &&
    (lane.state === "available" || lane.state === "low") &&
    (lane.kind === "runs-out" || lane.kind === "on-pace");
  if (!compare) return null;
  const moment =
    view.bound === "by"
      ? "the reset deadline"
      : view.bound === "at"
        ? "the scheduled reset"
        : "the announced reset";
  const covered = lane.until >= deadline;
  const recheck = !covered && lane.kind === "on-pace" && lane.until === reassessAt;
  if (!covered && lane.kind !== "runs-out" && !recheck) return null;
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      {recheck ? (
        <span>
          Recheck the 5h limit at{" "}
          <time data-recheck="" dateTime={new Date(lane.until).toISOString()}>
            {local.format(lane.until)}
          </time>
          . Coverage through {moment} is unknown.
        </span>
      ) : covered ? (
        <span className="font-medium">Should last through {moment}.</span>
      ) : (
        <strong className="text-warn-amber">
          May run out {timeLeft(deadline - lane.until)} before {moment}.
        </strong>
      )}
      <a
        className="inline-flex flex-wrap items-baseline gap-x-1 underline underline-offset-2"
        href={view.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
      >
        <time data-comparison-time="" dateTime={new Date(deadline).toISOString()}>
          {deadlineLabel(view)} {local.format(deadline)}
        </time>
        <span>· @thsottiaux</span>
      </a>
    </span>
  );
}

// The date is already a Pacific calendar day. Format it as written, not in the viewer's zone.
const calendarDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});

/** A day without an hour stays a sentence. Nothing on the time scale can mark it honestly. */
export function CodexResetDay({ day }: { day: ResetDay }) {
  return (
    <span className="block">
      <span className="font-medium text-foreground">
        Reset announced for{" "}
        <time dateTime={day.date}>{calendarDay.format(Date.parse(day.date))}</time>, Pacific time.
        No hour given.
      </span>{" "}
      Unconfirmed on this account.{" "}
      <a
        href={day.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-2"
      >
        @thsottiaux
      </a>
    </span>
  );
}

/** The overview retains the dated attribution without the planning controls. */
export function CodexResetSummary({ view, now }: { view: ResetView; now: number }) {
  if (!hasAnnouncement(view, now)) return null;
  return (
    <p className="text-sm leading-5">
      Codex reset · <span>{timing(view, now)}</span>{" "}
      <a
        href={view.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-2"
      >
        @thsottiaux
      </a>
      {upcomingReset(view, now) && <span className="block">Awaiting account confirmation</span>}
    </p>
  );
}

export function CodexResetOutlook({
  view,
  now,
  lane,
  adjacent = false,
  compared = false,
}: {
  view: ResetView;
  now: number;
  lane?: WorkLane;
  /** The attributed announcement is already next to the measured Codex run-out. */
  /** The chart already labels the announcement next to its weekly renewal. */
  adjacent?: boolean;
  compared?: boolean;
}) {
  if (!hasAnnouncement(view, now)) return null;
  const { expiresAt, usablePoints, deadline } = view;
  const current =
    view.status === "scheduled" &&
    view.confirmation !== "observed" &&
    (expiresAt === null || expiresAt > now) &&
    deadline !== null &&
    deadline > now;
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
      className={adjacent ? "pt-0.5 text-xs" : "border-b py-4 text-sm"}
    >
      <div
        className={
          adjacent
            ? "flex flex-wrap justify-between gap-x-3 gap-y-1"
            : "grid gap-3 lg:grid-cols-[1.5fr_1fr] lg:gap-6"
        }
      >
        <div className={adjacent ? "flex flex-wrap items-baseline gap-x-2" : "space-y-1"}>
          <div className="flex items-baseline gap-2">
            <h2 className={adjacent ? "sr-only" : "font-semibold"}>
              {compared ? "Codex pace" : "Codex reset"}
            </h2>
            {!compared && (
              <a
                className="text-xs text-muted-foreground underline underline-offset-2"
                href={view.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                @thsottiaux
              </a>
            )}
          </div>
          {!compared && (
            <p className={adjacent ? "sr-only" : "font-medium tabular-nums"}>{timing(view, now)}</p>
          )}
          {view.confirmation !== "observed" &&
            (view.status === "scheduled" || view.status === "uncertain") &&
            deadline !== null &&
            deadline > now && (
              <p className="text-xs text-muted-foreground">Awaiting account confirmation</p>
            )}
          {lane && resetImpact(view, lane, now)}
          {current && (
            <p
              className={
                adjacent
                  ? view.confirmation !== "pending" || usablePoints === null || expiresAt === null
                    ? "sr-only"
                    : "text-foreground"
                  : "mt-2"
              }
            >
              {view.confirmation !== "pending" || usablePoints === null || expiresAt === null ? (
                "No estimate for extra work"
              ) : (
                <>
                  <strong>
                    Up to {points(Math.floor(usablePoints * 10) / 10)}% of the Codex week
                  </strong>{" "}
                  for extra work until{" "}
                  <span className="whitespace-nowrap">
                    {local.format(Math.min(expiresAt, deadline))}.
                  </span>
                </>
              )}
            </p>
          )}
        </div>
        <div
          className={
            adjacent
              ? "flex flex-wrap items-baseline gap-x-3 text-foreground"
              : "border-t pt-2 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0"
          }
        >
          {" "}
          {!showPace && applied && (
            <p className="mt-1">
              Last confirmed pace · {pace[applied]}
              {issued && ` · ${issued}`}
            </p>
          )}
          {showPace && (
            <>
              <div className={adjacent ? "flex flex-wrap gap-x-3" : "grid grid-cols-2 gap-2"}>
                <strong>
                  <span
                    className={
                      adjacent
                        ? "text-muted-foreground font-normal"
                        : "block text-xs text-muted-foreground font-normal"
                    }
                  >
                    In use{" "}
                  </span>
                  {active && applied ? pace[applied] : "Unconfirmed"}
                </strong>
                <span>
                  <span
                    className={
                      adjacent ? "text-muted-foreground" : "block text-xs text-muted-foreground"
                    }
                  >
                    Recommended{" "}
                  </span>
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
                  <span className="text-muted-foreground text-xs">Instruction issued {issued}</span>
                </p>
              )}
            </>
          )}
        </div>
      </div>
      <details className={adjacent ? "text-muted-foreground" : "mt-2 text-muted-foreground"}>
        <summary className="cursor-pointer py-1 text-xs font-medium hover:text-foreground">
          Reset details
        </summary>
        <div className="space-y-1 break-words">
          <p className="text-foreground">{view.reason}</p>
          <p>Recommendation as of {local.format(view.asOf)}</p>
          {showPace && (
            <p>
              In use shows the supervisor’s confirmed instruction. Recommended shows Conductor’s
              advice, even when reset timing is uncertain. A dated slowdown can limit background
              minutes each hour. This adds no quota and does not guarantee a start.
            </p>
          )}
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
