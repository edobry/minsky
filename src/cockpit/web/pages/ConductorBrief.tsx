import { useState } from "react";
import {
  basis,
  compareReset,
  elapsedPercent,
  exampleWindows,
  fableNote,
  fableUnknownReasons,
  fableUsable,
  isAged,
  readingIssue,
  resetOptions,
  scenarioStart,
  type PlanRow,
  type ResetTiming,
  type Snapshot,
} from "../lib/conductor";
import { formatDurationShort } from "../lib/format-duration";
import { cn } from "../lib/utils";

const small = "text-xs text-muted-foreground";
const number = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const percent = (n: number) => number(n) + "%";
const grid =
  "grid grid-cols-[1fr_auto] lg:grid-cols-[10rem_1fr_7rem_8rem] items-center gap-x-4 gap-y-1";
const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

// A whole or decimal number from zero to `max`. What is typed stays in the field
// while it is incomplete, and the last valid value stays in use. A value set from
// elsewhere, such as a chart column, replaces what was typed.
export function NumberField({
  id,
  value,
  max,
  step,
  className,
  onCommit,
}: {
  id: string;
  value: number;
  max: number;
  step: number;
  className?: string;
  onCommit: (value: number) => void;
}) {
  const [typed, setTyped] = useState<{ text: string; value: number } | null>(null);
  const draft = typed?.value === value ? typed.text : null;
  const valid = (n: number) => n >= 0 && n <= max && (step !== 1 || Number.isInteger(n));
  return (
    <input
      id={id}
      type="number"
      inputMode={step === 1 ? "numeric" : "decimal"}
      min={0}
      max={max}
      step={step}
      aria-invalid={draft !== null && !(draft !== "" && valid(Number(draft)))}
      className={cn(
        "rounded border bg-card px-2 py-1 text-right font-mono text-sm focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-warn-amber",
        className
      )}
      value={draft ?? String(value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => setTyped(null)}
      onChange={(e) => {
        const text = e.currentTarget.value;
        const next = text !== "" && valid(Number(text)) ? Number(text) : value;
        setTyped({ text, value: next });
        if (next !== value) onCommit(next);
      }}
    />
  );
}

function Allowance({
  row,
  time,
  demo,
  note,
}: {
  row: PlanRow;
  time: number;
  demo: boolean;
  note: string | null;
}) {
  const issue = readingIssue(row, time);
  const lastSeen = issue || isAged(row, time);
  const elapsed = elapsedPercent(row, row.observedAt ?? time);
  const used = row.left === null ? null : 100 - row.left;
  const ahead = elapsed !== null && used !== null && used > elapsed;
  return (
    <div className={cn(grid, "border-b border-border/70 py-2 text-sm")}>
      <div>
        {row.label}
        {!demo && (
          <div className={small}>
            {row.observedAt == null || row.observedAt > time
              ? "Time unknown"
              : "Measured " + formatDurationShort(time - row.observedAt) + " ago"}
          </div>
        )}
      </div>
      <div className="row-start-2 lg:row-auto">
        {issue || used === null ? (
          <span className="text-xs text-warn-amber">{issue ?? "Unknown usage"}</span>
        ) : (
          <div className="flex items-center gap-2">
            {elapsed !== null && (
              <span className="sr-only">{percent(elapsed)} of window elapsed</span>
            )}
            <div className="relative h-2 flex-1 bg-muted" aria-hidden>
              <div
                className={cn("h-full", ahead ? "bg-warn-amber" : "bg-primary")}
                style={{ width: used + "%" }}
              />
              {elapsed !== null && (
                <div
                  className="absolute -top-1 h-4 w-0.5 bg-foreground ring-1 ring-background"
                  style={{ left: elapsed + "%" }}
                />
              )}
            </div>
            <span className={cn(small, "w-20 text-right font-mono")}>{percent(used)} used</span>
          </div>
        )}
      </div>
      <div className="text-right font-mono">
        {row.left == null ? "Unknown" : percent(row.left) + (lastSeen ? " last seen" : " left")}
      </div>
      <div className="text-right text-xs">
        {row.resetAt == null
          ? "Renewal unknown"
          : row.resetAt <= time
            ? "Check renewal"
            : issue
              ? "Last schedule"
              : "In " + formatDurationShort(row.resetAt - time)}
        {!demo && row.resetAt != null && <div className={small}>{date(row.resetAt)}</div>}
      </div>
      {note && <div className={cn(small, "col-span-full")}>{note}</div>}
    </div>
  );
}

function MissingLimits({ snapshot }: { snapshot: Snapshot }) {
  const { source, rows } = snapshot;
  const missingShort = !rows.some((row) => row.durationMinutes === 300);
  const missingWeek = !rows.some((row) => row.durationMinutes === 10080);

  return (
    <>
      {" "}
      {(missingShort || missingWeek) && (
        <div className={cn(small, "px-2 py-2")}>
          {source} did not report {missingShort ? "a five-hour" : "a weekly"} allowance
          {missingShort && missingWeek ? " or a weekly allowance" : ""}. Its availability is
          unknown.
        </div>
      )}
    </>
  );
}

// The same answer for a fresh and an aged reading. An aged one is dated and put
// in the past tense, so a last known balance never reads as the current amount.
function headline(snapshots: Snapshot[], time: number) {
  const records = snapshots.flatMap((s) =>
    s.rows.map((row) => ({
      row,
      rows: s.rows,
      name: row.label.startsWith(s.source) ? row.label : s.source + " · " + row.label,
    }))
  );
  const current = records.filter(({ row }) => !readingIssue(row, time) && row.left !== null);
  const dated = (rows: PlanRow[], text: string) => {
    const note = basis(rows, time);
    return note ? note + ". " + text : text;
  };
  const empty = current.find(({ row }) => row.left === 0);
  if (empty)
    return [
      empty.name + (isAged(empty.row, time) ? " was last seen at zero." : " is exhausted."),
      dated(
        [empty.row],
        "Check the scheduled renewal below. Other limits may still apply after it renews."
      ),
    ];
  const blocked = records.filter((record) => !current.includes(record));
  // When the headline gives up, a Fable balance below still needs its reason.
  const fableReason = () => {
    const record = records.find(
      ({ row }) => row.scope === "model:fable" && row.durationMinutes === 10080 && row.left
    );
    const answer = record && fableUsable(record.rows, time);
    return answer && "unknown" in answer
      ? " How much Fable you can use is unknown because " +
          fableUnknownReasons[answer.unknown] +
          "."
      : "";
  };
  // Say what is actually wrong: none of these is cured by the reading's age.
  const reasons = [
    ...new Set(blocked.map(({ row }) => readingIssue(row, time) ?? "Unknown usage")),
  ];
  if (!current.length)
    return [
      "These limits can’t be compared right now.",
      reasons.join(", ") + ". The balances shown are the last reported values." + fableReason(),
    ];
  if (blocked.length)
    return [
      "Some limits are unknown.",
      dated(
        current.map(({ row }) => row),
        blocked.length +
          " of " +
          records.length +
          " readings can’t be compared (" +
          reasons.join(", ") +
          "). Only the other balances are shown against elapsed time." +
          fableReason()
      ),
    ];
  const fableRecord = current.find(
    ({ row }) => row.scope === "model:fable" && row.durationMinutes === 10080
  );
  if (fableRecord && fableRecord.row.left != null) {
    const { row: fable, rows } = fableRecord;
    // This account's own shared week, never another snapshot's.
    const shared = rows.find(
      (row) =>
        row.scope === "all" &&
        row.durationMinutes === 10080 &&
        row.left !== null &&
        !readingIssue(row, time)
    );
    const answer = fableUsable(rows, time);
    const fableAged = isAged(fable, time);
    const sharedAged = shared ? isAged(shared, time) : false;
    const aged = fableAged || sharedAged;
    const used = shared ? [fable, shared] : [fable];
    const sharedLeft =
      shared?.left == null
        ? ""
        : "The shared Claude limit " +
          (sharedAged ? "had " : "has ") +
          percent(shared.left) +
          " left.";
    const fiveHour = rows.some((row) => row.durationMinutes === 300)
      ? "A five-hour renewal leaves both weekly limits unchanged."
      : "";
    const sentences = (...parts: string[]) => parts.filter(Boolean).join(" ");
    if ("unknown" in answer)
      return [
        "How much Fable you can use is unknown.",
        dated(
          used,
          sentences(
            percent(fable.left ?? 0) +
              " of the Fable allowance " +
              (fableAged ? "was left at the last reading" : "is left") +
              ", but " +
              fableUnknownReasons[answer.unknown] +
              ".",
            sharedLeft,
            fiveHour
          )
        ),
      ];
    if (answer.binds === "shared" && shared?.left != null) {
      return [
        "The shared week " +
          (aged ? "limited" : "limits") +
          " Fable to " +
          number(answer.usable) +
          " more points" +
          (aged ? " at the last reading." : "."),
        dated(
          used,
          "Fable " +
            (fableAged ? "showed " : "shows ") +
            percent(fable.left ?? 0) +
            " left, but only " +
            percent(shared.left) +
            " of the shared week " +
            (sharedAged ? "was left" : "remains") +
            ". Other Claude work would reduce this further."
        ),
      ];
    }
    return [
      "All " +
        percent(answer.usable) +
        " of the Fable allowance " +
        (aged ? "was usable at the last reading." : "is usable."),
      dated(
        used,
        sentences(
          answer.binds === "both"
            ? "Both limits allow exactly the same amount."
            : "Fable’s own limit is the lower one.",
          sharedLeft,
          fiveHour
        )
      ),
    ];
  }
  const first = current
    .filter(({ row }) => row.resetAt != null)
    .sort((a, b) => (a.row.resetAt ?? 0) - (b.row.resetAt ?? 0))[0];
  if (first?.row.resetAt && first.row.left != null) {
    const elapsed = elapsedPercent(first.row, first.row.observedAt ?? time);
    return [
      first.name +
        (isAged(first.row, time)
          ? " had " + percent(first.row.left) + " left when last seen."
          : " has " + percent(first.row.left) + " left."),
      dated(
        [first.row],
        "Next scheduled renewal in " +
          formatDurationShort(first.row.resetAt - time) +
          ". " +
          (elapsed === null
            ? "Other windows keep their own schedules."
            : percent(100 - first.row.left) +
              " used with " +
              percent(elapsed) +
              " of the window elapsed.")
      ),
    ];
  }
  return [
    "No renewal time reported.",
    dated(
      current.map(({ row }) => row),
      "Balances are shown below. There’s no reliable time comparison yet."
    ),
  ];
}

type Comparison = NonNullable<ReturnType<typeof compareReset>>;

function timingNote(plan: Comparison, aged: boolean) {
  const weeklyBalance = aged ? "last seen weekly balance" : "current weekly balance";
  if (!plan.keep && !plan.first && plan.timing !== "none")
    return "This much work exceeds the weekly balance even after a reset. Neither sequence covers it.";
  if (!plan.keep)
    return (
      "This work exceeds the " +
      weeklyBalance +
      ". A later reset would come too late. The weekly limits cover up to " +
      number(plan.maxBefore) +
      " more Fable points before a reset."
    );
  if (plan.timing === "none")
    return "Only the balances shown count. The comparison assumes no reset will be spent.";
  if (plan.timing === "expires")
    return (
      "The reset would expire before the work ends. Using it first recovers " +
      number(plan.recovered) +
      " shared points. Waiting loses that option."
    );
  if (!plan.extra)
    return (
      "At this balance, one eligible reset would recover " +
      number(plan.recovered) +
      " shared points. Add some work to see how timing changes the result."
    );
  if (plan.timing === "later")
    return (
      "If you plan to redeem anyway, doing the work first restores " +
      number(plan.extra) +
      " extra shared points. Keeping the reset leaves " +
      percent(plan.keep.fable) +
      " of Fable for later."
    );
  return (
    "Doing the work first leaves " +
    number(plan.extra) +
    " more shared points after redemption than resetting first. This requires a reset that stays valid through the work."
  );
}

function ResetChoice({ rows, time, demo }: { rows: PlanRow[]; time: number; demo: boolean }) {
  const [timing, setTiming] = useState<ResetTiming>("unknown");
  const [demand, setDemand] = useState(demo ? 20 : 0);
  const plan = compareReset(rows, demand, timing, time);
  if (!plan)
    return (
      <p className={cn(small, "my-4")}>
        Reset comparison unavailable. It needs matching Fable and shared weekly readings with
        Fable’s share of the week, and a renewal that hasn’t passed.
      </p>
    );
  const dated = basis(
    rows.filter((row) => row.durationMinutes === 10080),
    time
  );
  const choices = [
    ["No reset", plan.keep, "Over limit"],
    ["Reset first", plan.first, timing === "none" ? "Unavailable" : "Over limit"],
    [
      "Work first, then reset",
      plan.last,
      timing === "expires" ? "Expired" : timing === "none" ? "Unavailable" : "Over limit",
    ],
  ] as const;
  return (
    <section className="my-6" aria-label="Fable reset comparison">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">When is a Fable reset worth using?</h2>
        <span className={small}>What if · Nothing will be redeemed</span>
      </div>
      {dated && <p className="mt-1 text-sm text-muted-foreground">{dated}</p>}
      <p className="mt-1 text-sm text-muted-foreground">
        Fable {dated ? "accounted" : "accounts"} for about {number(plan.recovered)} of the{" "}
        {number(100 - plan.before.shared)} shared weekly points used. An eligible reset restores
        that portion and refills Fable. The weekly renewal date stays the same.
      </p>
      <div className="mt-4 grid grid-cols-1 gap-5 rounded-md border bg-card p-4 lg:grid-cols-[2fr_3fr]">
        <div>
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <label htmlFor="fable-demand">Additional Fable points</label>
            <NumberField
              id="fable-demand"
              className="w-24"
              value={demand}
              max={100}
              step={0.1}
              onCommit={setDemand}
            />
          </div>
          <input
            className="mt-2 w-full cursor-pointer accent-primary"
            type="range"
            aria-label="Additional Fable points slider"
            min="0"
            max="100"
            step="0.1"
            value={demand}
            onChange={(e) => setDemand(e.currentTarget.valueAsNumber)}
          />
          <p className={small}>
            Uses {number(plan.extra)} shared points.{" "}
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => setDemand(plan.maxBefore)}
            >
              Try the {dated ? "last seen" : "current"} limit ({number(plan.maxBefore)})
            </button>
          </p>
          <fieldset className="mt-4">
            <legend className={small}>Assumed reset availability</legend>
            <div className="mt-2 grid grid-cols-2 gap-1">
              {(Object.keys(resetOptions) as ResetTiming[]).map((key) => (
                <button
                  type="button"
                  className={cn(
                    "rounded border px-1 py-2 text-xs hover:bg-accent",
                    timing === key && "border-primary bg-primary/10 text-primary"
                  )}
                  key={key}
                  aria-pressed={timing === key}
                  onClick={() => setTiming(key)}
                >
                  {resetOptions[key]}
                </button>
              ))}
            </div>
          </fieldset>
        </div>
        <div>
          <div className={cn(small, "mb-2")}>
            {timing === "unknown"
              ? "If a reset is available"
              : "Weekly balance after the same work"}
          </div>
          <table className="w-full text-right text-sm">
            <thead className={small}>
              <tr>
                <th className="text-left font-normal">Sequence</th>
                <th className="font-normal">Shared left</th>
                <th className="font-normal">Fable left</th>
              </tr>
            </thead>
            <tbody>
              {choices.map(([label, balance, reason]) => (
                <tr key={label} className="border-t">
                  <th scope="row" className="py-2 text-left font-normal">
                    {label}
                  </th>
                  {balance ? (
                    <>
                      <td className="font-mono">{percent(balance.shared)}</td>
                      <td className="font-mono">{percent(balance.fable)}</td>
                    </>
                  ) : (
                    <td className={small} colSpan={2}>
                      {reason}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          <p aria-live="polite" className="mt-2 text-sm">
            {timingNote(plan, dated !== null)}
          </p>
        </div>
      </div>
      <p className={cn(small, "mt-2 leading-relaxed")}>
        Weekly limits only. Assumes the same work before weekly renewal, no other usage and a{" "}
        {percent(plan.share * 100)} Fable share. Check the five-hour limit, offer terms and expiry
        in Claude before relying on a reset.
      </p>
    </section>
  );
}

export function ConductorBrief({
  snapshots,
  nowMs,
}: {
  snapshots: (Snapshot & { revision: number })[];
  nowMs: number;
}) {
  const demo = !snapshots.length;
  const time = demo ? scenarioStart : nowMs;
  const visible = demo ? [{ ...exampleWindows, revision: 0 }] : snapshots;
  const [title, detail] = headline(visible, time);
  const claude = visible.find((snapshot) =>
    snapshot.rows.some((row) => row.scope === "model:fable")
  );
  return (
    <>
      <section aria-label="Subscription capacity" className="mt-6">
        <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
        <p className="mb-5 mt-1 text-sm text-muted-foreground">{detail}</p>
        {visible.map((snapshot) => (
          <div key={snapshot.source} className="mb-3">
            <div className={cn(grid, "mb-1 border-b pb-2 text-xs text-muted-foreground")}>
              <strong className="text-foreground">{snapshot.source}</strong>
              <span className="row-start-2 lg:row-auto">Vertical mark = time elapsed</span>
              <span className="text-right">Balance</span>
              <span className="text-right">Scheduled renewal</span>
            </div>
            {snapshot.rows.map((row) => (
              <Allowance
                key={row.label}
                row={row}
                time={time}
                demo={demo}
                note={fableNote(row, snapshot.rows, time)}
              />
            ))}
            {!demo && <MissingLimits snapshot={snapshot} />}
          </div>
        ))}
        <div className={cn(small, "leading-relaxed")}>
          Amber means usage is ahead of even pace. This page cannot predict exhaustion or warn
          agents. {demo ? "Renewal times are illustrative." : "Only the readings above are shown."}
        </div>
      </section>
      {claude && <ResetChoice key={claude.revision} rows={claude.rows} time={time} demo={demo} />}
    </>
  );
}
