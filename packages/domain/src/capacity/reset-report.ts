import { isDeepStrictEqual } from "node:util";
import type { ResetObservation } from "./reset-cycle";
import { WEEK_MINUTES } from "./reset-use";
import { priceResetUsage, type ResetUsageRecord, type ResetUsageRun } from "./reset-cost";
import { confirmEndedWindow, measureResetGain, type ResetGainInput } from "./reset-gain";

type Window = Omit<ResetGainInput, "pushStartedAt" | "stoppedAt" | "firstRefillAt">;
interface Run extends ResetUsageRun {
  outcome: "merged" | "finished" | "failed" | "unresolved";
  retries: number;
}

/** These are observations of work authorized by the supervisor, never a launch request. */
export interface RecordedPush {
  account: string;
  event: string;
  start: number;
  stop: number;
  windows: readonly Window[];
  work: readonly Run[];
  usage: readonly ResetUsageRecord[];
  localTotalTokens: number | null;
}

export interface ResetCloseout {
  account: string;
  event: string;
  announcedAt: number;
  deadline: number;
  state: "confirmed" | "cancelled" | "missed" | "expired" | "inconclusive";
  firstRefillAt: number | null;
  asOf: number;
  reportedAt?: number;
  /** Supplied by the private journal, never the supervisor's receipt. */
  observations?: readonly ResetObservation[];
  push: RecordedPush | null;
  /** A supervisor attests that no extra starts were authorized. Absence is unknown. */
  noPush?: true;
  host?: { checked: number; constrained: number };
}

const stamp = (n: number) => Number.isSafeInteger(n) && n > 0;
function uniqueWork(push: RecordedPush, firstRefillAt: number | null, reportedAt: number) {
  const seen = new Map<string, Run | null>();
  let excluded = 0;
  for (const r of push.work) {
    if (
      !r.receiptId.trim() ||
      !stamp(r.startMs) ||
      r.startMs < push.start ||
      r.startMs >= push.stop ||
      (firstRefillAt !== null && r.startMs >= firstRefillAt) ||
      !stamp(r.endMs) ||
      r.endMs <= r.startMs ||
      r.endMs > reportedAt ||
      !Number.isSafeInteger(r.retries) ||
      r.retries < 0
    ) {
      excluded++;
      continue;
    }
    const previous = seen.get(r.receiptId);
    if (previous === undefined) seen.set(r.receiptId, r);
    else if (
      previous &&
      (r.startMs !== previous.startMs ||
        r.endMs !== previous.endMs ||
        r.outcome !== previous.outcome ||
        r.retries !== previous.retries)
    )
      seen.set(r.receiptId, null);
  }
  const runs = [...seen.values()].filter((run): run is Run => run !== null);
  return {
    runs,
    totals: {
      started: runs.length,
      completed: runs.filter((r) => r.outcome === "finished" || r.outcome === "merged").length,
      merged: runs.filter((r) => r.outcome === "merged").length,
      failures: runs.filter((r) => r.outcome === "failed").length,
      retries: runs.reduce((sum, r) => sum + r.retries, 0),
      ambiguous: seen.size - runs.length,
      excluded,
    },
  };
}

/** Require both exact old-period samples, including the allowance identity.
 * A pair of internally consistent supervisor labels is insufficient. */
function verifiedWindow(w: Window, source: ResetCloseout) {
  if (!w.accelerated || !source.observations?.length) return null;
  const { start, end } = w.accelerated;
  if (start.period !== end.period) return null;
  for (const endpoint of [start, end]) {
    if (
      endpoint.at < source.announcedAt ||
      endpoint.at > source.asOf ||
      (source.firstRefillAt !== null && endpoint.at >= source.firstRefillAt)
    )
      return null;
    const points = source.observations.filter(
      (p) =>
        p.observedAt === endpoint.at &&
        endpoint.period === `${p.durationMinutes}:${p.resetAt}` &&
        p.observedAt < p.resetAt &&
        (p.durationMinutes === WEEK_MINUTES
          ? "weekly"
          : p.durationMinutes === 24 * 60
            ? "daily"
            : "shorter") === w.kind
    );
    if (!points.length || points.some((p) => p.usedPercent !== endpoint.usedPercent)) return null;
  }
  return w.accelerated;
}

/** No raw IDs or account details in this projection. Recompute the same report for late receipts.
 * A deadline by itself cannot attribute work, confirm a refill or establish a cash change. */
export function assembleResetReport(event: ResetCloseout) {
  const { account, announcedAt, deadline, state, firstRefillAt, asOf, push } = event;
  if (
    !account.trim() ||
    !event.event.trim() ||
    ![asOf, announcedAt, deadline].every(stamp) ||
    announcedAt >= deadline ||
    asOf < announcedAt ||
    (event.reportedAt !== undefined &&
      (!stamp(event.reportedAt) || event.reportedAt < announcedAt || event.reportedAt > asOf)) ||
    (state === "confirmed") !== (firstRefillAt !== null) ||
    (firstRefillAt !== null &&
      (!stamp(firstRefillAt) || firstRefillAt <= announcedAt || firstRefillAt > asOf))
  )
    return null;
  if (event.noPush && push) return null;
  const host = event.host;
  if (
    host &&
    (!Number.isSafeInteger(host.checked) ||
      host.checked < 1 ||
      !Number.isSafeInteger(host.constrained) ||
      host.constrained < 0 ||
      host.constrained > host.checked)
  )
    return null;
  const summary = {
    announcedAt,
    deadline,
    state,
    firstRefillAt,
    asOf,
    reportedAt: event.reportedAt ?? null,
    host: host ? { checked: host.checked, constrained: host.constrained } : null,
  };
  if (event.noPush)
    return {
      ...summary,
      activity: "control" as const,
      work: {
        started: 0,
        completed: 0,
        merged: 0,
        failures: 0,
        retries: 0,
        ambiguous: 0,
        excluded: 0,
      },
      tokens: null,
      windows: [],
    };
  if (
    !push ||
    push.account !== account ||
    push.event !== event.event ||
    !stamp(push.start) ||
    !stamp(push.stop) ||
    push.start < announcedAt ||
    push.start >= push.stop ||
    push.stop > asOf ||
    (firstRefillAt !== null && push.start >= firstRefillAt)
  ) {
    return { ...summary, activity: "unknown" as const, work: null, tokens: null, windows: [] };
  }
  const { runs, totals } = uniqueWork(push, firstRefillAt, event.reportedAt ?? asOf);
  // Credit eventual outcomes to their start. Only responses before both cutoffs belong here.
  const cutoff = Math.min(push.stop, firstRefillAt ?? push.stop);
  const priorRuns = runs.map((run) => ({ ...run, endMs: Math.min(run.endMs, cutoff) }));
  const tokens = priceResetUsage(push.usage, {
    account,
    runs: priorRuns,
    localTotalTokens: push.localTotalTokens,
  });
  const windows = push.windows.map((w) =>
    measureResetGain({
      ...w,
      accelerated: verifiedWindow(w, event),
      pushStartedAt: push.start,
      stoppedAt: push.stop,
      firstRefillAt,
      monthlyFeeUsd: w.kind === "weekly" ? (w.monthlyFeeUsd ?? null) : null,
      billChangeUsd: w.kind === "weekly" ? (w.billChangeUsd ?? null) : null,
      displacedCostUsd: w.kind === "weekly" ? (w.displacedCostUsd ?? null) : null,
    })
  );
  return {
    ...summary,
    activity: "push" as const,
    pushStartedAt: push.start,
    stoppedAt: push.stop,
    work: totals,
    tokens,
    windows,
  };
}

type Summary = NonNullable<ReturnType<typeof assembleResetReport>>;
export interface ResetReports {
  /** Opaque local binding, never exposed in the public or owner summary. */
  readonly account: string;
  readonly entries: readonly {
    event: string;
    summary: Summary;
    observations?: readonly ResetObservation[];
  }[];
}

/** A newer account reading can arrive after the private snapshot has rotated.
 * Never reprice work inside an interval that can no longer be split at refill. */
function advanceObservation(old: Summary, next: Summary): Summary {
  if (
    next.state === old.state ||
    next.state === "inconclusive" ||
    (old.state === "missed" && next.state === "expired")
  )
    return old;
  const { state, asOf, firstRefillAt } = next;
  if (old.activity !== "push" || firstRefillAt === null)
    return { ...old, state, asOf, firstRefillAt };
  if (firstRefillAt <= old.stoppedAt) {
    return {
      announcedAt: old.announcedAt,
      deadline: old.deadline,
      host: old.host,
      asOf,
      state,
      firstRefillAt,
      reportedAt: old.reportedAt,
      activity: "unknown",
      work: null,
      tokens: null,
      windows: [],
    };
  }
  return {
    ...old,
    state,
    asOf,
    firstRefillAt,
    windows: old.windows.map((window) => confirmEndedWindow(window, firstRefillAt)),
  };
}

/** The reader supplies the authenticated account and a complete snapshot, not deltas.
 * Repeated notices replace one slot. Keep a local confirmation across late old frames.
 * The on-disk adapter limits the serialized history to its bounded private file. */
export function updateResetReports(
  previous: ResetReports | null,
  input: ResetCloseout
): ResetReports | null {
  const { account, event } = input;
  const book = previous?.account === account ? previous : null;
  const prior = book?.entries.find((row) => row.event === event);
  const reuse =
    prior?.summary.announcedAt === input.announcedAt && prior.summary.deadline === input.deadline;
  const observations = input.observations?.length
    ? input.observations
    : reuse
      ? prior.observations
      : undefined;
  let summary = assembleResetReport({ ...input, observations });
  if (!summary) return book;
  const entries = book?.entries ?? [];
  const old = prior?.summary;
  if (old) {
    if (old.asOf > summary.asOf || old.announcedAt !== summary.announcedAt) return book;
    if (old.firstRefillAt !== null && old.firstRefillAt !== summary.firstRefillAt) return book;
    if (old.state === "cancelled" && summary.state !== "cancelled") return book;
    if (old.deadline !== summary.deadline && old.activity !== "unknown") return book;
    if (
      (old.activity !== "unknown" && summary.activity !== old.activity) ||
      (old.reportedAt !== null &&
        (summary.reportedAt === null || summary.reportedAt < old.reportedAt))
    ) {
      const advanced = advanceObservation(old, summary);
      if (advanced === old) {
        // A rotated or older receipt cannot replace the work totals. A fresh
        // local sample can still complete the endpoints of a future receipt.
        if (!reuse || !input.observations?.length || old.state !== summary.state) return book;
        summary = { ...old, asOf: summary.asOf };
      } else {
        summary = advanced;
      }
    }
  }
  // A fresh sample can validate a late receipt even if the aggregate stayed
  // the same. Skip writes only when the clock alone changed.
  if (
    old &&
    isDeepStrictEqual(observations, prior.observations) &&
    isDeepStrictEqual({ ...summary, asOf: old.asOf }, old)
  )
    return book;
  const item = { event, summary, ...(observations?.length ? { observations } : {}) };
  return {
    account,
    entries: old ? entries.map((row) => (row.event === event ? item : row)) : [item, ...entries],
  };
}
