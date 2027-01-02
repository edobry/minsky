import { useId } from "react";
import { FIVE_HOURS, WEEK } from "../lib/conductor-allowance";
import { projectedInterval, type FleetPace } from "../lib/conductor-fleet";
import type { PaceRead } from "../lib/conductor-plan";
import { windowOf } from "../lib/conductor-week";
import { ConductorFleetPace } from "./ConductorFleetPace";
import { ConductorRow, LINE_MS } from "./ConductorRow";
import type { RouteTiming } from "@minsky/shared/work-outlook";
import { atWorkerLimit, nativeDuration } from "./ConductorDuration";
import type { ComparisonLane } from "./WorkTimeline";

type Props = {
  items: ComparisonLane[];
  now: number;
  read: PaceRead | null;
  fleet?: FleetPace;
  claudeTiming?: RouteTiming;
};
const day = 24 * 3_600_000;
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });

/** Midnights inside the line, so that a mark can be read as a day without a date beside it. */
function midnights(now: number) {
  const first = new Date(now);
  first.setHours(24, 0, 0, 0);
  return Array.from({ length: 7 }, (_, i) => new Date(first).setDate(first.getDate() + i));
}

export function ConductorExecutive({ items: inputs, now, read, fleet, claudeTiming }: Props) {
  const id = useId();
  const active = fleet && projectedInterval(fleet, now);
  const items = inputs.map((item) => atWorkerLimit(item, read, now, claudeTiming));
  const duration = nativeDuration(items, now);
  const short = items.some((item) => windowOf(item, FIVE_HOURS)?.left != null);
  return (
    <>
      {fleet && active ? (
        <ConductorFleetPace data={fleet} active={active} now={now} native={duration} />
      ) : (
        (duration ?? <h1 className="sr-only">Capacity</h1>)
      )}
      <table
        aria-label="Provider capacity"
        aria-describedby={id}
        className="mt-3 block w-full table-fixed text-left md:table"
      >
        <thead className="sr-only text-xs text-muted-foreground md:not-sr-only">
          <tr>
            <th scope="col" className="w-[24%] py-2 font-medium">
              <span className="sr-only">Provider</span>
            </th>
            <th scope="col" className="w-[30%] py-2 pr-8 font-medium">
              Week left{short && <span className="font-normal"> · thin bar 5h</span>}
            </th>
            <th scope="col" className="relative py-2 font-medium">
              <span className="sr-only">Next seven days</span>
              <span aria-hidden className="relative block h-4 font-normal">
                {midnights(now).map((at) => (
                  <span
                    key={at}
                    className="absolute -translate-x-1/2"
                    style={{ left: `${(100 * (at + day / 2 - now)) / LINE_MS}%` }}
                  >
                    {at + day / 2 - now < LINE_MS - day / 4 && weekday.format(at)}
                  </span>
                ))}
              </span>
            </th>
          </tr>
        </thead>
        <tbody className="block md:table-row-group">
          {items.map((item) => (
            <ConductorRow
              key={item.entry.route}
              item={item}
              read={read}
              now={now}
              outside={!!active && !active.sources.some((s) => s.route === item.entry.route)}
              jobsPerHour={
                active?.sources.find((s) => s.route === item.entry.route)?.availableRate?.value
              }
              until={item.lane.until ?? undefined}
            />
          ))}
        </tbody>
      </table>
      <p id={id} className="sr-only">
        A bar shows how much of the week is left. The line covers the next seven days: a filled part
        projects recent use to a limit or a new check, and a mark is the next weekly renewal. The
        provider name opens the full details.
      </p>
    </>
  );
}
