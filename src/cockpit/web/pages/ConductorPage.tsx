import { ConductorBrief } from "./ConductorBrief";
import { ConductorWindows } from "./ConductorWindows";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoadingState } from "../components/LoadingState";
import {
  claudeReasonCopy,
  fetchClaudeReading,
  type ClaudeFetch,
  type ClaudeUnavailableReason,
} from "../lib/conductor-claude";
import { ChevronDown, FileInput, RotateCcw } from "lucide-react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  LAST_OBSERVED,
  OVERDUE,
  counts,
  example,
  isOverdue,
  parseAssessment,
  project,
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
const number = (value: number) =>
  value.toLocaleString(undefined, { maximumFractionDigits: Math.abs(value) < 0.01 ? 8 : 2 });
const runs = (n: number) => (n === 1 ? "1 run" : n + " runs");
const points = (n: number) => number(n) + (n === 1 ? " point" : " points");
const maxFileSize = 64 * 1024;

// What a person can do about a reading the plan cannot use. Normal aging asks for
// nothing; an imported reading never renews itself, so only there is import the answer.
function advice(issue: string | undefined, automatic: boolean) {
  if (issue === LAST_OBSERVED) {
    return automatic
      ? "Comparisons resume with the next reading."
      : "Imported readings don’t update on their own; import a newer one to compare.";
  }
  if (issue === OVERDUE) {
    return automatic
      ? "No newer reading has arrived in over an hour; this page keeps checking."
      : "Import a newer reading to compare.";
  }
  return "Open a fresh assessment for the chosen model.";
}

function verdict({ rows, maximum }: Plan, count: number, automatic: boolean) {
  // A genuine problem outranks ordinary aging, so advice never hides it.
  const unavailable =
    rows.find((row) => row.issue && row.issue !== LAST_OBSERVED) ?? rows.find((row) => row.issue);
  if (unavailable)
    return [
      "Fit unknown",
      unavailable.label +
        " · " +
        (unavailable.issue === LAST_OBSERVED ? "last observed" : unavailable.issue) +
        ". " +
        advice(unavailable.issue, automatic),
    ];
  const reviewShort = rows.find((row) => (row.series[0] ?? 0) < 0);
  if (reviewShort)
    return [
      "Final review alone exceeds capacity",
      reviewShort.label +
        " would be " +
        points(Math.abs(reviewShort.series[0] ?? 0)) +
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
      "Start with final review to see the budget per run. Add a per-run estimate to test the plan.",
    ];
  const limit = rows.find((row) => row.limit === maximum);
  const short =
    limit && (limit.balance ?? 0) < 0 ? limit : rows.find((row) => (row.balance ?? 0) < 0);
  if (short) {
    const reason = short.label + " would be " + points(Math.abs(short.balance ?? 0)) + " short.";
    const renewal = short.resetAt ? " Scheduled renewal " + stamp(short.resetAt) + "." : "";
    const budget =
      short.ceiling === null
        ? ""
        : " Each run would need to use at most " + points(short.ceiling) + " of that allowance.";
    return [
      maximum === 0
        ? "Only final review fits"
        : "Room for " + runs(maximum ?? 0) + " and final review",
      "With " + runs(count) + ", " + reason + budget + renewal,
    ];
  }
  const title =
    count === 0
      ? "Final review fits on its own"
      : runs(count) + (count === 1 ? " fits" : " fit") + " alongside final review";
  return [
    title,
    limit && Number.isFinite(maximum)
      ? limit.label + " would be the first limit exceeded, at run " + ((maximum ?? 0) + 1) + "."
      : "Based on the current estimates for the reported allowances.",
  ];
}

// A column is one workload across all rows. The zero rule stays in the same
// place across allowances and the comparison uses that same vertical scale.
function Trace({
  row,
  alternative,
  count,
  scale,
  select,
}: {
  row: Line;
  alternative?: Line;
  count: number;
  scale: number;
  select: (n: number) => void;
}) {
  const y = (v: number) => 50 - (42 * v) / scale;
  const path = (line: Line) =>
    line.series.flatMap((v, i) => (v === null ? [] : [`${i + 0.5},${y(v)}`])).join(" ");
  return (
    <div className="relative col-span-2 row-start-2 h-24 md:col-span-1 md:col-start-2 md:row-start-1">
      <div className="absolute inset-x-0 top-1/2 border-t border-muted-foreground/50" />
      <svg
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        viewBox={`0 0 ${counts.length} 100`}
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
      <div className="absolute inset-0 grid grid-cols-7">
        {row.series.map((value, n) => {
          const selected = n === count;
          const label =
            value === null
              ? "unknown"
              : value < 0
                ? points(-value) + " short"
                : points(value) + " left";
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
              {value !== null && (
                <span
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
            ? "Enter a final review estimate below"
            : row.ceiling === null
              ? "Review exceeds allowance"
              : "Up to " + number(row.ceiling) + " pts per run"}
        </span>
      )}
      {row.issue && (
        <span
          className={cn(
            "pointer-events-none absolute left-2 top-2 text-xs",
            row.issue === LAST_OBSERVED ? "text-muted-foreground" : "text-warn-amber"
          )}
        >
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
  select,
}: {
  plan: Plan;
  alternative?: Plan;
  count: number;
  select: (n: number) => void;
}) {
  const scale = Math.max(
    1,
    ...[...plan.rows, ...(alternative?.rows ?? [])].flatMap((row) =>
      row.series.map((v) => Math.abs(v ?? 0))
    )
  );
  return (
    <section aria-label="Capacity after final review" className="border-y">
      <div className={cn(axis, "py-2")}>
        <h2 className="text-sm font-medium">Research runs</h2>
        <div className="col-span-2 row-start-2 mt-2 grid grid-cols-7 md:col-span-1 md:col-start-2 md:row-start-1 md:mt-0">
          {counts.map((n) => (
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
                  : number(row.left) + (row.issue ? "% last seen" : "% available")}
              </div>
            </div>
            <Trace row={row} alternative={other} count={count} scale={scale} select={select} />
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

function Planner({
  snapshot,
  time,
  automatic,
}: {
  snapshot: Snapshot;
  time: number;
  automatic: boolean;
}) {
  const [rows, setRows] = useState(snapshot.rows);
  const [count, setCount] = useState(snapshot === example ? 3 : 1);
  const [compare, setCompare] = useState(false);
  const plan = project(rows, count, false, time);
  const comparison = compare ? project(rows, count, true, time) : undefined;
  const [title, reason] = verdict(plan, count, automatic);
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
      </div>
      {!plan.rows.every((row) => row.issue) && (
        <>
          {snapshot !== example && (
            <div className="mb-6">
              <Estimates rows={rows} change={setRows} />
            </div>
          )}
          <Chart plan={plan} alternative={comparison} count={count} select={setCount} />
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
                    Dashed line ·{" "}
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

// One third of the 90-second planning lifetime, the cadence other cockpit pages use.
const CLAUDE_REREAD_MS = 30_000;
// A failed re-read keeps the last reading; these reasons mean the cause is
// transient. Any other reason (denied, not signed in, no reading) removes it.
const TRANSIENT_REASONS: ReadonlySet<ClaudeUnavailableReason> = new Set(["network", "unavailable"]);

type ClaudeReceipt = { result: ClaudeFetch; at: number; failure: ClaudeUnavailableReason | null };

export function ConductorPage({
  now = Date.now,
  loadClaude = (signal) => fetchClaudeReading(fetch, signal),
  refreshMs = CLAUDE_REREAD_MS,
}: {
  now?: () => number;
  /** Fetches the Claude reading. `null` disables it (paste-only). */
  loadClaude?: ((signal?: AbortSignal) => Promise<ClaudeFetch>) | null;
  /** How often a visible page re-reads the Claude reading. */
  refreshMs?: number;
}) {
  const [imported, setImported] = useState<(Snapshot & { revision: number })[]>([]);
  const revision = useRef(0);
  const lastGood = useRef<ClaudeReceipt | null>(null);
  const claude = useQuery({
    queryKey: ["conductor", "claude-reading"],
    // Stamped with the page clock at receipt, like a manual import. Freshness is
    // judged from the source's own observation time, so receiving an old
    // response again never makes it current.
    // The query's signal cancels an in-flight read when the page unmounts.
    queryFn: async ({ signal }): Promise<ClaudeReceipt | undefined> => {
      if (!loadClaude) return undefined;
      const result = await loadClaude(signal);
      if (signal.aborted) throw new DOMException("The read was cancelled", "AbortError");
      if (result.status === "ok") {
        lastGood.current = { result, at: now(), failure: null };
        return lastGood.current;
      }
      if (lastGood.current && TRANSIENT_REASONS.has(result.reason)) {
        return { ...lastGood.current, failure: result.reason };
      }
      lastGood.current = null;
      return { result, at: now(), failure: null };
    },
    enabled: loadClaude !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    // Visible pages re-read on a timer and on return; TanStack pauses the timer
    // while the tab is hidden.
    refetchOnWindowFocus: "always",
    refetchOnReconnect: false,
    refetchInterval: loadClaude === null ? false : refreshMs,
    refetchIntervalInBackground: false,
  });
  const received = claude.data;
  const stableAuto = useRef<{ key: string; snapshot: Snapshot & { revision: number } } | null>(
    null
  );
  // Derived from the query result in the same render that receives it, so no
  // committed render shows the example between a successful load and its use.
  // The same observations keep the same snapshot object, so a re-read that
  // changes nothing leaves the planner and its edits alone.
  const auto = useMemo(() => {
    if (received?.result.status !== "ok") {
      stableAuto.current = null;
      return null;
    }
    try {
      const parsed = parseAssessment(received.result.text, received.at);
      if (parsed.source !== claudeSource) return "unreadable" as const;
      const key = JSON.stringify(parsed.rows);
      if (stableAuto.current?.key === key) return stableAuto.current.snapshot;
      const snapshot = { ...parsed, revision: ++revision.current };
      stableAuto.current = { key, snapshot };
      return snapshot;
    } catch {
      // intentional-swallow: an unreadable automatic reading is reported as unavailable
      return "unreadable" as const;
    }
  }, [received]);
  // A Claude reading the user imported by hand always wins over the automatic one.
  const autoSnapshot =
    auto && auto !== "unreadable" && !imported.some((item) => item.source === claudeSource)
      ? auto
      : null;
  const snapshots = useMemo(
    () => [...(autoSnapshot ? [autoSnapshot] : []), ...imported],
    [autoSnapshot, imported]
  );
  const claudeReason: ClaudeUnavailableReason | null = (() => {
    if (loadClaude === null) return null;
    if (claude.isError) return "unavailable";
    return received?.result.status === "unavailable" ? received.result.reason : null;
  })();
  const claudeLoading = loadClaude !== null && claude.isPending;
  const importId = useRef(0);
  const [picked, setPicked] = useState<Snapshot | null>(null);
  const snapshot =
    picked && snapshots.some((item) => item === picked) ? picked : (snapshots[0] ?? example);
  const [tick, setTick] = useState(now);
  const time = Math.max(tick, received?.at ?? 0);
  useEffect(() => {
    if (!snapshots.length) return;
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
  const haveClaude = snapshots.some((item) => item.source === claudeSource);
  // A failed re-read keeps the last reading on screen and says why it could not be renewed.
  const reason: ClaudeUnavailableReason | null =
    (received?.failure ?? (claude.isError ? "unavailable" : null)) ||
    (haveClaude ? null : auto === "unreadable" ? "unavailable" : claudeReason);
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
      setPicked(selected);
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
      <header className="flex min-h-9 flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">
          Conductor{" "}
          <span className="ml-1 text-sm font-normal text-muted-foreground">
            Subscription capacity
          </span>
        </h1>
        <div className="relative flex flex-wrap gap-2 sm:mr-44">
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
      <details ref={importer} className="mt-2 sm:-mt-9">
        <summary className="ml-auto flex w-fit cursor-pointer list-none items-center gap-2 rounded border px-3 py-2 text-sm hover:bg-accent">
          <FileInput className="size-4" />
          Import limits from Codex
          <ChevronDown className="size-3" />
        </summary>
        <section className="mt-3 space-y-3 rounded-md border bg-card p-4 text-sm">
          <p>
            Claude limits load by themselves and stay current while this page is open. Codex limits
            can’t yet, so run this command inside a Codex session and paste its complete JSON output
            below.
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
            An assessment is a one-time reading of your limits. It stays in this tab and replaces
            only that provider’s data. Readings expire after at most 90 seconds. Files can be opened
            together.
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
      {!snapshots.length && !claudeLoading && (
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
      {snapshots.map((item) => (
        <ReadingStamp
          key={item.source}
          item={item}
          nowMs={time}
          automatic={item === autoSnapshot}
        />
      ))}
      {claudeLoading && !snapshots.length && (
        <LoadingState className="mt-4" message="Reading your Claude limits…" />
      )}
      <div hidden={claudeLoading && !snapshots.length}>
        <ConductorBrief snapshots={snapshots} nowMs={time} />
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
                  onClick={() => setPicked(item)}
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
                time={time}
                automatic={item === autoSnapshot}
              />
            </div>
          ))}
        </details>
      </div>
    </div>
  );
}

function ageOf(elapsedMs: number) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  return seconds < 60 ? `${seconds} s ago` : `${Math.floor(seconds / 60)} min ago`;
}

// When each reading was taken and how long ago. Once any row is past its
// planning lifetime the balances stay visible as observations and say so,
// without alarm. Only a reading this page collected itself is described as
// checked in the background; an imported one never renews on its own.
function ReadingStamp({
  item,
  nowMs,
  automatic,
}: {
  item: Snapshot;
  nowMs: number;
  automatic: boolean;
}) {
  const times = item.rows.flatMap((row) => (row.observedAt == null ? [] : [row.observedAt]));
  const observed = times.length ? Math.max(...times) : (item.assessedAt ?? null);
  const aged = item.rows.some((row) => row.expiresAt != null && row.expiresAt <= nowMs);
  const overdue = aged && isOverdue(observed, nowMs);
  // Nothing resumes by itself while a row has a problem that waiting does not cure.
  const incomplete = item.rows.some((row) => row.issue);
  return (
    <p className={cn(small, "mt-2")}>
      {item.source}:{" "}
      {observed == null
        ? "time not reported"
        : `last observed ${stamp(observed)} · ${ageOf(nowMs - observed)}`}
      {aged && (
        <>
          {". "}
          {overdue ? "No newer reading has arrived in over an hour. " : ""}
          {automatic
            ? incomplete
              ? "These are the last observed values. Some of them can’t be compared yet. Claude limits are checked in the background while this page is open."
              : "These are the last observed values; time-based comparisons resume with the next reading. Claude limits are checked in the background while this page is open."
            : "These are the last observed values. Imported readings don’t update on their own; import a newer one to compare."}
        </>
      )}
    </p>
  );
}
