import { useEffect, useRef, useState } from "react";
import {
  frameFor,
  KEPT_WORDS,
  keptTextBox,
  placeLabels,
  xOf,
  yOf,
  type Picture,
  type Pt,
} from "../lib/conductor-plan-picture";
import { moment, pct, weekdayShort, why, type Clock } from "../lib/conductor-plan-format";
import { cn } from "../lib/utils";

const TITLE = "Claude · The shared week";
/** The width assumed until the page has measured the room it has. */
const FIRST_WIDTH = 358;
/** A day's name is written only where its column has room for it. */
const DAY_NAME_ROOM = 26;
const axisText = "fill-muted-foreground font-mono text-[11px]";
const halo = "stroke-background [paint-order:stroke] [stroke-linejoin:round]";

// The picture is laid out in pixels, not scaled, so its labels keep their size at every width.
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(FIRST_WIDTH);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function Legend({ planned, projected }: { planned: boolean; projected: boolean }) {
  const mark = "mr-1.5 inline-block w-5 border-t-[3px] align-middle";
  return (
    <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span>
        <i className={cn(mark, "border-foreground")} />
        measured
      </span>
      {planned && (
        <span>
          <i className={cn(mark, "border-t-[1.5px] border-muted-foreground")} />
          planned usage
        </span>
      )}
      {projected && (
        <span>
          <i className={cn(mark, "border-dotted border-primary")} />
          projected usage
        </span>
      )}
    </p>
  );
}

/**
 * The week from its start to its renewal, 0 to 100% used. Three kinds of line only: measured
 * (solid, to now), the plan's course (thin) and this pace (a dotted band between the earliest
 * and the latest). Drawn by hand in SVG, as the page's other charts are.
 */
export function ConductorPlanPicture({
  picture,
  clock,
}: {
  picture: Picture | null;
  clock: Clock;
}) {
  const [ref, width] = useWidth();
  if (!picture || picture.state === "none") {
    const reason = picture
      ? `the week's renewal time is unknown: ${why(picture.reason)}`
      : "the plan can't be read";
    return (
      <section aria-label={TITLE} className="mt-6 lg:mt-0">
        <h3 className="sr-only">{TITLE}</h3>
        <p className="mt-1 text-sm text-muted-foreground">No picture: {reason}.</p>
      </section>
    );
  }
  const frame = frameFor(width);
  const x = (at: number) => xOf(frame, picture, at);
  const y = (percent: number) => yOf(frame, percent);
  const path = (line: readonly Pt[]) =>
    line.map(([at, percent]) => `${x(at).toFixed(1)},${y(percent).toFixed(1)}`).join(" ");
  const { from, to, now, band, keptAbove, measured } = picture;
  // The same box the labels are kept clear of, so the words stand where the layout reserved room.
  const kept = keptTextBox(picture, frame);
  const lastMeasured = measured.at(-1);
  const edges = [from, ...picture.midnights.filter((at) => at > from && at < to), to];
  const columns = edges.slice(0, -1).map((start, index) => [start, edges[index + 1] ?? to]);
  const caption =
    picture.old && lastMeasured
      ? `Nothing measured since ${moment(lastMeasured[0], clock)}.`
      : `Renews ${moment(to, clock)}.`;
  return (
    <section aria-label={TITLE} className="mt-6 lg:mt-0">
      <h3 className="sr-only">{TITLE}</h3>
      <p className="mt-0.5 text-sm text-muted-foreground">
        Claude’s shared weekly allowance · percent used. At 100%, this subscription has no weekly
        allowance left. {caption}
      </p>
      <div ref={ref}>
        <svg
          role="img"
          aria-label={`${TITLE}: measured, the plan and this pace over the week`}
          viewBox={`0 0 ${frame.width} ${frame.height}`}
          width={frame.width}
          height={frame.height}
          className="mt-2 block max-w-full"
        >
          {keptAbove !== null && (
            <>
              <rect
                className="fill-muted"
                x={x(from)}
                y={y(100)}
                width={x(to) - x(from)}
                height={y(keptAbove) - y(100)}
              />
              {kept && (
                <text
                  className="fill-muted-foreground text-[11px]"
                  x={kept.anchor === "end" ? kept.left + kept.width : kept.left}
                  y={kept.top + 12}
                  textAnchor={kept.anchor}
                >
                  {KEPT_WORDS}
                </text>
              )}
              <line
                className="stroke-muted-foreground"
                strokeDasharray="4 4"
                x1={x(from)}
                x2={x(to)}
                y1={y(keptAbove)}
                y2={y(keptAbove)}
              />
              <text className={axisText} x={frame.left - 6} y={y(keptAbove) + 4} textAnchor="end">
                {pct(keptAbove)}
              </text>
            </>
          )}
          {[0, 50, 100].map((percent) => (
            <g key={percent}>
              <line
                className="stroke-border"
                x1={x(from)}
                x2={x(to)}
                y1={y(percent)}
                y2={y(percent)}
              />
              <text className={axisText} x={frame.left - 6} y={y(percent) + 4} textAnchor="end">
                {pct(percent)}
              </text>
            </g>
          ))}
          {picture.midnights.map((at) => (
            <line
              key={at}
              className="stroke-border"
              x1={x(at)}
              x2={x(at)}
              y1={y(0)}
              y2={y(0) + 5}
            />
          ))}
          {columns.map(([start = from, end = to]) =>
            x(end) - x(start) < DAY_NAME_ROOM ? null : (
              <text
                key={start}
                className={axisText}
                x={(x(start) + x(end)) / 2}
                y={frame.height - 8}
                textAnchor="middle"
              >
                {weekdayShort((start + end) / 2, clock)}
              </text>
            )
          )}
          {picture.plan && (
            <polyline
              className="fill-none stroke-muted-foreground"
              strokeWidth={1.5}
              points={path(picture.plan)}
            />
          )}
          {band && band.slow.length > 1 && (
            <polygon
              className="fill-primary/15"
              points={path([...band.fast, ...[...band.slow].reverse()])}
            />
          )}
          {band &&
            [band.fast, band.slow].map((edge, index) => (
              <polyline
                key={index === 0 ? "fast" : "slow"}
                className="fill-none stroke-primary"
                strokeWidth={2}
                strokeDasharray="1.5 5"
                strokeLinecap="round"
                points={path(edge)}
              />
            ))}
          <polyline
            className={cn(
              "fill-none [stroke-linejoin:round]",
              picture.old ? "stroke-muted-foreground" : "stroke-foreground"
            )}
            strokeWidth={2.75}
            points={path(measured)}
          />
          {now >= from && now <= to && (
            <>
              <line
                className="stroke-foreground/50"
                x1={x(now)}
                x2={x(now)}
                y1={y(100)}
                y2={y(0)}
              />
              <text className={axisText} x={x(now)} y={frame.top - 8} textAnchor="middle">
                now
              </text>
            </>
          )}
          {lastMeasured && (
            <circle
              className="fill-foreground"
              cx={x(lastMeasured[0])}
              cy={y(lastMeasured[1])}
              r={4}
            />
          )}
          {placeLabels(picture, frame).map((box) => {
            const textX = box.anchor === "start" ? box.left : box.left + box.width;
            const [title, detail] = box.label.lines;
            return (
              <g key={`${box.label.at}-${title}`} data-plan-label={title}>
                <circle
                  className="fill-background stroke-foreground"
                  strokeWidth={1.5}
                  cx={x(box.label.at)}
                  cy={y(box.label.percent)}
                  r={3.5}
                />
                <text
                  className={cn(halo, "fill-foreground text-xs font-medium")}
                  strokeWidth={5}
                  x={textX}
                  y={box.top + 12}
                  textAnchor={box.anchor}
                >
                  {title}
                </text>
                <text
                  className={cn(halo, "fill-muted-foreground text-xs")}
                  strokeWidth={5}
                  x={textX}
                  y={box.top + 27}
                  textAnchor={box.anchor}
                >
                  {detail}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <Legend planned={!!picture.plan} projected={!!band} />
    </section>
  );
}
