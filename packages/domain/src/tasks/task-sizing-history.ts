import { z } from "zod";
import { directSummary, type DirectCharge, type SharedActivity } from "./task-sizing-direct";
import { sizingComparison, sizingReference } from "./task-sizing";
import {
  compareCapacityByVersion,
  compareForecasts,
  referenceRange,
  type Comparison,
} from "./task-sizing-accuracy";
import {
  observedUsage,
  workerAttribution,
  type FeedbackTask,
  type Launch,
  type Opening,
  type WorkerReading,
  type WorkspaceLink,
} from "./task-sizing-feedback";
import { capacityV1, legacySizingV2 } from "./task-sizing-calibration";
import { quantile } from "./task-sizing-model";
import { taskTimeline } from "./task-sizing-timeline";

export interface HistoryWindow {
  since?: string;
  until?: string;
}

export interface HistoryRow {
  taskId: string;
  project: string;
  status: string;
  created: number;
  recorded: number | null;
  forecast: unknown;
  comparison: unknown;
  incomplete: boolean;
  // A later action can attest to an earlier opening without establishing its size.
  openings?: { number: number; at: number }[];
  // Selected independently of the capped arrays, including a late webhook.
  merge?: {
    at: number;
    number: number;
    source: "webhook" | "project-event";
    openedAt: number | null;
  } | null;
  workspaces: WorkspaceLink[];
  directAuthors?: FeedbackTask["directAuthors"];
  launches: Launch[];
  events: { at: number; status?: string; createdPr?: number; mergedPr?: number }[];
  receipts: {
    number: number;
    delivery: string;
    action: string;
    at: number;
    changed: number;
    mergedAt: number | null;
    head: string;
    files: number | null;
  }[];
  reviews: (Opening["reviews"][number] & { number: number })[];
}

interface Evidence extends HistoryWindow {
  rows: HistoryRow[];
  measuredAt: number;
  workers: WorkerReading[];
  direct?: DirectCharge[];
  shared?: SharedActivity[];
  issues: string[];
  truncated: boolean;
}

export function measurementTarget(row: HistoryRow, measuredAt: number): FeedbackTask {
  return {
    taskId: row.taskId,
    status: row.status,
    ready: row.recorded ?? row.created,
    created: row.created,
    ...(row.directAuthors && { directAuthors: row.directAuthors }),
    through: Math.min(row.merge?.at ?? measuredAt, measuredAt),
    forecast: row.forecast,
    launches: row.launches.filter((l) => l.started >= row.created),
    workspaces: row.workspaces.filter((w) => w.started >= row.created),
    pulls: [],
  };
}
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const version = z.string().regex(/^minsky-\d{4}-\d\d-\d\d-v\d+$/);
const positive = z.number().positive();
const range = z.object({
  estimate: positive,
  low: positive,
  high: positive,
  aboveTrainingUpperThird: z.boolean().optional(),
  outsideTrainingRange: z.boolean().optional(),
});
const projection = z
  .object({
    version,
    state: z.literal("estimated"),
    breadth: range.extend({ unit: z.literal("opening-pr-files") }),
    workload: range.extend({ unit: z.literal(sizingReference.unit) }),
  })
  .refine((r) => r.breadth.low <= r.breadth.high && r.workload.low <= r.workload.high);
const limits = z
  .object({ smallMax: positive, mediumMax: positive })
  .refine((l) => l.smallMax <= l.mediumMax);
const reference = z.object({
  method: z.literal(sizingComparison.method),
  version,
  before: z.iso.date(),
  unit: z.literal(sizingReference.unit),
  medians: z.object({ breadth: positive, workload: positive }),
  breadthLimits: limits,
  workloadLimits: limits,
  byWorker: z.record(
    z.string(),
    z
      .object({
        count: z.int().positive(),
        p10: positive,
        p50: positive,
        p90: positive,
      })
      .refine((w) => w.p10 <= w.p50 && w.p50 <= w.p90)
  ),
});
// A malformed extra field must not invalidate either of the older forecasts.
// Retain the exact, version-specific ranges independently of future prices.
function recordedRange(r: (typeof capacityV1.byModel)[keyof typeof capacityV1.byModel]) {
  return z.object({
    low: z.literal(r.low),
    estimate: z.literal(r.estimate),
    high: z.literal(r.high),
  });
}
const recordedCapacity = z.object({
  capacity: z.object({
    version: z.literal(capacityV1.version),
    before: z.literal(capacityV1.before),
    support: z.literal(capacityV1.support),
    byModel: z.object({
      "claude-sonnet-5-6": recordedRange(capacityV1.byModel["claude-sonnet-5-6"]),
      "claude-opus-5-6": recordedRange(capacityV1.byModel["claude-opus-5-6"]),
      "claude-fable-5-2": recordedRange(capacityV1.byModel["claude-fable-5-2"]),
    }),
  }),
});
const descriptor = z.object({ version, state: z.string() });
type Snapshot = z.output<typeof projection>;

function provider(rows: WorkerReading[], source: WorkerReading["source"]) {
  const readings = rows.filter((r) => r.source === source);
  const complete = readings.filter((r) => r.state === "complete" && r.tokens !== null);
  return {
    observed: readings.length,
    measured: complete.length,
    tokens: complete.length ? complete.reduce((n, r) => n + (r.tokens ?? 0), 0) : null,
    weighted:
      complete.length && complete.every((r) => r.weighted !== null)
        ? complete.reduce((n, r) => n + (r.weighted ?? 0), 0)
        : null,
    readings: readings.map((r) => ({
      attribution: workerAttribution(r),
      model: r.model,
      started: r.started,
      ended: r.ended ?? null,
      state: r.state,
      tokens: r.tokens,
      weighted: r.weighted,
    })),
  };
}

/** Refuse a whole-thread total when the last turn is missing or after merge.
 * Keep the attempt so the first readable retry never becomes the first launch. */
function inWindow(workers: WorkerReading[], created: number, through: number): WorkerReading[] {
  return workers
    .filter((w) => w.started >= created && w.started <= through)
    .map((w) => {
      if (w.ended != null && w.ended <= through && w.ended >= w.started) return w;
      return {
        ...w,
        state: w.state === "complete" ? "incomplete" : w.state,
        ended: null,
        tokens: null,
        cached: null,
        weighted: null,
      };
    });
}

function pairing(row: HistoryRow, snap: Snapshot) {
  const parsed = reference.safeParse(row.comparison);
  if (
    parsed.success &&
    parsed.data.version === snap.version &&
    row.recorded !== null &&
    parsed.data.before <= day(row.recorded)
  )
    return parsed.data;
  // The previous revision recorded its fixed calibration ID but no challenger.
  // Never use a newer fit to relabel it or credit a prospective comparison.
  if (
    row.comparison == null &&
    snap.version === legacySizingV2.version &&
    row.recorded !== null &&
    legacySizingV2.before <= day(row.recorded)
  ) {
    const byWorker: z.output<typeof reference>["byWorker"] = {};
    return { ...legacySizingV2, method: null, byWorker };
  }
  return null;
}

function observe(
  row: HistoryRow,
  workers: WorkerReading[],
  measuredAt: number,
  direct?: DirectCharge[],
  shared: SharedActivity[] = []
) {
  const timeline = taskTimeline(row, measuredAt);
  const through = timeline.mergedAt ?? measuredAt;
  const readings = inWindow(workers, row.created, through);
  const opening = timeline.pulls[0];
  const workEvidence =
    [
      ...(timeline.firstWork !== null ? [{ source: "status", at: timeline.firstWork }] : []),
      ...(timeline.firstInReview !== null
        ? [{ source: "review-status", at: timeline.firstInReview }]
        : []),
      ...(timeline.mergedAt !== null ? [{ source: "merge", at: timeline.mergedAt }] : []),
      ...timeline.attempts.map((a) => ({ source: "implementer", at: a.started })),
      ...readings.map((w) => ({ source: w.source, at: w.started })),
      ...timeline.pulls.flatMap((p) =>
        p.openedAt === null ? [] : [{ source: "pull-request", at: p.openedAt }]
      ),
      ...timeline.pulls.flatMap((p) => p.reviews.map((r) => ({ source: "review", at: r.at }))),
    ].sort((a, b) => a.at - b.at)[0] ?? null;
  const usage = observedUsage(
    readings,
    opening?.openedAt != null ? { at: opening.openedAt } : undefined,
    measurementTarget(row, measuredAt)
  );
  const first = usage.first;
  const firstWorker = first
    ? {
        model: first.model,
        attribution: usage.attribution,
        source: first.source,
        started: first.started,
        ended: first.ended,
        tokens: first.tokens,
        weighted: first.weighted,
      }
    : null;
  const descriptorResult = descriptor.safeParse(row.forecast);
  const label = descriptorResult.success ? descriptorResult.data : null;
  const parsed = projection.safeParse(row.forecast);
  const snap = parsed.success ? parsed.data : null;
  const ref = snap ? pairing(row, snap) : null;
  const recorded = row.recorded;
  const started =
    recorded !== null &&
    ((workEvidence !== null && workEvidence.at < recorded) ||
      timeline.transitions.some((e) => e.status === "DONE" && e.at < recorded));
  const excluded = row.incomplete
    ? "incomplete"
    : recorded === null
      ? "missing"
      : label?.state === "abstained"
        ? "abstained"
        : started || recorded > through
          ? "afterStart"
          : !ref || recorded < row.created
            ? "incompatible"
            : null;
  const model = first?.model;
  const prior =
    ref && model && first.source === "claude" && Object.hasOwn(ref.byWorker, model)
      ? ref.byWorker[model]
      : undefined;
  const candidate = prior ? { ...referenceRange(prior), support: prior.count } : null;
  const saved = recordedCapacity.safeParse(row.comparison);
  const capacity =
    !excluded &&
    saved.success &&
    recorded !== null &&
    saved.data.capacity.before <= day(recorded) &&
    (workEvidence === null || workEvidence.at > recorded)
      ? saved.data.capacity
      : null;
  const rated =
    capacity &&
    first?.source === "claude" &&
    first.weighted != null &&
    Number.isFinite(first.weighted) &&
    first.weighted > 0
      ? Object.entries(capacity.byModel).find(([name]) => name === model)
      : undefined;
  const breadth: Comparison | null =
    !excluded && snap && ref && opening?.files != null
      ? {
          actual: opening.files,
          forecast: snap.breadth,
          median: { estimate: ref.medians.breadth },
          limits: ref.breadthLimits,
        }
      : null;
  const workload: Comparison | null =
    !excluded && snap && ref && first?.source === "claude" && first.weighted != null
      ? {
          actual: first.weighted,
          forecast: snap.workload,
          median: { estimate: ref.medians.workload },
          limits: ref.workloadLimits,
          model: first.model ?? undefined,
          worker: candidate ?? undefined,
          capacity: rated?.[1],
        }
      : null;
  return {
    breadth,
    workload,
    details: {
      ...timeline,
      workEvidence,
      recorded,
      version: label?.version ?? null,
      excluded,
      forecast: snap,
      reference: ref
        ? {
            before: ref.before,
            method: ref.method,
            medians: ref.medians,
            breadthLimits: ref.breadthLimits,
            workloadLimits: ref.workloadLimits,
          }
        : null,
      candidate: excluded ? null : candidate,
      capacity,
      capacityModel: rated?.[0] ?? null,
      firstWorker,
      ...(direct && {
        direct: directSummary(direct, row.created, through),
        sharedActivity: [
          ...new Set(
            shared.filter((t) => t.at >= row.created && t.at <= through).map((t) => t.source)
          ),
        ].sort(),
      }),
      unmeasuredReason: usage.reason,
      providers: { claude: provider(readings, "claude"), codex: provider(readings, "codex") },
    },
  };
}

type Observed = ReturnType<typeof observe>;

function totals(group: Observed[], source: WorkerReading["source"]) {
  const tasks = group.filter((r) => r.details.providers[source].measured > 0);
  const count = (f: (r: Observed["details"]) => boolean) =>
    tasks.filter((r) => f(r.details)).length;
  return {
    measuredTasks: tasks.length,
    measuredWorkers: tasks.reduce((n, r) => n + r.details.providers[source].measured, 0),
    observedTokens: tasks.length
      ? tasks.reduce((n, r) => n + (r.details.providers[source].tokens ?? 0), 0)
      : null,
    tasksWithMerge: count((r) => r.mergedAt !== null),
    reviewedAtOpen: count((r) => !!r.pulls[0]?.openingReview),
    approvedAtOpen: count((r) => r.pulls[0]?.openingReview === "approve"),
    reworked: count((r) => r.pulls.some((p) => p.revisedAfterRequest)),
    mixed: count((r) => !!r.providers.claude.measured && !!r.providers.codex.measured),
  };
}

function coverage(group: Observed[]) {
  const cases = group.map((r) => r.details);
  const times = cases.flatMap((r) => (r.elapsedMs === null ? [] : [r.elapsedMs]));
  const count = (f: (r: Observed["details"]) => boolean) => cases.filter(f).length;
  return {
    tasks: cases.length,
    planned: count((r) => r.firstPlanning !== null),
    ready: count((r) => r.firstReady !== null),
    medianElapsedMs: times.length ? quantile(times, 0.5) : null,
    started: count((r) => r.workEvidence !== null),
    explicitStarts: count((r) => r.firstWork !== null),
    workspaces: count((r) => r.workspaces > 0),
    withoutForecast: count((r) => r.recorded === null),
    eligible: count((r) => !r.excluded),
    withCapacity: count((r) => !!r.capacity),
    measuredCapacity: count((r) => !!r.capacityModel),
    abstained: count((r) => r.excluded === "abstained"),
    late: count((r) => r.excluded === "afterStart"),
    incompatible: count((r) => r.excluded === "incompatible"),
    incomplete: count((r) => r.excluded === "incomplete"),
    withoutPr: count((r) => !r.pulls.length),
    replacements: count((r) => r.pulls.length > 1),
    reviewed: count((r) => r.pulls.some((p) => p.reviews.length > 0)),
    approvedAtOpen: count((r) => r.pulls[0]?.openingReview === "approve"),
    requestedAtOpen: count((r) => r.pulls[0]?.openingReview === "request_changes"),
    reworked: count((r) => r.pulls.some((p) => p.revisedAfterRequest)),
    merged: count((r) => !!r.mergedAt),
    closed: count((r) => r.status === "CLOSED" && !r.mergedAt),
    doneWithoutMerge: count((r) => r.status === "DONE" && !r.mergedAt),
    codex: count((r) => r.providers.codex.measured > 0),
    claude: count((r) => r.providers.claude.measured > 0),
    withoutUsage: count((r) => !r.providers.codex.measured && !r.providers.claude.measured),
    ...(cases.some((r) => r.direct !== undefined) && {
      directOnly: count(
        (r) => !r.providers.codex.measured && !r.providers.claude.measured && !!r.direct?.length
      ),
      sharedOnly: count(
        (r) =>
          !r.providers.codex.measured &&
          !r.providers.claude.measured &&
          !r.direct?.length &&
          !!r.sharedActivity?.length
      ),
      withoutAnyUsage: count(
        (r) => !r.providers.codex.measured && !r.providers.claude.measured && !r.direct?.length
      ),
    }),
  };
}

function scores(group: Observed[]) {
  return {
    ...coverage(group),
    breadth: compareForecasts(group.flatMap((r) => (r.breadth ? [r.breadth] : []))),
    workload: {
      ...compareForecasts(group.flatMap((r) => (r.workload ? [r.workload] : []))),
      capacityByVersion: compareCapacityByVersion(
        group.flatMap(({ details, workload }) =>
          details.capacity ? [{ version: details.capacity.version, workload }] : []
        )
      ),
    },
  };
}

export function buildSizingHistory(evidence: Evidence) {
  const { since, until, rows, measuredAt, issues } = evidence;
  const workers = Map.groupBy(evidence.workers, (w) => w.taskId);
  const shared = Map.groupBy(evidence.shared ?? [], (r) => r.taskId);
  const direct = evidence.direct && Map.groupBy(evidence.direct, (r) => r.taskId);
  const all = rows.map((row) =>
    observe(
      row,
      workers.get(row.taskId) ?? [],
      measuredAt,
      direct && (direct.get(row.taskId) ?? []),
      shared.get(row.taskId)
    )
  );
  const covered = coverage(all);
  const byCreationDay = Array.from(
    Map.groupBy(all, (r) => day(r.details.created)),
    ([d, group]) => ({
      day: d,
      ...coverage(group),
    })
  ).sort((a, b) => a.day.localeCompare(b.day));
  const forecasts = all.filter((r) => r.details.recorded !== null);
  const versions = Map.groupBy(forecasts, (r) => r.details.version ?? "unknown");
  const byForecast = Array.from(versions, ([id, group]) =>
    Array.from(
      Map.groupBy(group, (r) => day(r.details.recorded ?? 0)),
      ([d, cohort]) => ({
        day: d,
        version: id,
        ...scores(cohort),
      })
    )
  )
    .flat()
    .sort((a, b) => a.day.localeCompare(b.day) || a.version.localeCompare(b.version));
  return {
    summary: {
      state: "available" as const,
      kind: "history" as const,
      window: { since: since ?? null, until: until ?? null, measuredAt },
      coverage: covered,
      truncated: evidence.truncated || covered.incomplete > 0,
      providers: { claude: totals(all, "claude"), codex: totals(all, "codex") },
      issues: covered.incomplete ? [...issues, "evidence-truncated"] : issues,
      routing: { ready: false, reason: "observational-assignments" },
    },
    byCreationDay,
    byForecast,
    byVersion: Array.from(versions, ([id, group]) => ({ version: id, ...scores(group) })),
    cases: all.map((r) => r.details),
  };
}

export type HistoryReport = ReturnType<typeof buildSizingHistory>;
