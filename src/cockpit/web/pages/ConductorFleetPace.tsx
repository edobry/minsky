import type { ReactNode } from "react";
import { measuredDuration, type MeasuredDuration } from "../lib/conductor-duration";
import type { FleetInterval, FleetPace, FleetRate } from "../lib/conductor-fleet";
import {
  clockOptions,
  formatJobRate,
  localDateTime,
  perHour,
  timeLeft,
} from "../lib/conductor-allowance";
import { serviceNames } from "./WorkTimeline";

type Interval = FleetInterval;
type Constraint = NonNullable<FleetPace["firstConstraint"]>;
type Reason = NonNullable<Interval["reasons"]["availableRate"]>;
const labels = {
  availableRate: "Available",
  feasibleCeiling: "Feasible",
  effectivePace: "Pace set",
  observedRate: "Observed",
};
type Metric = keyof typeof labels;
const metrics: Metric[] = ["availableRate", "feasibleCeiling", "effectivePace", "observedRate"];
const colors: Record<Metric, string> = {
  availableRate: "text-muted-foreground",
  feasibleCeiling: "text-primary",
  effectivePace: "text-foreground",
  observedRate: "text-foreground",
};
const reasons: Record<Reason, string> = {
  missing: "has no reading",
  stale: "needs a newer reading",
  conflict: "has conflicting readings",
  unconverted: "has no conversion to this work",
  ineligible: "cannot run this work",
  "no-setting": "has no verified setting",
  "no-observation": "has no observed use",
  future: "has no observation yet",
  partial: "has incomplete coverage",
  "unknown-commitment": "has unmeasured commitments",
  "unknown-exempt": "has unmeasured exempt work",
  "plan-only": "has only a plan",
  "outside-period": "is outside the period",
};
const changes: Record<Constraint["limit"], string> = {
  reserve: "reaches its reserve",
  short: "reaches its 5-hour limit",
  week: "reaches its weekly limit",
  eligibility: "can no longer take this work",
};
const list = new Intl.ListFormat("en", { type: "conjunction" });
const when = localDateTime.format;
const clock = new Intl.DateTimeFormat(undefined, clockOptions);
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const range = (rate: FleetRate) =>
  rate.lower === rate.upper ? null : formatJobRate(rate.lower) + "–" + formatJobRate(rate.upper);
const value = (rate: FleetRate | null) => (rate ? formatJobRate(rate.value) : "Unknown");

function Clock({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{when(at)}</time>;
}

// The service owns the first sustained deficit. The page verifies the intervening
// evidence before calling the span continuous. A later forecast can't fill a hole.
function outlook(data: FleetPace, active: Interval, now: number) {
  const setting = active.effectivePace;
  if (!setting)
    return {
      title: "No verified pace setting",
      note:
        active.reasons.effectivePace === "plan-only"
          ? "A plan is recorded. Its application across Minsky is unconfirmed."
          : "The measured rate and provider targets are separate from a Minsky-wide setting.",
    };
  if (!setting.value)
    return { title: "Pace is set to zero", note: "Observed work is shown separately." };
  if (!active.feasibleCeiling)
    return {
      title: "Combined duration unknown",
      note:
        active.reasons.feasibleCeiling === "unknown-exempt"
          ? "Exempt work is unknown."
          : active.reasons.feasibleCeiling === "unknown-commitment"
            ? "Existing commitments are unknown."
            : "The available rates do not establish how much can run together.",
    };
  let cursor = now;
  for (const s of data.outlook) {
    if (s.endAt <= now) continue;
    const { feasibleCeiling: ceiling, effectivePace: target } = s;
    if (s.startAt > cursor || !ceiling || !target || target.value !== setting.value)
      return {
        title: "Coverage is unknown beyond " + when(cursor),
        note: "The forecast has a gap or the applied pace changes.",
      };
    if (s.startAt === data.firstUncoveredAt) {
      const short = target.value - ceiling.value;
      return {
        title:
          s.startAt <= now
            ? "The set pace exceeds projected capacity"
            : timeLeft(s.startAt - now) + " at the set pace",
        note: (
          <>
            From <Clock at={s.startAt} />, {formatJobRate(ceiling.value)} of {perHour(target.value)}{" "}
            can continue. {perHour(short)} short.
          </>
        ),
      };
    }
    if (ceiling.value < target.value)
      return {
        title: "Demand exceeds the forecast ceiling",
        note: (
          <>
            From <Clock at={s.startAt} />. A sustained shortfall is unconfirmed.
          </>
        ),
      };
    cursor = s.endAt;
  }
  return {
    title: timeLeft(cursor - now) + " covered in the forecast",
    note: (
      <>
        Forecast ends <Clock at={cursor} />. Later coverage is unknown.
      </>
    ),
  };
}

function Evidence({ data, active, now }: { data: FleetPace; active: Interval; now: number }) {
  const change = data.firstConstraint;
  const next = change && data.outlook.find((s) => s.startAt === change.at);
  const coverage = active.coverage;
  const exemptions = active.sources.flatMap((s) =>
    s.exemptRate && s.exemptRate.value > 0
      ? [serviceNames[s.route] + " · " + perHour(s.exemptRate.value) + " exempt"]
      : []
  );
  const subtotal = coverage.knownSubtotal;
  return (
    <div className="space-y-1 text-sm leading-5">
      {change && change.at >= now && next && (
        <p>
          <Clock at={change.at} /> · {serviceNames[change.route]} {changes[change.limit]}.
          {next.feasibleCeiling && <> The ceiling becomes {perHour(next.feasibleCeiling.value)}.</>}
        </p>
      )}
      {coverage.missing.length > 0 && (
        <p>
          {coverage.missing
            .map((m) => serviceNames[m.route] + " " + reasons[m.reason] + ".")
            .join(" ")}
          {subtotal && (
            <>
              {" "}
              {list.format(coverage.included.map((r) => serviceNames[r]))}
              {coverage.included.length === 1 ? " alone" : " combined"} · {perHour(subtotal.value)}.
            </>
          )}
        </p>
      )}
      {exemptions.length > 0 && <p>{list.format(exemptions)}. Already included in use.</p>}
    </div>
  );
}

function observedOutlook(duration: MeasuredDuration, now: number) {
  const { at, observed, kind } = duration;
  const remaining = timeLeft(at - now);
  if (kind === "idle") {
    return { title: "No jobs accepted", note: "Work in progress can still use capacity." };
  }
  if (kind === "through") {
    return {
      title: "At least " + remaining + " at current pace",
      note: (
        <>
          Coverage for {perHour(observed)} through <Clock at={at} />.
        </>
      ),
    };
  }
  if (kind === "uncertain") {
    return {
      title: at > now ? remaining + " before uncertainty" : "Current pace may exceed capacity",
      note: (
        <>
          The ranges for use and capacity overlap from <Clock at={at} />.
        </>
      ),
    };
  }
  return {
    title: at > now ? remaining + " at current pace" : "Current pace exceeds capacity",
    note: (
      <>
        <Clock at={at} /> · {formatJobRate(duration.feasible)} of {perHour(observed)} can continue.
        {kind === "limit" && (
          <>
            {" "}
            The forecast ends <Clock at={duration.until} /> with a shortfall. Later coverage is
            unknown.
          </>
        )}
        {kind === "unresolved" && (
          <>
            {" "}
            Projected shortfall through <Clock at={duration.until} />. Later coverage is unknown.
          </>
        )}
        {kind === "gap" && (
          <>
            {" "}
            Back to pace <Clock at={duration.returns} />.
          </>
        )}
      </>
    ),
  };
}

function Scale({
  data,
  series,
  measured,
}: {
  data: FleetPace;
  series: Interval[];
  measured: MeasuredDuration | null;
}) {
  const start = series[0]?.startAt ?? data.asOf;
  const end = series.at(-1)?.endAt ?? data.asOf;
  const maximum = Math.max(
    1,
    Math.ceil(
      series.reduce((top, slice) => Math.max(top, ...metrics.map((k) => slice[k]?.upper ?? 0)), 0)
    )
  );
  const x = (at: number) => (100 * (at - start)) / (end - start);
  const y = (v: number) => 100 - (100 * v) / maximum;
  const split = x(data.asOf);
  const continuing = measured && measured.at > data.asOf && measured.observed > 0 ? measured : null;
  const caption = "Measured use and projected capacity in reference jobs per hour";
  // Shade only the first continuous loss supported by the comparison.
  // A later low point cannot bridge a hole or an overlap in the ranges.
  const deficit = measured ? ("feasible" in measured ? measured.at : null) : data.firstUncoveredAt;
  const deficitEnd =
    measured?.kind === "gap"
      ? measured.returns
      : measured && "until" in measured
        ? measured.until
        : end;
  // Use the same scale as the plotted intervals. Keep clock labels apart on
  // the narrowest phone. The table retains every boundary, including close ones.
  const ticks: number[] = [];
  for (const at of [start, end, data.asOf, deficit, data.firstConstraint?.at]) {
    if (at != null && ticks.every((other) => Math.abs(x(other) - x(at)) >= 22)) ticks.push(at);
  }
  ticks.sort((a, b) => a - b);
  return (
    <div className="mt-4 mb-2 pl-9 pr-5">
      <div className="relative h-36 sm:h-48">
        {[0, 0.5, 1].map((fraction) => (
          <span
            key={fraction}
            className="absolute right-full mr-2 -translate-y-1/2 text-xs text-muted-foreground tabular-nums"
            style={{ top: (1 - fraction) * 100 + "%" }}
          >
            {formatJobRate(maximum * fraction)}
          </span>
        ))}
        <svg
          role="img"
          aria-label={
            continuing ? caption + ". Dotted line shows demand if current use continues." : caption
          }
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="size-full overflow-visible"
        >
          <rect x={split} y="0" width={100 - split} height="100" className="fill-primary/5" />
          {[0, 25, 50, 75, 100].map((at) => (
            <line
              key={at}
              x1={0}
              x2={100}
              y1={at}
              y2={at}
              className="stroke-border"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {series.map((s) => {
            const demand = measured?.observed ?? s.effectivePace?.value;
            const from = deficit === null ? null : Math.max(s.startAt, deficit);
            return (
              <g key={s.startAt}>
                {from !== null &&
                  from < s.endAt &&
                  s.endAt <= deficitEnd &&
                  s.feasibleCeiling &&
                  demand != null &&
                  s.feasibleCeiling.value < demand && (
                    <rect
                      className="fill-warn-amber/20"
                      x={x(from)}
                      y={y(demand)}
                      width={x(s.endAt) - x(from)}
                      height={y(s.feasibleCeiling.value) - y(demand)}
                    />
                  )}
                {metrics.map((k) => {
                  const rate = s[k];
                  if (!rate || rate.lower === rate.upper) return null;
                  return (
                    <rect
                      key={k}
                      data-range={k}
                      className={colors[k]}
                      x={x(s.startAt)}
                      width={x(s.endAt) - x(s.startAt)}
                      y={y(rate.upper)}
                      height={y(rate.lower) - y(rate.upper)}
                      fill="currentColor"
                      opacity={0.16}
                    />
                  );
                })}
              </g>
            );
          })}
          <line
            data-as-of=""
            x1={split}
            x2={split}
            y1={0}
            y2={100}
            className="stroke-muted-foreground"
            strokeDasharray="2 3"
            vectorEffect="non-scaling-stroke"
          />
          {deficit !== null && (
            <line
              x1={x(deficit)}
              x2={x(deficit)}
              y1={0}
              y2={100}
              className="stroke-warn-amber"
              strokeDasharray="4 3"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {metrics.map((k) => (
            <g key={k} className={colors[k]} stroke="currentColor">
              {series.map((s, index) => {
                const rate = s[k];
                if (!rate) return null;
                const prev = series[index - 1];
                const from = prev?.endAt === s.startAt ? prev[k] : null;
                const yPos = y(rate.value);
                return (
                  <g key={s.startAt}>
                    {from && from.value !== rate.value && (
                      <line
                        x1={x(s.startAt)}
                        x2={x(s.startAt)}
                        y1={y(from.value)}
                        y2={yPos}
                        strokeOpacity={0.65}
                        vectorEffect="non-scaling-stroke"
                      />
                    )}
                    <line
                      data-rate={k}
                      x1={x(s.startAt)}
                      x2={x(s.endAt)}
                      y1={yPos}
                      y2={yPos}
                      strokeDasharray={k === "effectivePace" ? "6 4" : undefined}
                      strokeWidth={k === "availableRate" ? 5 : k === "observedRate" ? 3 : 2}
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                );
              })}
            </g>
          ))}
          {continuing && (
            <line
              data-constant-use=""
              x1={split}
              x2={x(continuing.at)}
              y1={y(continuing.observed)}
              y2={y(continuing.observed)}
              className={colors.observedRate}
              stroke="currentColor"
              strokeWidth={2}
              strokeDasharray="1 5"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      </div>
      <div
        aria-hidden="true"
        data-time-axis=""
        className="relative mt-2 h-9 text-xs text-muted-foreground tabular-nums"
      >
        {ticks.map((at) => (
          <time
            key={at}
            dateTime={new Date(at).toISOString()}
            title={when(at)}
            className={
              "absolute top-0 -translate-x-1/2 whitespace-nowrap text-center " +
              (at === deficit ? "text-warn-amber" : at === data.asOf ? "text-foreground" : "")
            }
            style={{ left: x(at) + "%" }}
          >
            {clock.format(at)}
            <span className="block">
              {at === deficit
                ? "Shortfall"
                : at === data.asOf
                  ? "As of"
                  : at === data.firstConstraint?.at
                    ? "Limit"
                    : day.format(at)}
            </span>
          </time>
        ))}
      </div>
    </div>
  );
}

function AccessibleIntervals({ series }: { series: Interval[] }) {
  return (
    <div className="sr-only">
      <table aria-label="Pace by interval">
        <thead>
          <tr>
            <th>Period</th>
            <th>Available rate</th>
            <th>Feasible ceiling</th>
            <th>Applied setting</th>
            <th>Measured use</th>
          </tr>
        </thead>
        <tbody>
          {series.map((s) => (
            <tr key={s.startAt}>
              <th scope="row">
                <Clock at={s.startAt} /> to <Clock at={s.endAt} />
              </th>
              {metrics.map((k) => {
                const r = s[k];
                return (
                  <td key={k}>
                    {r
                      ? perHour(r.value) + (range(r) ? " · range " + range(r) : "")
                      : s.reasons[k] === "future"
                        ? "Future"
                        : "Unknown"}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ConductorFleetPace({
  data,
  active,
  now,
  native,
}: {
  native?: ReactNode;
  data: FleetPace;
  active: Interval;
  now: number;
}) {
  const past = data.history.at(-1);
  const series = [...data.history, ...data.outlook];
  const setting = outlook(data, active, now);
  const measured = measuredDuration(data, now);
  const decision = measured ? observedOutlook(measured, now) : setting;
  // Work in flight can consume quota before the first accepted result.
  const showNative = native && (!measured || measured.kind === "idle");
  // A setting by itself gives a horizontal line and no comparison. Keep it
  // beside the timed allowances without drawing an otherwise empty axis.
  if (!measured && native && !series.some((s) => s.availableRate || s.observedRate)) {
    return (
      <figure className="mb-3 space-y-2" aria-label="Pace across Minsky">
        <figcaption>{native}</figcaption>
        <div className="text-sm text-muted-foreground">
          {active.effectivePace && <p>Pace set · {perHour(active.effectivePace.value)}</p>}
          <Evidence data={data} active={active} now={now} />
        </div>
        <AccessibleIntervals series={series} />
      </figure>
    );
  }
  const meaning = {
    availableRate: "Independent rates",
    feasibleCeiling: "After shared limits",
    effectivePace: "Applied across Minsky",
    observedRate: past?.observedRate
      ? day.format(past.startAt) === day.format(past.endAt)
        ? clock.format(past.startAt) + " – " + clock.format(past.endAt)
        : when(past.startAt) + " – " + when(past.endAt)
      : "No measurement",
  };
  return (
    <figure className="mb-5 space-y-3 border-b pb-4" aria-label="Pace across Minsky">
      <figcaption className="space-y-1">
        {showNative ? (
          native
        ) : (
          <>
            <h1 className="text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">
              {decision.title}
            </h1>
            <p className="text-sm leading-5">{decision.note}</p>
          </>
        )}
        {(measured || native) && (
          <p className="text-xs text-muted-foreground">
            {showNative && measured?.kind === "idle" && "No jobs accepted in the last interval. "}
            {showNative && !active.feasibleCeiling ? "Partial work forecast" : setting.title}
            <span className="sr-only">. {setting.note}</span>
          </p>
        )}
        {active.startAt > data.asOf && (
          <p className="text-sm text-muted-foreground">
            Projected for <Clock at={active.startAt} /> to <Clock at={active.endAt} /> using the
            earlier reading.
          </p>
        )}
        <Evidence data={data} active={active} now={now} />
      </figcaption>
      <p className="text-sm text-muted-foreground">
        Reference jobs per hour · Work mix for{" "}
        {list.format(active.sources.map((s) => serviceNames[s.route]))} · As of{" "}
        <Clock at={data.asOf} />
      </p>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4">
        {metrics.map((k) => {
          const rate = k === "observedRate" ? (past?.observedRate ?? null) : active[k];
          return (
            <div className="min-w-0" key={k}>
              <dt className="flex items-center gap-2 text-sm font-medium">
                <span aria-hidden="true" className={colors[k]}>
                  <span
                    className={
                      k === "effectivePace"
                        ? "block w-4 border-t-2 border-dashed border-current"
                        : "block w-4 border-t-2 border-current"
                    }
                  />
                </span>
                {labels[k]}
              </dt>
              <dd className="text-xl font-semibold tabular-nums">{value(rate)}</dd>
              {rate && range(rate) && <dd className="text-sm tabular-nums">Range {range(rate)}</dd>}
              <dd className="text-xs leading-4 text-muted-foreground">{meaning[k]}</dd>
            </div>
          );
        })}
      </dl>
      <Scale data={data} series={series} measured={measured} />
      <AccessibleIntervals series={series} />
    </figure>
  );
}
