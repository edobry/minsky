import { useGrokPool, type GrokLoader } from "./conductor-grok";
import type { PaceHistory } from "../lib/conductor-history";
import type { ResetDay, ResetView } from "../lib/conductor-reset";
import { ConductorOutlook, type Timings } from "./ConductorOutlook";
import type { PlanReading } from "../lib/conductor-plan";
import type { Refresh } from "../lib/conductor-claude";
import { z } from "zod";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useSyncExternalStore } from "react";
import { ChevronDown, TriangleAlert, CirclePause } from "lucide-react";
import type { AntigravityPlan } from "@minsky/domain/capacity/antigravity";
import {
  isAged,
  provisionalHorizon,
  type Alert,
  type PlanRow,
  type Snapshot,
} from "../lib/conductor";
import {
  localDateTime as stamp,
  clockOptions,
  NEAR_EMPTY,
  allowance,
  FIVE_HOURS,
  issueOf,
  percent,
  period,
  WEEK,
} from "../lib/conductor-allowance";
import { cn } from "../lib/utils";

type Groups = Array<
  AntigravityPlan["groups"][number] & { expired: ("weekly" | "fiveHour")[]; timing?: unknown }
>;
type Reading = { observedAt: number; groups: Groups };
export type GroupLoader = (signal: AbortSignal) => Promise<Reading>;

const unavailable = "Limits unavailable";
const muted = "text-xs text-muted-foreground";
const clock = new Intl.DateTimeFormat(undefined, clockOptions);
const visible = () => !document.hidden;
function onVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

const windowSchema = z
  .object({
    remainingFraction: z.number().min(0).max(1),
    resetsAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .nullable();
const quotaResponse = z.object({
  observedAt: z.int().min(0).max(8_640_000_000_000_000),
  groups: z
    .array(
      z.object({
        models: z.enum(["Gemini", "Claude and GPT"]),
        expired: z.array(z.enum(["weekly", "fiveHour"])),
        availability: z.enum(["headroom", "exhausted", "unknown"]),
        timing: z.unknown().optional(),
        weekly: windowSchema,
        fiveHour: windowSchema,
      })
    )
    .min(1),
});
export async function checkGroups(signal: AbortSignal): Promise<Reading> {
  const response = await fetch("/api/conductor/antigravity-reading", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (response.status >= 500) throw new TypeError(unavailable);
  if (!response.ok) throw new Error(unavailable);
  const result = quotaResponse.parse(await response.json());
  return result;
}

function groupRows(group: Groups[number], observedAt: number): PlanRow[] {
  return (["weekly", "fiveHour"] as const).map((key) => {
    const limit = group[key];
    return {
      label: key === "weekly" ? "Weekly" : "5 hours",
      durationMinutes: key === "weekly" ? WEEK : FIVE_HOURS,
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

function renewal(row: PlanRow, nowMs: number) {
  if (!row.resetAt)
    return row.left === 100 ? "Full · no renewal time reported" : "Renewal time not reported";
  const today = new Date(row.resetAt).toDateString() === new Date(nowMs).toDateString();
  return today ? "Renews at " + clock.format(row.resetAt) : "Renews " + stamp.format(row.resetAt);
}

type Entry = { name: string; rows: PlanRow[]; pending?: boolean; source?: "grok-cli" };
type Balance = ReturnType<typeof allowance>;

function Evidence({
  entry,
  nowMs,
  counterOnly,
}: {
  entry: Entry;
  nowMs: number;
  counterOnly?: boolean;
}) {
  return (
    <div className="mt-3 divide-y border-t">
      {entry.rows.map((row) => {
        const issue = issueOf(row, nowMs);
        const raw = row.scope === "model:fable";
        return (
          <div key={row.label} className="py-2 text-sm">
            <div className="flex justify-between gap-2">
              <span>
                {row.label}
                {raw ? " (raw cap)" : ""}
              </span>
              <span className="tabular-nums">
                {issue
                  ? `Status · ${issue}`
                  : row.left === null
                    ? "Unknown"
                    : raw
                      ? percent(row.left)
                      : `${percent(row.left)} ${isAged(row, nowMs) ? "last seen" : counterOnly ? "reported" : "left"}`}
              </span>
            </div>
            <div className={cn(muted, "flex flex-wrap justify-between gap-x-2")}>
              <span>
                {row.observedAt
                  ? "Observed " + stamp.format(row.observedAt)
                  : "Observation time unknown"}
                {!issue && isAged(row, nowMs) ? " · Last known" : ""}
              </span>
              {!issue && <span>{renewal(row, nowMs)}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Gauge({ left, stale }: { left: number; stale: boolean }) {
  return (
    <div className="relative grid size-20 shrink-0 place-items-center sm:size-24">
      <svg
        viewBox="0 0 100 100"
        className="absolute inset-0 size-full -rotate-90 fill-none stroke-current"
        aria-hidden="true"
      >
        <circle cx="50" cy="50" r="44" strokeWidth="8" opacity=".18" />
        <circle
          cx="50"
          cy="50"
          r="44"
          strokeWidth="8"
          pathLength="100"
          strokeLinecap={left ? "round" : "butt"}
          strokeDasharray={`${left} 100`}
        />
      </svg>
      <span className="text-center">
        <strong
          className={cn(
            "block font-semibold tracking-tight tabular-nums",
            percent(left).length > 4 ? "text-sm" : "text-xl sm:text-2xl"
          )}
        >
          {percent(left)}
        </strong>
        <span className="text-xs">{stale ? "last seen" : "left"}</span>
      </span>
    </div>
  );
}

function Provider({
  entry,
  balance,
  nowMs,
  group = false,
  counterOnly = false,
}: {
  entry: Entry;
  balance: Balance;
  nowMs: number;
  group?: boolean;
  counterOnly?: boolean;
}) {
  const { name, rows, pending } = entry;
  // Keep the counter for inspection. It cannot lift an earlier confirmed stop in this window.
  if (counterOnly) {
    return (
      <div
        role="group"
        aria-label={name}
        className="rounded-2xl border border-warn-red/40 bg-warn-red/10 p-4 sm:p-5"
      >
        <h3 className="text-lg font-semibold text-warn-red">{name} is out of quota</h3>
        <p className={muted}>These counters do not reflect the limit already reached.</p>
        <details>
          <summary className="cursor-pointer py-3 text-sm">All {name} limits</summary>
          <Evidence entry={entry} nowMs={nowMs} counterOnly />
        </details>
      </div>
    );
  }
  const { left, lead, note, stale, incomplete, severity } = balance;
  const empty = severity === "empty";
  const warning = empty || severity === "low" || (stale && left !== null && left <= NEAR_EMPTY);
  const Icon = empty ? CirclePause : TriangleAlert;
  const heading =
    stale && warning
      ? name + (left === 0 ? " was out of quota" : " was almost out")
      : empty
        ? group
          ? "Out of quota"
          : name + " is out of quota"
        : severity === "low"
          ? name + " is almost out"
          : name;
  const issue = rows.map((row) => issueOf(row, nowMs)).find(Boolean);
  const window =
    lead &&
    (lead.scope === "all"
      ? "Shared " + period(lead)
      : lead.durationMinutes === WEEK
        ? "Weekly"
        : period(lead));
  const accent = empty ? "text-warn-red" : "text-warn-amber";
  return (
    <div
      role="group"
      aria-label={name}
      className={cn(
        "min-w-0",
        group ? "py-3" : "rounded-2xl border bg-card p-4 sm:p-5",
        warning &&
          !group &&
          (empty ? "border-warn-red/40 bg-warn-red/10" : "border-warn-amber/40 bg-warn-amber/10")
      )}
    >
      <div className={cn("relative", rows.length && "pr-6")}>
        <div className={cn("flex gap-3", warning && !group ? "items-center" : "items-start")}>
          {warning && !group && left !== null && (
            <div className={accent}>
              <Gauge left={left} stale={stale} />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <h3
                className={cn(
                  "font-semibold tracking-tight text-balance",
                  group ? "text-sm" : "text-lg",
                  warning && accent
                )}
              >
                {warning && (
                  <Icon aria-hidden="true" className="mr-1.5 inline size-4 align-[-2px]" />
                )}
                {group && empty ? (
                  <>
                    <span>{name}</span> · <span>{heading}</span>
                  </>
                ) : (
                  heading
                )}
              </h3>
              {(!warning || group) && left !== null && (
                <strong
                  className={cn(
                    "tabular-nums",
                    group ? "text-base" : "text-xl",
                    warning ? accent : stale ? "text-muted-foreground" : "text-primary"
                  )}
                >
                  {percent(left)}
                </strong>
              )}
            </div>
            {left !== null && (!warning || group) && (
              <div
                aria-hidden="true"
                className="my-2 h-1.5 overflow-hidden rounded-full bg-foreground/10"
              >
                <div
                  className={cn(
                    "h-full rounded-full",
                    empty
                      ? "bg-warn-red"
                      : warning
                        ? "bg-warn-amber"
                        : stale
                          ? "bg-muted-foreground"
                          : "bg-primary"
                  )}
                  style={{ width: left + "%" }}
                />
              </div>
            )}
            {lead ? (
              <div
                className={cn(
                  "mt-1 text-xs leading-5",
                  warning ? "text-foreground" : "text-muted-foreground"
                )}
              >
                {stale && (
                  <p className="text-warn-amber">
                    Last reading ·{" "}
                    {lead.observedAt ? (
                      <span className="inline-block">{stamp.format(lead.observedAt)}</span>
                    ) : (
                      "Time unknown"
                    )}
                  </p>
                )}
                <span className="inline-block first-letter:uppercase">{window}</span>
                {warning && !group ? <br /> : " · "}
                <span className="inline-block">{renewal(lead, nowMs)}</span>
                {entry.source === "grok-cli" && lead.observedAt != null && (
                  <p>
                    Signed-in Grok CLI ·{" "}
                    <time dateTime={new Date(lead.observedAt).toISOString()}>
                      {stamp.format(lead.observedAt)}
                    </time>
                  </p>
                )}
                {incomplete && !stale && !empty && (
                  <p>{issue && issue !== "Not reported" ? issue : "Other limits unconfirmed"}</p>
                )}
              </div>
            ) : (
              <p className={muted}>
                {pending ? "Reading…" : rows.length ? "No current balance" : "No reading"}
              </p>
            )}
          </div>
        </div>
        {balance.alongside.map((row) => {
          if (row.left === null) return null;
          const low = row.left <= NEAR_EMPTY;
          const state = row.left === 0 ? "empty" : low ? "almost out" : "";
          const scope =
            row.scope === "all" ? "Shared " : row.scope === "model:fable" ? "Fable " : "";
          return (
            <p
              key={row.label}
              className={cn(
                "mt-2 text-xs leading-5 first-letter:uppercase",
                row.left === 0 ? "text-warn-red" : low ? "text-warn-amber" : "text-muted-foreground"
              )}
            >
              {scope}
              {period(row)}
              {state ? " " + state : ""} · {percent(row.left)} ·{" "}
              <span className="inline-block">{renewal(row, nowMs)}</span>
            </p>
          );
        })}
        {note && (
          <p className="mt-3 border-t border-current/10 pt-2.5 text-sm font-medium">{note}</p>
        )}
        {!!rows.length && (
          <details className="group/limits">
            <summary
              className={cn(
                muted,
                "absolute inset-x-0 top-0 flex h-11 cursor-pointer list-none items-center justify-end rounded-sm hover:text-foreground focus-visible:outline-primary [&::-webkit-details-marker]:hidden"
              )}
            >
              <span className="sr-only">All {name} limits</span>
              <ChevronDown aria-hidden="true" className="size-4 group-open/limits:rotate-180" />
            </summary>
            {group && name === "Other models" && (
              <p className={muted}>
                Shared Antigravity allowance including Claude models. Separate from Claude’s own
                subscription.
              </p>
            )}
            <Evidence entry={entry} nowMs={nowMs} />
          </details>
        )}
      </div>
    </div>
  );
}

export function ConductorAllowance({
  executive,
  snapshots,
  nowMs,
  load,
  loadGrok,
  refreshMs,
  claudeLoading,
  codexLoading,
  claudeNotice,
  codexNotice,
  claudeAlerts,
  codexAlerts,
  resetOutlook,
  resetDay,
  refilledAt,
  paceHistory,
  timings,
  plan,
  refresh,
  last,
}: {
  snapshots: Snapshot[];
  resetOutlook?: ResetView;
  resetDay?: ResetDay;
  refilledAt?: number;
  paceHistory?: PaceHistory;
  executive?: boolean;
  timings?: Timings;
  plan?: PlanReading | null;
  refresh?: Refresh;
  last?: (Snapshot | null | undefined)[];
  nowMs: number;
  load?: GroupLoader | null;
  loadGrok?: GrokLoader | null;
  refreshMs?: number;
  claudeNotice?: ReactNode;
  codexNotice?: ReactNode;
  claudeAlerts?: Alert[];
  codexAlerts?: Alert[];
  claudeLoading: boolean;
  codexLoading: boolean;
}) {
  const active = useSyncExternalStore(onVisibility, visible, () => false);
  const grok = useGrokPool(loadGrok, active, nowMs);
  // Keep a single query across consumers. Don't cancel and restart the provider read
  // during a Strict Mode remount. Stop periodic reads on failure until a new visit.
  const query = useQuery({
    queryKey: ["conductor", "antigravity"],
    queryFn: async ({ signal }) => {
      // Strict Mode discards the first subscription synchronously. Only start a live read.
      await Promise.resolve();
      signal.throwIfAborted();
      try {
        return (await load?.(signal)) ?? null;
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError"))
          throw error;
        // Replace cached data on denial or invalid responses. Later network errors
        // must never expose a reading from before access was lost.
        return null;
      }
    },
    enabled: !!load && active,
    retry: false,
    gcTime: 0,
    staleTime: (q) => (q.state.data && q.state.status === "success" ? (refreshMs ?? Infinity) : 0),
    refetchInterval: (q) =>
      active && q.state.status === "success" && q.state.data && load ? (refreshMs ?? false) : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const entries = ["Claude", "Codex"].map((name) => {
    const current = snapshots.find((s) => s.source === name);
    const prior = last?.find((s) => s?.source === name);
    // The receipt marks a failed attempt explicitly, even if its retained
    // observation is still within the normal freshness window.
    const entry = {
      name,
      rows: prior ? prior.rows.map((row) => ({ ...row, expiresAt: 0 })) : (current?.rows ?? []),
      pending: name === "Claude" ? claudeLoading : codexLoading,
      notice: name === "Claude" ? claudeNotice : codexNotice,
      alerts: name === "Claude" ? claudeAlerts : codexAlerts,
      stamped: name === "Claude" && !!current && !!claudeNotice,
    };
    return { entry, balance: allowance(entry.rows, nowMs) };
  });
  const reading = !load || query.isError ? null : query.data;
  const priorGroups = load && query.isError ? query.data : null;
  const observed = reading ?? priorGroups;
  const groups = ["Gemini", "Other models"].map((name, i) => {
    const group = observed?.groups.find(
      (g) => g.models === (i === 0 ? "Gemini" : "Claude and GPT")
    );
    const missed =
      i === 0 && load && !query.isPending && !reading
        ? "Antigravity didn’t update. It will try again when you return."
        : null;
    return {
      name,
      rows:
        group && observed
          ? groupRows(group, observed.observedAt).map((r) =>
              priorGroups ? { ...r, expiresAt: 0 } : r
            )
          : [],
      groupTiming:
        !priorGroups &&
        group &&
        observed?.groups.filter((g) => g.models === group.models).length === 1
          ? group.timing
          : undefined,
      eligible:
        group?.availability === "headroom" &&
        !!group.weekly?.resetsAt &&
        !!group.fiveHour?.resetsAt,
      pending: !!load && query.isPending,
      notice: missed,
      alerts: missed ? [{ label: "No update", detail: missed }] : [],
    };
  });
  return (
    <ConductorOutlook
      executive={executive}
      pools={[...entries.map((pair) => pair.entry), ...groups, ...(grok ? [grok] : [])]}
      plan={plan}
      resetOutlook={resetOutlook}
      resetDay={resetDay}
      refilledAt={refilledAt}
      paceHistory={paceHistory}
      timings={timings}
      now={nowMs}
      refresh={refresh}
    >
      {(rebounded) => (
        <section aria-label="Remaining allowance" className="border-b">
          <details>
            <summary className="cursor-pointer py-3 text-sm font-medium hover:text-primary">
              Limits, renewals and last readings
            </summary>
            <div className="grid gap-3 lg:grid-cols-2">
              {entries.map(({ entry, balance }) => (
                <Provider
                  key={entry.name}
                  entry={entry}
                  balance={balance}
                  nowMs={nowMs}
                  counterOnly={rebounded.has(entry.name)}
                />
              ))}
            </div>
            <div className="mt-3 rounded-2xl border bg-card px-4 pt-3 sm:px-5">
              <h3 className="text-lg font-semibold tracking-tight">Antigravity</h3>
              {reading ? (
                <div className="grid divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
                  {reading.groups
                    .slice()
                    .sort((a, b) => Number(b.models === "Gemini") - Number(a.models === "Gemini"))
                    .map((group) => {
                      const rows = groupRows(group, reading.observedAt);
                      return (
                        <div key={group.models} className="lg:odd:pr-5 lg:even:pl-5">
                          <Provider
                            entry={{
                              name: group.models === "Gemini" ? "Gemini" : "Other models",
                              rows,
                            }}
                            balance={allowance(rows, nowMs)}
                            nowMs={nowMs}
                            group
                          />
                        </div>
                      );
                    })}
                </div>
              ) : (
                <p className={cn(muted, "pb-4 pt-1")}>
                  {load && query.isPending ? "Reading…" : unavailable}
                </p>
              )}
            </div>
            {grok && (
              <div className="mt-3">
                <Provider
                  entry={{ ...grok, name: grok.plan ? `Grok Build · ${grok.plan}` : grok.name }}
                  balance={allowance(grok.rows, nowMs)}
                  nowMs={nowMs}
                />
              </div>
            )}
          </details>
        </section>
      )}
    </ConductorOutlook>
  );
}
