import { useState } from "react";
import {
  basis,
  exampleWindows,
  fableNote,
  isAged,
  readingIssue,
  scenarioStart,
  untilReturn,
  type Snapshot,
} from "../lib/conductor";
import { formatDurationShort } from "../lib/format-duration";
import { cn } from "../lib/utils";

const spans = [0.5, 2, 8, 24] as const;
const columns = "grid grid-cols-2 sm:grid-cols-[1.2fr_1fr_1.4fr_1fr] gap-x-2 gap-y-2 items-center";
const secondary = "text-xs text-muted-foreground";
const date = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const rate = (value: number, aged: boolean) =>
  value === 0
    ? aged
      ? "Empty when last seen"
      : "Already empty"
    : (value < 0.01 ? "<0.01" : value.toLocaleString(undefined, { maximumFractionDigits: 2 })) +
      " pts/h";

function Windows({ snapshot, hours, time }: { snapshot: Snapshot; hours: number; time: number }) {
  const demo = snapshot === exampleWindows;
  const { source, rows } = snapshot;
  const dated = basis(rows, time);
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-y bg-muted/40 px-2 py-1.5 text-xs">
        <strong>{source}</strong>
        {(dated !== null || snapshot.assessedAt !== undefined) && (
          <span className="text-muted-foreground">
            {dated ?? "Assessed " + date(snapshot.assessedAt ?? time)}
          </span>
        )}
        {demo && <span>Illustrative timing</span>}
      </div>
      {rows.map((row) => {
        const issue = readingIssue(row, time);
        const { due } = untilReturn(row, hours, time);
        const reset = row.resetAt;
        const remaining = reset == null ? null : reset - time;
        const age = row.observedAt == null ? null : time - row.observedAt;
        const note = fableNote(row, rows, time);
        return (
          <div
            key={row.label}
            className={cn(columns, "border-b border-border/60 py-2 px-2 text-sm")}
          >
            <div className="font-medium">
              {row.label}
              {!demo && (
                <div
                  className={secondary}
                  title={row.observedAt ? date(row.observedAt) : undefined}
                >
                  {age === null || age < 0
                    ? "Time unknown"
                    : "Measured " + formatDurationShort(age) + " ago"}
                </div>
              )}
            </div>
            <div className="text-right sm:text-left">
              <span className="font-mono">
                {row.left === null
                  ? "Unknown"
                  : row.left.toLocaleString(undefined, { maximumFractionDigits: 2 }) +
                    (issue || isAged(row, time) ? "% last seen" : "% left")}
              </span>
              {issue && <div className="text-xs text-warn-amber">{issue}</div>}
            </div>
            <div>
              <span>
                {remaining === null
                  ? "Renewal unknown"
                  : remaining <= 0
                    ? "Renewal unverified"
                    : issue
                      ? "Last schedule"
                      : "In " + formatDurationShort(remaining)}
              </span>
              {!demo && reset != null && <div className={secondary}>{date(reset)}</div>}
            </div>
            <div className="text-right text-xs">
              {due === null ? "Unverified" : due ? "In period" : "Later"}
            </div>
            {note && <div className={cn(secondary, "col-span-full")}>{note}</div>}
          </div>
        );
      })}
    </div>
  );
}

interface Renewal {
  name: string;
  duration?: number;
  resetAt?: number | null;
  due: boolean | null;
  issue?: string;
}

// Every listed renewal time is mentioned, so the summary never says there is none
// beside a row that shows one. A time from a reading with a problem is listed as
// last reported, apart from the schedules.
function renewalSummary(rows: Renewal[], hours: number, time: number) {
  const listed = rows.flatMap((row) =>
    row.resetAt == null ? [] : [{ ...row, resetAt: row.resetAt }]
  );
  if (!listed.length) return "No renewal times to compare.";
  const names = (items: Renewal[]) => items.map((row) => row.name).join(", ");
  const future = listed.filter((row) => row.resetAt > time).sort((a, b) => a.resetAt - b.resetAt);
  const ahead = future.filter((row) => !row.issue);
  const unverified = future.filter((row) => row.issue);
  const passed = listed.filter((row) => row.resetAt <= time);
  const soon = (row: { resetAt: number }) => row.resetAt - time <= hours * 3_600_000;
  const within = ahead.filter(soon);
  const period = "the next " + (hours === 0.5 ? "30 min" : hours + "h");
  const text: string[] = [];
  const [next] = ahead;
  if (within.length) {
    text.push("Scheduled to renew in " + period + ": " + names(within) + ".");
    const weekly = rows.filter((row) => row.duration === 10080 && row.due === false).length;
    if (weekly && within.every((row) => row.duration === 300)) {
      text.push(
        weekly === 1
          ? "The weekly allowance remains in effect."
          : weekly + " weekly allowances remain in effect."
      );
    }
  } else if (next) {
    const together = ahead.filter((row) => row.resetAt === next.resetAt);
    text.push(
      unverified.some(soon)
        ? "No verified renewal is scheduled in " + period + "."
        : "Nothing is scheduled to renew in " + period + ".",
      "Next scheduled: " + names(together) + ", " + date(next.resetAt) + "."
    );
  }
  if (passed.length)
    text.push("A scheduled renewal has passed for " + names(passed) + ". Check it.");
  if (unverified.length) {
    const reported = unverified.map((row) => row.name + ", " + date(row.resetAt));
    text.push("Last reported, not verified: " + reported.join("; ") + ".");
  }
  const dated = new Set([...passed, ...unverified].map((row) => row.name));
  if (rows.some((row) => row.due === null && !dated.has(row.name)))
    text.push("Some readings are unavailable.");
  return text.join(" ");
}

export function ConductorWindows({ snapshots, nowMs }: { snapshots: Snapshot[]; nowMs: number }) {
  const [hours, setHours] = useState<number>(2);
  const demo = !snapshots.length;
  const time = demo ? scenarioStart : nowMs;
  const visible = demo ? [exampleWindows] : snapshots;
  const results = visible.flatMap((snapshot) =>
    snapshot.rows.map((row) => ({
      name: row.label.startsWith(snapshot.source) ? row.label : snapshot.source + " · " + row.label,
      duration: row.durationMinutes,
      resetAt: row.resetAt,
      issue: readingIssue(row, time),
      aged: isAged(row, time),
      ...untilReturn(row, hours, time),
    }))
  );
  const known = results.filter((row) => row.due !== null).length;
  return (
    <section className="mt-5" aria-label="Renewal comparison">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Compare renewal times</h2>
        <div className="flex gap-1" aria-label="Look ahead">
          {spans.map((span) => (
            <button
              type="button"
              key={span}
              onClick={() => setHours(span)}
              aria-pressed={span === hours}
              className={cn(
                "rounded px-3 py-1.5 text-xs font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                span === hours && "bg-primary/15 text-primary"
              )}
            >
              {span === 0.5 ? "30 min" : span + "h"}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 mb-4 text-sm text-muted-foreground" aria-live="polite">
        {renewalSummary(results, hours, time)}
      </p>
      <div className={cn(columns, secondary, "hidden sm:grid px-2 pb-2")}>
        <span>Allowance</span>
        <span>Balance</span>
        <span>Scheduled renewal</span>
        <span className="text-right">Timing</span>
      </div>
      {visible.map((snapshot) => (
        <Windows key={snapshot.source} snapshot={snapshot} hours={hours} time={time} />
      ))}

      <p className={cn(secondary, "mt-2")}>
        Snapshots can’t show current speed, which session is spending, or whether a job will finish.
      </p>
      {known > 0 && (
        <details className="mt-2 border-b pb-3 text-sm">
          <summary className="cursor-pointer font-medium hover:text-primary">
            How fast would I have to spend to run out?
          </summary>
          <p className={cn(secondary, "my-3")}>
            These are calculated thresholds, not measured usage. Each rate would use the{" "}
            {results.some((row) => row.aged) ? "last seen" : "remaining"} balance in this period or
            the next scheduled renewal, whichever comes first. One point is 1% of that allowance.
          </p>
          {results.map(
            (row) =>
              row.pointsPerHour !== null && (
                <div
                  key={row.name}
                  className="grid grid-cols-[1fr_auto] sm:grid-cols-[1fr_8rem_9rem] items-center gap-x-3 py-1"
                >
                  <span>{row.name}</span>
                  <span className="text-right font-mono">{rate(row.pointsPerHour, row.aged)}</span>
                  <span className={cn(secondary, "col-span-2 sm:col-span-1 sm:text-right")}>
                    {row.due ? "Until renewal" : "Within period"}
                  </span>
                </div>
              )
          )}
        </details>
      )}
    </section>
  );
}
