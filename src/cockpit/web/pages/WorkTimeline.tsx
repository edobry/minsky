import type { WorkLane, WorkRoute } from "@minsky/shared/work-outlook";
import { cn } from "../lib/utils";
import { FIVE_HOURS } from "../lib/conductor-allowance";

export const serviceNames: Record<WorkRoute, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Antigravity · Gemini",
  other: "Antigravity · Other models",
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const muted = "text-xs text-muted-foreground";
const order: WorkRoute[] = ["claude", "codex", "gemini", "other"];
export function duration(ms: number) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "<1 min";
  if (ms < HOUR) return minutes + " min";
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24)
    return Math.floor(hours / 24) + "d" + (hours % 24 ? " " + (hours % 24) + "h" : "");
  return hours + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
}
const localTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});

function label(lane: WorkLane, now: number) {
  if (lane.state === "held") return "Paused by budget";
  if (lane.state === "empty") return "Out of quota";
  if (lane.state === "unknown") return "Unconfirmed";
  if (lane.until === null) return lane.state === "low" ? "Low · time unknown" : "Time unknown";
  const horizon = duration(lane.until - now);
  const constraint = lane.durationMinutes === FIVE_HOURS ? "5h limit" : "Week";
  if (lane.kind === "on-pace") return "Renews in " + horizon;
  return (
    <>
      {constraint} runs out{" "}
      <strong className="whitespace-nowrap">{localTime.format(lane.until)}</strong>
      <span className="block font-normal">In {horizon} at this pace</span>
    </>
  );
}
export function WorkTimeline({
  lanes,
  now,
  primary,
  renewals,
}: {
  lanes: readonly WorkLane[];
  now: number;
  primary: WorkRoute | null;
  renewals: Partial<Record<WorkRoute, number>>;
}) {
  const ordered = order.flatMap((route) => lanes.filter((l) => l.route === route));
  const measured = ordered.filter((l) => l.until !== null);
  const max = measured.length
    ? Math.max(...measured.map((l) => (l.until ?? now) - now), HOUR)
    : Math.max(DAY, ...Object.values(renewals).map((t) => t - now));
  // Even intervals in hours, then days. Renewals past the axis have explicit edge labels.
  const step = Math.ceil(max / (4 * (max > 2 * DAY ? DAY : HOUR))) * (max > 2 * DAY ? DAY : HOUR);
  const end = now + 4 * step;
  const x = (at: number) => Math.min(100, Math.max(0, ((at - now) / (end - now)) * 100)) + "%";
  return (
    <figure
      aria-label="Time at current usage"
      className="mt-4 rounded-xl border bg-card p-3 sm:p-5"
    >
      <figcaption className="flex justify-between items-baseline gap-2">
        <span className="font-semibold">Time at current usage</span>
        <span className={muted}>
          {measured.length} of {ordered.length} estimated
        </span>
      </figcaption>
      <div className={cn(muted, "mt-4 flex justify-between tabular-nums")}>
        <span>Now</span>
        {[1, 2, 3, 4].map((i) => (
          <span key={i}>+{duration(i * step)}</span>
        ))}
      </div>
      <ul className="space-y-4 mt-2">
        {ordered.map((l) => {
          const renew = l.resetAt ?? renewals[l.route];
          const unavailable = l.state === "empty" || l.state === "held";
          const color =
            l.state === "low"
              ? "text-warn-amber"
              : unavailable
                ? "text-warn-red"
                : l.route === primary
                  ? "text-primary"
                  : "text-foreground";
          return (
            <li key={l.route} aria-label={serviceNames[l.route]}>
              <div className="flex items-baseline justify-between gap-2 text-sm font-medium">
                <span>{serviceNames[l.route]}</span>
                <span className={cn("text-right text-xs tabular-nums", color)}>
                  {label(l, now)}
                  {renew != null && renew > end ? (
                    <span className="block text-muted-foreground font-normal">
                      Renewal beyond chart · {duration(renew - now)} →
                    </span>
                  ) : (
                    l.until === null &&
                    renew != null &&
                    renew > now && (
                      <span className="mt-0.5 block text-muted-foreground font-normal">
                        Renews in {duration(renew - now)}
                      </span>
                    )
                  )}
                </span>
              </div>
              <div aria-hidden="true" className="relative mt-1.5 h-2 rounded-sm bg-foreground/5">
                {[1, 2, 3].map((i) => (
                  <span
                    key={i}
                    className="absolute inset-y-0 border-l border-foreground/20"
                    style={{ left: i * 25 + "%" }}
                  />
                ))}
                {l.until !== null && (
                  <div
                    style={{ width: x(l.until) }}
                    className={cn("absolute inset-y-0 left-0 rounded-sm bg-current", color)}
                  />
                )}
                {renew && renew > now && renew <= end && (
                  <span
                    className="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-foreground bg-card"
                    style={{ left: x(renew) }}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <p className={cn(muted, "mt-4")}>
        Bars show how long each allowance can last at its own pace. ◇ marks renewal. Blank tracks
        have no time estimate.
      </p>
    </figure>
  );
}
