import { Link, useSearchParams } from "react-router-dom";
import { Activity } from "lucide-react";
import { checkGrok, type GrokLoader } from "./conductor-grok";
import { checkGroups, ConductorAllowance, type GroupLoader } from "./ConductorAllowance";
import { ConductorBrief, NumberField } from "./ConductorBrief";
import { ConductorWindows } from "./ConductorWindows";
import { ConductorPriorities, type PriorityProject } from "./ConductorPriorities";
import { ConductorPlan } from "./ConductorPlan";
import { fetchPaceRead } from "../lib/conductor-plan";
import { useConductorPlan, type PlanLoader } from "../lib/use-conductor-plan";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { useIsFetching, onlineManager } from "@tanstack/react-query";
import { useConductorReading, type WeekActivity } from "../lib/use-conductor-reading";
import { LoadingState } from "../components/LoadingState";
import {
  claudeReasonCopy,
  fetchClaudeReading,
  fetchCodexReading,
  codexReasonCopy,
  readingAlert,
  type BoostNotice,
  type ReadingResult,
} from "../lib/conductor-claude";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  ageOf,
  basis,
  compareReset,
  isAged,
  isOverdue,
  maxRuns,
  project,
  timesDiffer,
  type Alert,
  type PlanRow,
  type Snapshot,
} from "../lib/conductor";
import { cn } from "../lib/utils";
import { clockOptions } from "../lib/conductor-allowance";

type Plan = ReturnType<typeof project>;
type Line = Plan["rows"][number];
const axis =
  "grid grid-cols-[1fr_auto] items-center gap-x-3 md:grid-cols-[9rem_minmax(0,1fr)_6rem]";
const small = "text-xs text-muted-foreground";
const eyebrow = "font-mono text-[11px] uppercase tracking-widest text-muted-foreground";
const stamp = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...clockOptions,
    second: "2-digit",
  });
const smallest = 0.00000001;
const number = (value: number) =>
  value !== 0 && Math.abs(value) < smallest
    ? (value < 0 ? "-" : "") + "<0.00000001"
    : value.toLocaleString(undefined, { maximumFractionDigits: Math.abs(value) < 0.01 ? 8 : 2 });
const runs = (n: number) => (n === 1 ? "1 run" : n + " runs");
const points = (n: number) =>
  (n !== 0 && Math.abs(n) < smallest ? "less than 0.00000001" : number(n)) +
  (n === 1 ? " point" : " points");

function verdict({ rows, maximum }: Plan, count: number) {
  const unavailable = rows.find((row) => row.issue);
  if (unavailable)
    return [
      "Fit unknown",
      unavailable.label +
        " · " +
        unavailable.issue +
        ". Wait for a new reading for the chosen model.",
    ];
  const reviewShort = rows.find((row) => (row.balanceAt(0) ?? 0) < 0);
  if (reviewShort)
    return [
      "Final review alone exceeds capacity",
      reviewShort.label +
        " would be " +
        points(Math.abs(reviewShort.balanceAt(0) ?? 0)) +
        " short before any research.",
    ];
  if (count > 0 && rows.some((row) => row.run === 0))
    return [
      "Enter a positive per-run estimate",
      "A zero cost cannot establish that extra work fits. Leave an unknown cost blank.",
    ];
  if (rows.some((row) => row.balance === null))
    return [
      "Add an estimate to check fit",
      "A per-run estimate tests the plan. With only final review, you see the budget per run.",
    ];
  if (maximum === null || !Number.isFinite(maximum))
    return ["Final review fits on its own", "Add a per-run estimate to see how many runs fit."];
  const limit = rows.find((row) => row.limit === maximum);
  const beyond = maximum > maxRuns;
  const title =
    maximum === 0
      ? "Only final review fits"
      : (beyond ? "More than " + maxRuns.toLocaleString() + " runs" : runs(maximum)) +
        (maximum === 1 ? " fits" : " fit") +
        " alongside final review";
  // The binding limit is short exactly when the entered count is past the maximum.
  const short = count > maximum ? limit : undefined;
  if (short) {
    const reason =
      runs(count) +
      (count === 1 ? " does" : " do") +
      " not fit: " +
      short.label +
      " would be " +
      points(Math.abs(short.balance ?? 0)) +
      " short.";
    const renewal = short.resetAt ? " Scheduled renewal " + stamp(short.resetAt) + "." : "";
    const budget =
      short.ceiling === null
        ? ""
        : " Each run would need to use at most " + points(short.ceiling) + " of that allowance.";
    return [title, reason + budget + renewal];
  }
  const entered = count === 0 ? "" : "Your " + runs(count) + (count === 1 ? " fits. " : " fit. ");
  const crossing = beyond ? "." : ": run " + (maximum + 1) + " would exceed it.";
  return [title, entered + (limit ? limit.label + " is the limit" + crossing : "")];
}

// Whether every count has its own column, so a line can join them.
const everyColumn = (columns: number[]) => columns.every((n, i) => n === i);
const outcome = (value: number | null) =>
  value === null ? "unknown" : value < 0 ? points(-value) + " short" : points(value) + " left";

const tracks = (columns: number[]) => ({
  gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
});

// A column is one workload across all rows. The zero rule stays in the same
// place across allowances and the comparison uses that same vertical scale.
function Trace({
  row,
  alternative,
  columns,
  count,
  scale,
  select,
}: {
  row: Line;
  alternative?: Line;
  columns: number[];
  count: number;
  scale: number;
  select: (n: number) => void;
}) {
  // Bounded so the largest mark and its ring stay inside the plot.
  const y = (v: number) => Math.min(84, Math.max(16, 50 - (34 * v) / scale));
  // A line between unevenly spaced counts would draw a slope that isn't there.
  const even = everyColumn(columns);
  const path = (line: Line) =>
    columns
      .flatMap((n, i) => {
        const v = line.balanceAt(n);
        return v === null || !even ? [] : [`${i + 0.5},${y(v)}`];
      })
      .join(" ");
  return (
    <div className="relative col-span-2 row-start-2 h-24 md:col-span-1 md:col-start-2 md:row-start-1">
      <div className="absolute inset-x-0 top-1/2 border-t border-muted-foreground/50" />
      <svg
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        viewBox={`0 0 ${columns.length} 100`}
        preserveAspectRatio="none"
        fill="none"
        stroke="currentColor"
      >
        <polyline
          points={path(row)}
          vectorEffect="non-scaling-stroke"
          strokeWidth="1.5"
          className="text-muted-foreground"
        />
        {alternative && (
          <polyline
            points={path(alternative)}
            vectorEffect="non-scaling-stroke"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            className="text-primary"
          />
        )}
      </svg>
      <div className="absolute inset-0 grid" style={tracks(columns)}>
        {columns.map((n) => {
          const value = row.balanceAt(n);
          const selected = n === count;
          // Without a line, the reset scenario needs marks of its own.
          const other = even ? null : (alternative?.balanceAt(n) ?? null);
          const label = outcome(value) + (other === null ? "" : ", with reset " + outcome(other));
          return (
            <button
              type="button"
              key={n}
              tabIndex={-1}
              onClick={() => select(n)}
              aria-label={row.label + ", " + runs(n) + ", " + label}
              title={runs(n) + " · " + label}
              className={cn(
                "relative border-x border-transparent hover:bg-muted/40",
                selected && "bg-primary/10 border-primary/20"
              )}
            >
              {other !== null && (
                <span
                  data-reset-mark
                  className={cn(
                    "absolute left-[calc(50%+0.75rem)] size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-background",
                    other < 0 && "rounded-none rotate-45 border-warn-amber"
                  )}
                  style={{ top: y(other) + "%" }}
                />
              )}
              {value !== null && (
                <span
                  data-mark
                  className={cn(
                    "absolute left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary ring-2 ring-background",
                    value < 0 && "rounded-none rotate-45 bg-warn-amber",
                    selected && "size-3 ring-[3px]"
                  )}
                  style={{ top: y(value) + "%" }}
                />
              )}
            </button>
          );
        })}
      </div>
      {!row.issue && row.balance === null && (
        <span className="pointer-events-none absolute inset-x-1 top-3 text-center text-xs text-muted-foreground">
          {row.review === null
            ? "Enter a final review estimate"
            : row.ceiling === null
              ? "Review exceeds allowance"
              : "Up to " + number(row.ceiling) + " pts per run"}
        </span>
      )}
      {row.issue && (
        <span className="pointer-events-none absolute left-2 top-2 text-xs text-warn-amber">
          {row.issue}
        </span>
      )}
    </div>
  );
}

function Chart({
  plan,
  alternative,
  count,
  time,
  select,
}: {
  time: number;
  plan: Plan;
  alternative?: Plan;
  count: number;
  select: (n: number) => void;
}) {
  const { columns } = plan;
  // Spread-out columns can be far past the limit, so they are scaled to the room
  // before any run and a deep shortfall stops at the bottom edge.
  const scaled = everyColumn(columns) ? columns : [0];
  const scale = Math.max(
    1,
    ...[...plan.rows, ...(alternative?.rows ?? [])].flatMap((row) =>
      scaled.map((n) => Math.abs(row.balanceAt(n) ?? 0))
    )
  );
  const field = useId();
  // One dated line covers balances seen together; otherwise each aged row says when.
  const ageEach = timesDiffer(plan.rows, time);
  return (
    <section aria-label="Capacity after final review" className="border-y">
      <div className={cn(axis, "py-2")}>
        <div>
          <label htmlFor={field} className="mr-2 text-sm font-medium">
            Research runs
          </label>
          <NumberField
            id={field}
            className="w-20"
            value={count}
            max={maxRuns}
            step={1}
            onCommit={select}
          />
        </div>
        <div
          className="col-span-2 row-start-2 mt-2 grid md:col-span-1 md:col-start-2 md:row-start-1 md:mt-0"
          style={tracks(columns)}
        >
          {columns.map((n) => (
            <button
              key={n}
              type="button"
              aria-label={n + (n === 1 ? " research run" : " research runs")}
              aria-pressed={count === n}
              onClick={() => select(n)}
              className={cn(
                "rounded-sm py-2 font-mono text-sm focus-visible:ring-2 focus-visible:ring-ring",
                count === n ? "bg-primary font-bold text-primary-foreground" : "hover:bg-muted"
              )}
            >
              {n}
            </button>
          ))}
        </div>
        <div className={cn(eyebrow, "text-right")}>After review</div>
      </div>
      {plan.rows.map((row, index) => {
        const value = row.balance;
        const other = alternative?.rows[index];
        return (
          <div key={row.label} className={cn(axis, "border-t pt-3 md:pt-0")}>
            <div>
              <div className="text-sm font-medium">{row.label}</div>
              <div className={small}>
                {row.left === null
                  ? "No reading"
                  : number(row.left) +
                    (row.issue || isAged(row, time) ? "% last seen" : "% available")}
                {ageEach && !row.issue && isAged(row, time) && row.observedAt != null
                  ? " · " + ageOf(time - row.observedAt)
                  : ""}
              </div>
            </div>
            <Trace
              row={row}
              alternative={other}
              columns={columns}
              count={count}
              scale={scale}
              select={select}
            />
            <div className="text-right font-mono">
              <div className={cn("text-lg", value !== null && value < 0 && "text-warn-amber")}>
                {value === null ? "—" : (value > 0 ? "+" : "") + number(value)}
              </div>
              <div className={small}>
                {value === null ? "unknown" : value < 0 ? "pts short" : "pts left"}
              </div>
              {other?.balance != null && (
                <div className="text-xs text-primary">{number(other.balance)} if reset</div>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function Estimates({ rows, change }: { rows: PlanRow[]; change: (rows: PlanRow[]) => void }) {
  return (
    <section className="mt-6">
      <h2 className="font-semibold">Work estimates</h2>
      <p className={cn(small, "mb-3 mt-1")}>
        Enter points of each allowance. Leave unknowns blank. All runs and review use the same model
        before the first renewal.
      </p>
      {rows.some((row) => row.run === 0) && (
        <p className="mb-2 text-xs text-warn-amber">
          Zero is treated as an unknown run cost. Enter a positive estimate for each run.
        </p>
      )}
      <div className="grid grid-cols-[1fr_5rem_5rem] items-center gap-x-2 gap-y-2 text-sm sm:grid-cols-[1fr_8rem_8rem]">
        <div className={small}>Allowance</div>
        <div className={cn(small, "text-right")}>Per run</div>
        <div className={cn(small, "text-right")}>Final review</div>
        {rows.map((row, index) => (
          <div key={row.label} className="contents">
            <div>{row.label}</div>
            {(["run", "review"] as const).map((key) => (
              <input
                key={key}
                type="number"
                min={key === "run" ? 0.00000001 : 0}
                max={100}
                step="any"
                aria-invalid={key === "run" && row.run === 0}
                placeholder="—"
                aria-label={row.label + (key === "run" ? " per run" : " final review")}
                className="w-full rounded border bg-card px-2 py-1 text-right font-mono text-sm focus-visible:ring-2 focus-visible:ring-ring"
                value={row[key] ?? ""}
                onChange={(e) => {
                  const value = e.currentTarget.valueAsNumber;
                  change(
                    rows.map((item, i) =>
                      i === index
                        ? { ...item, [key]: value >= 0 && value <= 100 ? value : null }
                        : item
                    )
                  );
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

interface PlanInputs {
  count: number;
  edits: Record<string, Pick<PlanRow, "run" | "review">>;
}

function Planner({
  snapshot,
  time,
  saved,
  onEdit,
}: {
  saved: PlanInputs | undefined;
  onEdit: (draft: PlanInputs) => void;
  snapshot: Snapshot;
  time: number;
}) {
  // Persist only the user's inputs across live updates. Balances and deadlines
  // always come from the latest observation, even while the planner is open.
  const { edits, count } = saved ?? { edits: {}, count: 1 };
  const save = onEdit;
  // Every control that picks a count goes through here.
  const setCount = (value: number) => {
    if (Number.isInteger(value) && value >= 0 && value <= maxRuns) save({ count: value, edits });
  };
  const rows = snapshot.rows.map((row) => ({ ...row, ...edits[row.label] }));
  const setRows = (next: PlanRow[]) =>
    save({
      count,
      edits: {
        ...edits,
        ...Object.fromEntries(next.map(({ label, run, review }) => [label, { run, review }])),
      },
    });
  const [compare, setCompare] = useState(false);
  const plan = project(rows, count, false, time);
  const reset =
    snapshot.source === "Claude" &&
    rows.every(
      (r) =>
        (r.durationMinutes === 10080 && (r.scope === "model:fable" || r.scope === "all")) ||
        (r.durationMinutes === 300 && r.scope === "all")
    )
      ? compareReset(rows, 0, "unknown", time)?.first
      : null;
  const comparison =
    compare && reset
      ? project(
          rows.map((r) => ({
            ...r,
            afterReset:
              r.durationMinutes === 300
                ? (r.left ?? undefined)
                : r.scope === "model:fable"
                  ? reset.fable
                  : reset.shared,
          })),
          count,
          true,
          time
        )
      : undefined;
  const [title, reason] = verdict(plan, count);
  const dated = basis(rows, time);
  return (
    <>
      <div className="mb-5 mt-6" role="status">
        <div className={eyebrow}>{snapshot.source} · What if · based on your estimates</div>
        <h2 className="my-1.5 text-2xl font-semibold tracking-tight">
          {plan.maximum !== null && plan.maximum >= count ? "Reported limits only · " : ""}
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{reason}</p>
        {dated && <p className="mt-1 text-sm text-muted-foreground">{dated}</p>}
      </div>
      {!plan.rows.every((row) => row.issue) && (
        <>
          <div className="mb-6">
            <Estimates rows={rows} change={setRows} />
          </div>
          <Chart plan={plan} alternative={comparison} count={count} time={time} select={setCount} />
          <div className={cn(small, "mt-3 flex flex-wrap items-center gap-x-5 gap-y-2")}>
            <span className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-primary" />
              Room left
            </span>
            <span className="flex items-center gap-2">
              <span className="size-2 rotate-45 bg-warn-amber" />
              Shortfall
            </span>
            <span className="flex items-center gap-2">
              <span className="w-4 border-t border-muted-foreground" />
              Zero
            </span>
            {comparison && !everyColumn(plan.columns) && (
              <span className="flex items-center gap-2">
                <span className="size-2.5 rounded-full border-2 border-primary" />
                Hollow marks · With reset
              </span>
            )}
            <span className="md:ml-auto">Shared capacity · Nothing reserved</span>
          </div>
          {reset && (
            <div className="mt-5 border-y py-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox checked={compare} onCheckedChange={(v) => setCompare(v === true)} />
                Compare with one hypothetical Fable reset
              </label>
              {comparison && (
                <p className={cn(small, "ml-6 mt-2")}>
                  <span className="text-primary">
                    {everyColumn(plan.columns) ? "Dashed line" : "Hollow marks"} ·{" "}
                    {comparison.maximum === null
                      ? "Estimates needed"
                      : comparison.maximum < 0
                        ? "Review still exceeds capacity"
                        : runs(comparison.maximum) + " would fit"}
                    .
                  </span>{" "}
                  This assumes an eligible reset restores the shared week to {number(reset.shared)}%
                  and refills Fable’s week. The five-hour balance and weekly date stay fixed.
                  Eligibility is unknown.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}

const claudeSource = "Claude";

// As on the Agents board, reread local state while the page is visible.
// The plan and the external Antigravity checker retain their slower cadence.
const LOCAL_READING_MS = 5_000;
const REREAD_MS = 30_000;

const onConnection = (notify: () => void) => onlineManager.subscribe(notify);
const connected = () => onlineManager.isOnline();

function ReadingActivity({ checkedAt }: { checkedAt: number }) {
  const online = useSyncExternalStore(onConnection, connected, connected);
  const active = useIsFetching({ queryKey: ["conductor"] }) > 0;
  const last = checkedAt > 0 ? new Date(checkedAt) : null;
  return (
    <div
      className="flex h-5 items-center justify-end gap-2 text-xs tabular-nums text-muted-foreground"
      role="group"
      aria-label="Reading activity"
      aria-busy={active}
    >
      <span
        aria-hidden="true"
        className={
          active
            ? "size-3 rounded-full border-2 border-primary border-t-transparent motion-safe:animate-spin"
            : "size-2 rounded-full bg-current opacity-60"
        }
      />
      {active ? (
        "Checking for updates"
      ) : !online ? (
        "Waiting for connection"
      ) : last ? (
        <span title="When Cockpit last checked for saved readings. Provider times are shown with the limits.">
          Last check<span className="max-[375px]:sr-only"> of saved limits</span>{" "}
          <time dateTime={last.toISOString()}>
            {last.toLocaleTimeString(undefined, { hourCycle: "h23" })}
          </time>
        </span>
      ) : (
        "Automatic updates on"
      )}
    </div>
  );
}

const codexSource = "Codex";
type Loader = ((signal?: AbortSignal, visit?: boolean) => Promise<ReadingResult>) | null;

export function ConductorPage({
  now = Date.now,
  loadClaude = (signal, visit) => fetchClaudeReading(fetch, signal, undefined, visit),
  loadCodex = (signal) => fetchCodexReading(fetch, signal),
  loadAntigravity = checkGroups,
  loadGrok = checkGrok,
  loadPlan = (signal) => fetchPaceRead(fetch, signal),
  refreshMs,
  priorityProject,
}: {
  priorityProject?: PriorityProject;
  now?: () => number;
  loadClaude?: Loader;
  loadCodex?: Loader;
  loadAntigravity?: GroupLoader | null;
  loadGrok?: GrokLoader | null;
  loadPlan?: PlanLoader;
  refreshMs?: number;
}) {
  const [params] = useSearchParams();
  const details = params.get("view") === "details";
  const localInterval = refreshMs ?? LOCAL_READING_MS;
  const claude = useConductorReading(claudeSource, loadClaude, now, localInterval);
  const codex = useConductorReading(codexSource, loadCodex, now, localInterval);
  const plan = useConductorPlan(loadPlan, now, refreshMs ?? REREAD_MS);
  const loading = claude.loading || codex.loading;
  const snapshots = useMemo(
    () => [claude.snapshot, codex.snapshot].flatMap((s) => (s ? [s] : [])),
    [claude.snapshot, codex.snapshot]
  );
  // Only user-entered estimates and run counts survive a missing automatic reading.
  const [plans, setPlans] = useState<Record<string, PlanInputs>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const snapshot = snapshots.find((item) => item.source === picked) ?? snapshots[0];
  const [tick, setTick] = useState(now);
  const time = Math.max(tick, claude.at, codex.at, plan.at);
  useEffect(() => {
    const next = Math.min(
      time + 1000,
      ...snapshots.flatMap((data) =>
        data.rows.map((row) => (row.expiresAt && row.expiresAt > time ? row.expiresAt : Infinity))
      )
    );
    const refresh = () => setTick(now());
    const timer = setTimeout(refresh, Math.max(0, next - now()));
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [snapshots, now, time]);
  const reason = claude.reason;
  const codexReason = codex.reason;
  const visibleStamp = claude.checksStopped || claude.notice ? claude.snapshot : null;
  const boost = visibleStamp && claude.notice ? boostText(claude.notice, time) : null;
  const claudeAlerts: Alert[] = [];
  if (claude.checksStopped)
    claudeAlerts.push({ label: "Checks stopped", detail: `${stopped} ${stoppedNote}` });
  else if (reason)
    claudeAlerts.push({ label: readingAlert[reason], detail: claudeReasonCopy[reason] });
  if (boost)
    claudeAlerts.push({
      label: claude.notice?.kind === "wording" ? "Claude notice" : "Boost offered",
      detail: boost,
    });
  return (
    <div className="mx-auto max-w-6xl px-4 pt-4 pb-12 sm:p-6 lg:px-10">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight">
          <Activity aria-hidden size={16} className="text-primary" />
          Conductor
        </span>
        {(loadClaude || loadCodex || loadPlan || loadAntigravity || loadGrok) && (
          <ReadingActivity checkedAt={Math.max(claude.at, codex.at)} />
        )}
      </div>
      {details && (
        <Link
          to="?view=capacity"
          className="mb-3 inline-block text-sm text-primary underline-offset-4 hover:underline"
        >
          Back to capacity
        </Link>
      )}
      <div
        role={details ? undefined : "region"}
        aria-label={details ? undefined : "Work across Minsky"}
      >
        <ConductorAllowance
          executive={!details}
          snapshots={snapshots}
          last={[claude.last, codex.last]}
          resetOutlook={codex.resetOutlook}
          resetDay={codex.resetDay}
          refilledAt={codex.refilledAt}
          paceHistory={codex.paceHistory}
          timings={{ claude: claude.outlook, codex: codex.outlook }}
          plan={plan.reading}
          refresh={claude.refresh}
          nowMs={time}
          load={loadAntigravity}
          loadGrok={loadGrok}
          refreshMs={refreshMs ?? REREAD_MS}
          claudeAlerts={claudeAlerts}
          codexAlerts={
            codexReason
              ? [{ label: readingAlert[codexReason], detail: codexReasonCopy[codexReason] }]
              : []
          }
          claudeNotice={
            visibleStamp || claude.workerActivity ? (
              <>
                {visibleStamp && (
                  <ReadingStamp
                    item={visibleStamp}
                    nowMs={time}
                    checksStopped={claude.checksStopped}
                    notice={claude.notice}
                  />
                )}
                {claude.workerActivity && (
                  <WorkerResponse activity={claude.workerActivity} nowMs={time} />
                )}
              </>
            ) : (
              reason && <span className="block">{claudeReasonCopy[reason]}</span>
            )
          }
          codexNotice={codexReason && <span className="block">{codexReasonCopy[codexReason]}</span>}
          claudeLoading={claude.loading}
          codexLoading={codex.loading}
        />
        {!details && (
          <Link
            to="?view=details"
            className="mt-4 inline-block text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            History and planning
          </Link>
        )}
      </div>
      {details && (
        <>
          {loadPlan && <ConductorPlan reading={plan.reading} loading={plan.loading} nowMs={time} />}
          {priorityProject && (
            <ConductorPriorities
              project={priorityProject}
              notes={plan.reading?.state === "read" ? plan.reading.read.recentPlans : []}
            />
          )}
          {!snapshots.length && !loading && (
            <p className={small}>Workload estimates need a Claude or Codex reading.</p>
          )}
          {loading && !snapshots.length && (
            <LoadingState
              className="mt-4"
              message={loadCodex ? "Reading subscription limits…" : "Reading your Claude limits…"}
            />
          )}
          {snapshots.length > 0 && (
            <details className="border-b">
              <summary className="cursor-pointer py-3 text-sm font-medium hover:text-primary">
                Estimate a workload
              </summary>
              <p className={cn(small, "mb-4 mt-3")}>
                This calculation uses {snapshot?.source} limits only. Changing a run count or cost
                leaves the live allowances unchanged.
              </p>
              {snapshots.length > 1 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {snapshots.map((item) => (
                    <Button
                      key={item.source}
                      size="sm"
                      variant="outline"
                      className={cn(
                        "transition-none",
                        snapshot === item && "border-primary bg-primary/10 text-primary"
                      )}
                      aria-pressed={item === snapshot}
                      onClick={() => setPicked(item.source)}
                    >
                      Plan with {item.source}
                    </Button>
                  ))}
                </div>
              )}
              {snapshots.map((item) => (
                <div hidden={item !== snapshot} key={item.source}>
                  <Planner
                    snapshot={item}
                    saved={plans[item.source]}
                    onEdit={(draft) =>
                      setPlans((previous) => ({ ...previous, [item.source]: draft }))
                    }
                    time={time}
                  />
                </div>
              ))}

              <details className="border-t py-3">
                <summary className="cursor-pointer text-sm font-medium hover:text-primary">
                  Compare upcoming renewals and spending rates
                </summary>
                <ConductorWindows snapshots={snapshots} nowMs={time} />
              </details>
              <details className="border-t py-3">
                <summary className="cursor-pointer text-sm font-medium hover:text-primary">
                  Compare usage with elapsed time
                  {snapshots.some((item) => item.rows.some((row) => row.scope === "model:fable"))
                    ? " and model a Fable reset"
                    : ""}
                </summary>
                {snapshots
                  .filter((item) => item !== visibleStamp)
                  .map((item) => (
                    <ReadingStamp
                      key={item.source}
                      item={item}
                      nowMs={time}
                      checksStopped={item === claude.snapshot && claude.checksStopped}
                    />
                  ))}
                <ConductorBrief snapshots={snapshots} nowMs={time} />
              </details>
            </details>
          )}
        </>
      )}
    </div>
  );
}

// A usage boost that Claude Code announces and this account hasn't decided. Nothing is
// wrong, so it carries no warning colour. The quoted wording is outside text: plain
// text only, and free to wrap anywhere so it can't widen the page.
function boostText(notice: BoostNotice, nowMs: number) {
  if (notice.kind === "wording") return `Claude Code is showing: “${notice.text}”`;
  if (notice.endsAt <= nowMs) return null;
  const end = new Date(notice.endsAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...clockOptions,
    timeZoneName: "short",
  });
  return `Claude is offering up to ${notice.maxFactor}x usage until ${end}. Conductor hasn’t recorded it. Tell a chat whether your account has it.`;
}

function BoostLine({ notice, nowMs }: { notice: BoostNotice; nowMs: number }) {
  const text = boostText(notice, nowMs);
  return text && <span className="block [overflow-wrap:anywhere]">{text}</span>;
}

function DatedAge({ at, nowMs }: { at: number; nowMs: number }) {
  return (
    <>
      <time dateTime={new Date(at).toISOString()}>{stamp(at)}</time>
      {` · ${ageOf(nowMs - at)}`}
    </>
  );
}

// Dates two separate observations. A response shows that a worker was answered then. It
// says nothing about workers running now or what the response cost.
function WorkerResponse({ activity, nowMs }: { activity: WeekActivity; nowMs: number }) {
  return (
    <p className={cn(small, "mt-1 flex flex-wrap gap-x-4")}>
      <span>
        Week read <DatedAge at={activity.weekObservedAt} nowMs={nowMs} />
      </span>
      <span>
        Last worker response <DatedAge at={activity.lastInferenceAt} nowMs={nowMs} />
      </span>
    </p>
  );
}

// When each reading was taken and how long ago. Once any row has aged
// the balances stay usable as last known values, without alarm. The status of
// automatic collection is independent of age.
const stopped = "Automatic Claude checks have stopped.";
const stoppedNote = "Reloading this page only reads saved limits.";
function StoppedChecks() {
  return (
    <span className="block" role="status">
      <strong className="font-medium text-warn-amber">{stopped}</strong> {stoppedNote}
    </span>
  );
}

function ReadingStamp({
  item,
  nowMs,
  checksStopped,
  notice,
}: {
  item: Snapshot;
  nowMs: number;
  checksStopped: boolean;
  notice?: BoostNotice | null;
}) {
  const times = item.rows.flatMap((row) => (row.observedAt == null ? [] : [row.observedAt]));
  const observed = times.length ? Math.max(...times) : (item.assessedAt ?? null);
  const aged = item.rows.some((row) => isAged(row, nowMs));
  const overdue = aged && !(item.source === codexSource) && isOverdue(observed, nowMs);
  // Nothing resumes by itself while a row has a problem that waiting does not cure.
  const incomplete = item.rows.some((row) => row.issue);
  const explainIncomplete = aged && item.source !== codexSource && incomplete;
  return (
    <p className={cn(small, "mt-2")}>
      {item.source}:{" "}
      {observed == null
        ? "time not reported"
        : `last observed ${stamp(observed)} · ${ageOf(nowMs - observed)}`}
      {overdue && ". No newer reading has arrived in over an hour."}
      {explainIncomplete && `${overdue ? " " : ". "}Some limits can’t be compared yet.`}
      {checksStopped && <StoppedChecks />}
      {notice && <BoostLine notice={notice} nowMs={nowMs} />}
      {aged && !checksStopped && (
        <>
          {overdue || explainIncomplete ? " " : ". "}
          {item.source === codexSource
            ? "Codex records usage during activity on this Mac."
            : "Saved readings are checked in the background."}
        </>
      )}
    </p>
  );
}
