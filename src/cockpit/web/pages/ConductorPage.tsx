import { checkGroups, ConductorAllowance, type GroupLoader } from "./ConductorAllowance";
import { ConductorBrief, NumberField } from "./ConductorBrief";
import { ConductorWindows } from "./ConductorWindows";
import { ConductorPlan } from "./ConductorPlan";
import { fetchPaceRead } from "../lib/conductor-plan";
import { planIsSet } from "../lib/conductor-plan-facts";
import { useConductorPlan, type PlanLoader } from "../lib/use-conductor-plan";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useConductorReading } from "../lib/use-conductor-reading";
import { LoadingState } from "../components/LoadingState";
import {
  claudeReasonCopy,
  fetchClaudeReading,
  fetchCodexReading,
  codexReasonCopy,
  type BoostNotice,
  type ReadingResult,
} from "../lib/conductor-claude";
import { ChevronDown, FileInput, RotateCcw } from "lucide-react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  ageOf,
  basis,
  example,
  isAged,
  isOverdue,
  maxRuns,
  parseAssessment,
  project,
  timesDiffer,
  type PlanRow,
  type Snapshot,
} from "../lib/conductor";
import { cn } from "../lib/utils";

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
    hour: "numeric",
    minute: "2-digit",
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
const maxFileSize = 64 * 1024;

function verdict({ rows, maximum }: Plan, count: number) {
  const unavailable = rows.find((row) => row.issue);
  if (unavailable)
    return [
      "Fit unknown",
      unavailable.label +
        " · " +
        unavailable.issue +
        ". Open a fresh assessment for the chosen model.",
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
  automatic,
  saved,
  onEdit,
}: {
  saved: PlanInputs | undefined;
  onEdit: (draft: PlanInputs) => void;
  snapshot: Snapshot;
  time: number;
  automatic: boolean;
}) {
  // Persist only the user's inputs across live updates. Balances and deadlines
  // always come from the latest observation, even while the planner is open.
  const [local, setLocal] = useState<PlanInputs>({
    count: snapshot === example ? 3 : 1,
    edits: {},
  });
  const { edits, count } = automatic && saved ? saved : local;
  const save = automatic ? onEdit : setLocal;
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
  const comparison = compare ? project(rows, count, true, time) : undefined;
  const [title, reason] = verdict(plan, count);
  const dated = basis(rows, time);
  return (
    <>
      <div className="mb-5 mt-6" role="status">
        <div className={eyebrow}>
          {snapshot.source} ·{" "}
          {snapshot.assessedAt === undefined
            ? "Example plan · illustrative estimates"
            : "What if · based on your estimates"}
        </div>
        <h2 className="my-1.5 text-2xl font-semibold tracking-tight">
          {snapshot !== example && plan.maximum !== null && plan.maximum >= count
            ? "Reported limits only · "
            : ""}
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{reason}</p>
        {dated && <p className="mt-1 text-sm text-muted-foreground">{dated}</p>}
      </div>
      {!plan.rows.every((row) => row.issue) && (
        <>
          {snapshot !== example && (
            <div className="mb-6">
              <Estimates rows={rows} change={setRows} />
            </div>
          )}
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
          {snapshot === example && (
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
                  In this example a reset restores 30 shared weekly points and refills Fable and the
                  five-hour allowance. The weekly date stays fixed. Eligibility is unknown.
                </p>
              )}
            </div>
          )}
          {snapshot === example && <Estimates rows={rows} change={setRows} />}
          {snapshot === example && (
            <p className={cn(small, "mt-4")}>
              This example uses December 19 Claude balances and illustrative costs.
            </p>
          )}
        </>
      )}
    </>
  );
}

const claudeSource = "Claude";

// The cadence other cockpit pages use for local reads.
const REREAD_MS = 30_000;
const codexSource = "Codex";
type Loader = ((signal?: AbortSignal) => Promise<ReadingResult>) | null;

export function ConductorPage({
  now = Date.now,
  loadClaude = (signal) => fetchClaudeReading(fetch, signal),
  loadCodex = (signal) => fetchCodexReading(fetch, signal),
  loadAntigravity = checkGroups,
  loadPlan = (signal) => fetchPaceRead(fetch, signal),
  refreshMs = REREAD_MS,
}: {
  now?: () => number;
  loadClaude?: Loader;
  loadCodex?: Loader;
  loadAntigravity?: GroupLoader | null;
  loadPlan?: PlanLoader;
  refreshMs?: number;
}) {
  const [imported, setImported] = useState<(Snapshot & { revision: number })[]>([]);
  const revision = useRef(0);
  const claude = useConductorReading(claudeSource, loadClaude, now, refreshMs);
  const codex = useConductorReading(codexSource, loadCodex, now, refreshMs);
  const plan = useConductorPlan(loadPlan, now, refreshMs);
  const noPlan = plan.reading?.state === "read" && !planIsSet(plan.reading.read);
  const loading = claude.loading || codex.loading;
  // A manual reading overrides only its own source until the user clears it.
  const snapshots = useMemo(() => {
    const automatic = [claude.snapshot, codex.snapshot].flatMap((item) =>
      item && !imported.some((manual) => manual.source === item.source) ? [item] : []
    );
    return [...automatic, ...imported];
  }, [claude.snapshot, codex.snapshot, imported]);
  const importId = useRef(0);
  // Only user-entered estimates and run counts survive a missing automatic reading.
  // Manual imports and examples own separate, revision-local drafts.
  const [plans, setPlans] = useState<Record<string, PlanInputs>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const snapshot = snapshots.find((item) => item.source === picked) ?? snapshots[0] ?? example;
  const [tick, setTick] = useState(now);
  const time = Math.max(tick, claude.at, codex.at, plan.at);
  useEffect(() => {
    // The manual Antigravity reading also ages when both automatic readings are absent.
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
  const importer = useRef<HTMLDetailsElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  const reason = imported.some((item) => item.source === claudeSource) ? null : claude.reason;
  const visibleStamp = claude.checksStopped || claude.notice ? claude.snapshot : null;
  const codexReason = imported.some((item) => item.source === codexSource) ? null : codex.reason;
  async function load(files: Blob[]) {
    const request = ++importId.current;
    try {
      if (files.length > 2 || files.some((file) => file.size > maxFileSize))
        throw new Error("Unsupported selection");
      const contents = await Promise.all(files.map((file) => file.text()));
      if (request !== importId.current) return;
      const at = now();
      const incoming = contents.map((text) => ({
        ...parseAssessment(text, at),
        revision: ++revision.current,
      }));
      const sources = new Set(incoming.map((item) => item.source));
      const [selected] = incoming;
      if (!selected || sources.size !== incoming.length)
        throw new Error("Select one file per provider");
      setTick(at);
      setImported((previous) => [
        ...previous.filter((item) => !sources.has(item.source)),
        ...incoming,
      ]);
      setPicked(selected.source);
      if (importer.current) importer.current.open = false;
      setError(false);
    } catch {
      if (request !== importId.current) return;
      if (importer.current) importer.current.open = true;
      setError(true);
    }
  }
  return (
    <div className="mx-auto max-w-5xl p-4 pb-12 sm:p-6 lg:px-10">
      <ConductorAllowance
        snapshots={snapshots}
        nowMs={time}
        load={loadAntigravity}
        refreshMs={refreshMs}
        claudeLoading={claude.loading}
        codexLoading={codex.loading}
      />
      {visibleStamp && (
        <ReadingStamp
          hostOnly={!snapshots.includes(visibleStamp)}
          item={visibleStamp}
          nowMs={time}
          automatic
          checksStopped={claude.checksStopped}
          notice={claude.notice}
        />
      )}
      {loadPlan && (
        <details className="border-b pb-3">
          <summary className="cursor-pointer text-sm font-medium hover:text-primary">
            Forecast and pace
          </summary>
          <div className="mt-4">
            <ConductorPlan reading={plan.reading} loading={plan.loading} nowMs={time} />
          </div>
        </details>
      )}
      <header
        className={cn(
          "flex min-h-9 flex-wrap items-center justify-between gap-2",
          loadPlan && "mt-4"
        )}
      >
        <h2 className="text-lg font-semibold">
          {noPlan ? "Work out a plan" : "Work out another plan"}
        </h2>
        <div className="flex flex-wrap gap-2">
          {imported.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                importId.current++;
                setImported([]);
                setPicked(null);
                setError(false);
              }}
            >
              <RotateCcw className="mr-2 size-4" />
              Clear imported readings
            </Button>
          )}
        </div>
      </header>
      {/* Shares the title's row only while that row has no other button. */}
      <details ref={importer} className={cn("mt-2", !imported.length && "sm:-mt-9")}>
        <summary className="ml-auto flex w-fit cursor-pointer list-none items-center gap-2 rounded px-3 py-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
          <FileInput className="size-4" />
          {codex.snapshot || codex.loading ? "Import manually" : "Import limits from Codex"}
          <ChevronDown className="size-3" />
        </summary>
        <section className="mt-3 space-y-3 rounded-md border bg-card p-4 text-sm">
          <p>
            Codex updates automatically from usage recorded on this Mac. To use a different reading
            in this tab, run this command in a Codex conversation and paste the JSON.
          </p>
          <pre className="overflow-auto text-xs">
            {"minsky observability capacity assess openai"}
          </pre>
          <div className="flex flex-wrap gap-3 items-center">
            <input
              aria-label="Paste local reading"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value=""
              onChange={() => {}}
              placeholder="Paste JSON here"
              className="min-w-0 flex-1 rounded border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
              onPaste={(e) => {
                e.preventDefault();
                void load([new Blob([e.clipboardData.getData("text/plain")])]);
              }}
            />
            <span className={small}>or choose a saved file</span>
            <Button size="sm" variant="outline" onClick={() => chooser.current?.click()}>
              Open assessment
            </Button>
          </div>
          <p className={small}>
            Imported readings override automatic updates for that provider until cleared. Plans use
            the last balances you have and say how old they are.
          </p>
          <input
            ref={chooser}
            className="hidden"
            type="file"
            multiple
            accept=".json,application/json"
            aria-label="Local assessment"
            onChange={(e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              if (files.length) void load(files);
              e.currentTarget.value = "";
            }}
          />
          {error && (
            <p className="text-warn-amber" role="alert">
              Couldn’t read those limits. Use the JSON result from one of the commands above. The
              readings below are unchanged.
            </p>
          )}
        </section>
      </details>
      {!snapshots.length && !loading && (
        <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-l-2 border-warn-amber bg-warn-amber/5 px-3 py-2 text-sm">
          <strong className="text-warn-amber">Example only</strong>
          <span>
            December 19 Claude balances with illustrative timing.{" "}
            {reason ? claudeReasonCopy[reason] : "No limits have been loaded."} You can import Codex
            limits above.
          </span>
        </div>
      )}
      {snapshots.length > 0 && reason && (
        <p className={cn(small, "mt-4")}>{claudeReasonCopy[reason]}</p>
      )}
      {codexReason && <p className={cn(small, "mt-4")}>{codexReasonCopy[codexReason]}</p>}
      {loading && !snapshots.length && (
        <LoadingState
          className="mt-4"
          message={loadCodex ? "Reading subscription limits…" : "Reading your Claude limits…"}
        />
      )}
      <div hidden={loading && !snapshots.length}>
        <details className="py-3">
          <summary className="cursor-pointer text-sm font-medium hover:text-primary">
            Capacity details and scenarios
          </summary>
          {snapshots
            .filter((item) => item !== visibleStamp)
            .map((item) => (
              <ReadingStamp
                key={item.source}
                item={item}
                nowMs={time}
                automatic={"revision" in item && item.revision === 0}
                checksStopped={item === claude.snapshot && claude.checksStopped}
              />
            ))}
          <ConductorBrief snapshots={snapshots} nowMs={time} />
        </details>
        <details className="border-y py-3">
          <summary className="cursor-pointer text-sm font-medium hover:text-primary">
            Which limits renew in the next few hours?
          </summary>
          <ConductorWindows snapshots={snapshots} nowMs={time} />
        </details>
        <details className="border-b py-3">
          <summary className="cursor-pointer text-sm font-medium hover:text-primary">
            How many research runs fit alongside final review?
          </summary>
          {snapshots.length > 1 && (
            <div className="mt-6 flex flex-wrap gap-2">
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
          {(snapshots.length ? snapshots : [example]).map((item) => (
            <div hidden={item !== snapshot} key={item.source}>
              <Planner
                key={"revision" in item ? String(item.revision) : "example"}
                snapshot={item}
                saved={plans[item.source]}
                onEdit={(draft) => setPlans((previous) => ({ ...previous, [item.source]: draft }))}
                time={time}
                automatic={"revision" in item && item.revision === 0}
              />
            </div>
          ))}
        </details>
      </div>
    </div>
  );
}

// A usage boost that Claude Code announces and this account hasn't decided. Nothing is
// wrong, so it carries no warning colour. The quoted wording is outside text: plain
// text only, and free to wrap anywhere so it can't widen the page.
function BoostLine({ notice, nowMs }: { notice: BoostNotice; nowMs: number }) {
  if (notice.kind === "wording")
    return (
      <span className="block [overflow-wrap:anywhere]">
        Claude Code is showing: “{notice.text}”
      </span>
    );
  if (notice.endsAt <= nowMs) return null;
  const end = new Date(notice.endsAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return (
    <span className="block">
      Claude is offering up to {notice.maxFactor}x usage until {end}. Conductor hasn’t recorded it.
      Tell a chat whether your account has it.
    </span>
  );
}

// When each reading was taken and how long ago. Once any row has aged
// the balances stay usable as last known values, without alarm. The status of
// automatic collection is independent of age.
function StoppedChecks() {
  return (
    <span className="block" role="status">
      <strong className="font-medium text-warn-amber">Automatic Claude checks have stopped.</strong>{" "}
      Reloading this page only reads saved limits.
    </span>
  );
}

function ReadingStamp({
  item,
  nowMs,
  automatic,
  checksStopped,
  hostOnly,
  notice,
}: {
  item: Snapshot;
  nowMs: number;
  automatic: boolean;
  checksStopped: boolean;
  hostOnly?: boolean;
  notice?: BoostNotice | null;
}) {
  const times = item.rows.flatMap((row) => (row.observedAt == null ? [] : [row.observedAt]));
  const observed = times.length ? Math.max(...times) : (item.assessedAt ?? null);
  const aged = item.rows.some((row) => isAged(row, nowMs));
  const overdue = aged && !(automatic && item.source === codexSource) && isOverdue(observed, nowMs);
  // Nothing resumes by itself while a row has a problem that waiting does not cure.
  const incomplete = item.rows.some((row) => row.issue);
  const explainIncomplete = aged && automatic && item.source !== codexSource && incomplete;
  return (
    <p className={cn(small, "mt-2")}>
      {hostOnly ? "Claude on this Mac" : item.source}:{" "}
      {observed == null
        ? "time not reported"
        : `last observed ${stamp(observed)} · ${ageOf(nowMs - observed)}`}
      {!automatic && " · Imported"}
      {overdue && ". No newer reading has arrived in over an hour."}
      {explainIncomplete && `${overdue ? " " : ". "}Some limits can’t be compared yet.`}
      {checksStopped && <StoppedChecks />}
      {notice && <BoostLine notice={notice} nowMs={nowMs} />}
      {aged && !checksStopped && (
        <>
          {overdue || explainIncomplete ? " " : ". "}
          {automatic && item.source === codexSource
            ? "Codex records usage during activity on this Mac."
            : automatic
              ? "Saved readings are checked in the background."
              : "Imported readings don’t update on their own. Clear the import to return to automatic readings."}
        </>
      )}
    </p>
  );
}
