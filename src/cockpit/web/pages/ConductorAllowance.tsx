import { useMutation } from "@tanstack/react-query";
import type { AntigravityPlan } from "@minsky/domain/capacity/antigravity";
import { Button } from "../components/ui/button";
import {
  fableUsable,
  isAged,
  provisionalHorizon,
  readingIssue,
  type PlanRow,
  type Snapshot,
} from "../lib/conductor";
import { cn } from "../lib/utils";

type Groups = Array<AntigravityPlan["groups"][number] & { expired: ("weekly" | "fiveHour")[] }>;
type Reading = { observedAt: number; groups: Groups };
export type GroupLoader = () => Promise<Reading>;
const denied = "Only the Cockpit owner can check these limits.";
const unavailable = "Couldn’t read limits. Check that agy is signed in on this Mac.";
const muted = "text-xs text-muted-foreground";
const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const weekly = "Weekly";
const shortWindow = "5 hours";

async function checkGroups(): Promise<Reading> {
  const response = await fetch("/api/conductor/antigravity-reading", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401 || response.status === 403) throw new Error(denied);
  if (!response.ok) throw new Error(unavailable);
  const result = await response.json();
  if (!Array.isArray(result?.groups) || !Number.isFinite(result.observedAt))
    throw new Error(unavailable);
  return result;
}

function groupRows(group: Groups[number], observedAt: number): PlanRow[] {
  return (
    [
      ["weekly", weekly],
      ["fiveHour", shortWindow],
    ] as const
  ).map(([key, label]) => {
    const limit = group[key];
    return {
      label,
      issue: group.expired.includes(key) ? "Renewal passed" : undefined,
      observedAt,
      expiresAt: observedAt + provisionalHorizon,
      left: limit ? limit.remainingFraction * 100 : null,
      resetAt: limit?.resetsAt ? Date.parse(limit.resetsAt) : null,
      review: null,
      run: null,
    };
  });
}

function percent(value: number) {
  if (value > 0 && value < 0.1) return "<0.1%";
  if (value < 100 && value > 99.9) return ">99.9%";
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%";
}

function windowName(row: PlanRow) {
  if (!row.durationMinutes) return row.label;
  const duration =
    row.durationMinutes === 10080
      ? weekly
      : row.durationMinutes === 300
        ? shortWindow
        : row.durationMinutes + " min";
  if (row.scope === "none") return duration;
  const model = row.scope === "all" ? "Shared" : row.label.split(" ")[0];
  return model + " · " + duration.toLowerCase();
}

function Limits({
  name,
  rows,
  nowMs,
  pending,
  imported,
}: {
  name: string;
  rows: PlanRow[];
  nowMs: number;
  pending?: boolean;
  imported?: boolean;
}) {
  const observed = rows[0]?.observedAt;
  const common = observed != null && rows.every((row) => row.observedAt === observed);
  const fable = rows.some((row) => row.scope === "model:fable") ? fableUsable(rows, nowMs) : null;
  const aged = rows.some((row) => isAged(row, nowMs));
  return (
    <div role="group" aria-label={name} className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="font-semibold">{name}</h3>
        <span className={muted}>
          {imported && "Imported · "}
          {common && "Observed " + timeFormat.format(observed)}
        </span>
      </div>
      {!rows.length && <p className={muted}>{pending ? "Reading…" : "No reading"}</p>}
      {rows.map((row) => {
        const issue = readingIssue(row, nowMs);
        const left = issue ? null : row.left;
        const stale = isAged(row, nowMs);
        return (
          <div
            key={row.label}
            className="mt-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-sm lg:grid-cols-[minmax(9rem,1fr)_minmax(5rem,1fr)_6rem_minmax(12rem,1fr)]"
          >
            <span>
              {windowName(row)}
              {left === 0 && !stale && (
                <span className="ml-2 text-xs text-warn-amber">Exhausted</span>
              )}
            </span>
            <div
              aria-hidden="true"
              className="hidden h-1.5 overflow-hidden rounded-full bg-muted lg:block"
            >
              {left !== null && (
                <div
                  className={cn(
                    "h-full rounded-full",
                    stale ? "bg-muted-foreground" : "bg-primary"
                  )}
                  style={{ width: left + "%" }}
                />
              )}
            </div>
            <strong
              className={cn(
                "text-right tabular-nums",
                stale && "text-muted-foreground",
                left === 0 && !stale && "text-warn-amber"
              )}
            >
              {left === null ? "Unknown" : percent(left)}
            </strong>
            <span className={cn(muted, "col-span-2 lg:col-span-1 lg:text-right")}>
              {issue ? (
                issue
              ) : (
                <>
                  {stale && <span className="text-warn-amber">Stale · </span>}
                  {row.resetAt ? "Renews " + timeFormat.format(row.resetAt) : "Renewal unknown"}
                </>
              )}
              {!common && (
                <span className="block">
                  {row.observedAt
                    ? "Observed " + timeFormat.format(row.observedAt)
                    : "Observation time unknown"}
                </span>
              )}
            </span>
          </div>
        );
      })}
      {fable && (
        <p className={cn(muted, "mt-2")}>
          {"unknown" in fable
            ? "Usable Fable allowance unknown."
            : `Fable can use ${fable.usable.toLocaleString(undefined, { maximumFractionDigits: 2 }) + "%"} of its week${aged ? " at last reading" : ""}. ${fable.binds === "shared" ? "Shared week limits use." : fable.binds === "both" ? "Both weekly limits apply." : "Fable’s week limits use."}`}
        </p>
      )}
    </div>
  );
}

export function ConductorAllowance({
  snapshots,
  nowMs,
  load = checkGroups,
  claudeLoading,
  codexLoading,
}: {
  snapshots: Snapshot[];
  nowMs: number;
  load?: GroupLoader;
  claudeLoading: boolean;
  codexLoading: boolean;
}) {
  const check = useMutation({
    mutationFn: () => load(),
    retry: false,
    networkMode: "always",
    gcTime: 0,
  });
  const reading = check.data;
  return (
    <section aria-label="Remaining allowance" className="mb-5">
      <h2 className="mb-2 text-xl font-semibold tracking-tight">Remaining allowance</h2>
      <div className="divide-y border-y">
        {["Codex", "Claude"].map((name) => {
          const snapshot = snapshots.find((item) => item.source === name);
          return (
            <Limits
              key={name}
              name={name}
              rows={snapshot?.rows ?? []}
              nowMs={nowMs}
              pending={name === "Claude" ? claudeLoading : codexLoading}
              imported={snapshot && "revision" in snapshot && snapshot.revision !== 0}
            />
          );
        })}
        <div className="py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold">Antigravity</h3>
              <p className={muted}>Separate limits by model group. Checking contacts Google.</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={check.isPending}
              onClick={() => check.mutate()}
            >
              {check.isPending ? "Checking…" : "Check Antigravity"}
            </Button>
          </div>
          {check.isError && (
            <p role="alert" className="mt-2 text-sm text-warn-amber">
              {check.error.message === denied ? denied : unavailable}
            </p>
          )}
          {reading?.groups.map((group) => (
            <Limits
              key={group.models}
              name={group.models}
              rows={groupRows(group, reading.observedAt)}
              nowMs={nowMs}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
