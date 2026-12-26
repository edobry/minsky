import { z } from "zod";
import {
  MAX_RESET_OBSERVATIONS,
  updateResetReports,
  type RecordedPush,
  type ResetCloseout,
  type ResetReports,
} from "./reset-report";
import { RATE_DATE, RATE_SOURCE } from "./reset-cost";
import { LIMITATIONS } from "./reset-gain";

const ms = z.int().positive().lt(8.64e15);
const count = z.int().nonnegative();
const pct = z.number().min(0).max(100);
const money = z.number().nullable();
const account = z.string().regex(/^[0-9a-f]{64}$/);
const event = z.string().regex(/^[1-9]\d{0,19}$/);
const label = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const host = z
  .strictObject({ checked: count.positive(), constrained: count })
  .refine((h) => h.constrained <= h.checked);
const run = z.strictObject({
  receiptId: label,
  startMs: ms,
  endMs: ms,
  outcome: z.enum(["merged", "finished", "failed", "unresolved"]),
  retries: count,
});
const setting = label.nullish();
const split = z.strictObject({
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count.optional(),
  cacheWrite30m: count.optional(),
  cacheWrite12h: count.optional(),
  reasoning: count.optional(),
  total: count.optional(),
});
const usage = z.strictObject({
  kind: z.enum(["token_usage_record", "token_count", "cumulative"]),
  responseId: label.nullish(),
  receiptId: label,
  atMs: ms,
  effectiveModel: setting,
  effectiveTier: setting,
  requestedModel: setting,
  requestedTier: setting,
  usage: split.nullish(),
});
const reading = z.strictObject({ at: ms, usedPercent: pct.nullable(), period: label });
const control = z
  .strictObject({
    start: reading,
    end: reading,
    resolutionPoints: pct.nullish(),
    flags: z.array(z.enum(LIMITATIONS)).optional(),
    usefulCompletions: count.nullish(),
    tokens: count.nullish(),
  })
  .nullable();
const windowKind = z.enum(["weekly", "daily", "shorter"]);
const allowance = z.strictObject({
  kind: windowKind,
  accelerated: control,
  adjacent: control,
  comparable: control,
  usableRoomPoints: pct.nullish(),
  monthlyFeeUsd: money.optional(),
  billChangeUsd: money.optional(),
  displacedCostUsd: money.optional(),
});
const attribution = {
  account,
  event,
  announcedAt: ms,
  deadline: ms,
  reportedAt: ms,
  host: host.optional(),
};
const evidence = z.discriminatedUnion("kind", [
  z.strictObject({ ...attribution, kind: z.literal("control") }),
  z.strictObject({
    ...attribution,
    kind: z.literal("push"),
    start: ms,
    stop: ms,
    work: z.array(run),
    windows: z.array(allowance),
    usage: z.array(usage),
    localTotalTokens: count.nullable(),
  }),
]);

/** Supervisor evidence cannot supply an account verdict, a price or a refill. */
export function parseSupervisorReceipt(input: unknown) {
  const parsed = evidence.safeParse(input);
  if (!parsed.success) throw new Error("Invalid supervisor receipt");
  const r = parsed.data;
  if (
    r.deadline <= r.announcedAt ||
    r.reportedAt < r.announcedAt ||
    (r.kind === "push" && (r.start < r.announcedAt || r.start >= r.stop || r.stop > r.reportedAt))
  )
    throw new Error("Invalid supervisor receipt");
  return r;
}

export interface ReportSource {
  account: string;
  event: string;
  announcedAt: number;
  deadline: number;
  observedAt: number;
  firstRefillAt: number | null;
  state: ResetCloseout["state"];
  observations?: ResetCloseout["observations"];
}

export function reconcileResetReport(
  book: ResetReports | null,
  source: ReportSource,
  evidence: ReturnType<typeof parseSupervisorReceipt> | null,
  now: number
) {
  const { account, event, announcedAt, observedAt, deadline, firstRefillAt, state } = source;
  const previous = book?.account === account ? book : null;
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(observedAt) ||
    observedAt > now ||
    observedAt < announcedAt ||
    (firstRefillAt !== null && firstRefillAt > observedAt)
  )
    return previous;
  const r =
    evidence?.event === event &&
    evidence.account === account &&
    evidence.announcedAt === announcedAt &&
    evidence.deadline === deadline &&
    evidence.reportedAt <= now
      ? evidence
      : null;
  const push: RecordedPush | null =
    r?.kind === "push"
      ? {
          account,
          event,
          start: r.start,
          stop: r.stop,
          work: r.work,
          windows: r.windows,
          usage: r.usage.map((row) => ({ ...row, account })),
          localTotalTokens: r.localTotalTokens,
        }
      : null;
  return updateResetReports(previous, {
    account,
    event,
    announcedAt,
    deadline,
    firstRefillAt,
    state,
    push,
    observations: source.observations,
    asOf: Math.max(observedAt, r?.reportedAt ?? 0),
    ...(r ? { reportedAt: r.reportedAt } : {}),
    ...(r?.kind === "control" ? { noPush: true } : {}),
    ...(r?.host ? { host: r.host } : {}),
  });
}

const observed = z
  .strictObject({
    startAt: ms,
    endAt: ms,
    durationMs: count,
    consumedPoints: pct.nullable(),
    pointsPerHour: z.number().nonnegative().nullable(),
    startingRoomPoints: pct.nullable(),
    unusedPoints: pct.nullable(),
    fractionOfStartingRoom: z.number().min(0).max(1).nullable(),
    resolutionPoints: pct.nullable(),
    usefulCompletions: count.nullable(),
    tokens: count.nullable(),
  })
  .nullable();
const range = z.strictObject({ low: z.number(), high: z.number() }).nullable();
const flag = z.enum([
  ...LIMITATIONS,
  "mixed-period",
  "invalid-interval",
  "missing-meter",
  "unknown-resolution",
  "missing-baseline",
  "missing-push",
  "missing-refill",
  "missing-stop",
  "unknown-room",
  "outside-push",
  "overlapping-controls",
]);
const comparison = z.strictObject({
  kind: windowKind,
  pushStartedAt: ms.nullable(),
  stoppedAt: ms.nullable(),
  firstRefillAt: ms.nullable(),
  refillGapMs: count.nullable(),
  stopLagMs: z.int().nullable(),
  acceleratedAfterRefillMs: count.nullable(),
  accelerated: observed,
  adjacent: observed,
  comparable: observed,
  usableRoomPoints: pct.nullable(),
  incrementalPoints: range,
  tokenDelta: range,
  usefulCompletionDelta: range,
  allocation: z.literal("monthly-fee-times-12-over-52").nullable(),
  planValueUsd: range,
  billChangeUsd: money,
  displacedCostUsd: money,
  cashChangeUsd: money,
  confidence: z.enum(["observational", "limited", "unknown"]),
  flags: z.array(flag),
});
const costs = { standardApiUsd: money, speedPremiumUsd: money, apiEquivalentUsd: money };
const alias = z.string().regex(/^other-[1-9]\d*$/);
const model = z.union([z.literal("gpt-6.3-astra"), alias]).nullable();
const tier = z.union([z.enum(["fast", "standard"]), alias]).nullable();
const group = z.strictObject({
  ...costs,
  uncachedInput: count,
  cacheRead: count,
  cacheWrite30m: count,
  cacheWrite12h: count,
  output: count,
  responses: count,
  context: z.enum(["short", "long"]).nullable(),
  effectiveModel: model,
  requestedModel: model,
  effectiveTier: tier,
  requestedTier: tier,
});
const coverage = z.strictObject({
  records: count,
  ignoredCounters: count,
  unattributedRecords: count,
  duplicateRecords: count,
  conflictingResponses: count,
  missingUsage: count,
  invalidUsage: count,
  unsupportedResponses: count,
  attributedResponses: count,
  pricedResponses: count,
  attributedTokens: count,
  pricedTokens: count,
});
const tokens = z.strictObject({
  ...costs,
  coverage,
  groups: z.array(group),
  rateSource: z.literal(RATE_SOURCE),
  rateDate: z.literal(RATE_DATE),
  reconciliation: z.enum(["matched", "conflict", "unavailable"]),
});
const work = z.strictObject({
  started: count,
  completed: count,
  merged: count,
  failures: count,
  retries: count,
  ambiguous: count,
  excluded: count,
});
const common = {
  announcedAt: ms,
  deadline: ms,
  asOf: ms,
  reportedAt: ms.nullable(),
  firstRefillAt: ms.nullable(),
  host: host.nullable(),
  state: z.enum(["confirmed", "cancelled", "missed", "expired", "inconclusive"]),
};
const empty = { tokens: z.null(), windows: z.array(z.never()).length(0) };
const summary = z.discriminatedUnion("activity", [
  z.strictObject({ ...common, ...empty, activity: z.literal("unknown"), work: z.null() }),
  z.strictObject({ ...common, ...empty, activity: z.literal("control"), work }),
  z.strictObject({
    ...common,
    activity: z.literal("push"),
    pushStartedAt: ms,
    stoppedAt: ms,
    work,
    tokens,
    windows: z.array(comparison),
  }),
]);
const observations = z
  .array(
    z.strictObject({
      observedAt: ms,
      resetAt: ms,
      usedPercent: pct,
      durationMinutes: count.positive(),
    })
  )
  .max(MAX_RESET_OBSERVATIONS);
const reports = z.strictObject({
  account,
  entries: z.array(
    z.strictObject({
      event,
      summary,
      observations: observations.optional(),
      windowPeriods: z
        .array(
          z
            .string()
            .regex(/^[1-9]\d{0,15}:[1-9]\d{0,15}$/)
            .nullable()
        )
        .optional(),
    })
  ),
});

/** Strict local projection. Never replay an arbitrary field or string from disk to a caller. */
export function parseReportBook(input: unknown): ResetReports {
  const p = reports.safeParse(input);
  if (
    !p.success ||
    new Set(p.data.entries.map((r) => r.event)).size !== p.data.entries.length ||
    p.data.entries.some(
      ({ summary: s, observations: points, windowPeriods }) =>
        (windowPeriods !== undefined &&
          (s.activity !== "push" || windowPeriods.length !== s.windows.length)) ||
        points?.some(
          (p) => p.observedAt >= p.resetAt || p.observedAt < s.announcedAt || p.observedAt > s.asOf
        ) ||
        s.announcedAt >= s.deadline ||
        s.asOf < s.announcedAt ||
        (s.reportedAt !== null && (s.reportedAt < s.announcedAt || s.reportedAt > s.asOf)) ||
        (s.activity === "push" &&
          (s.pushStartedAt < s.announcedAt ||
            s.pushStartedAt >= s.stoppedAt ||
            s.stoppedAt > (s.reportedAt ?? s.asOf) ||
            s.windows.some(
              (w) =>
                w.pushStartedAt !== s.pushStartedAt ||
                w.stoppedAt !== s.stoppedAt ||
                w.firstRefillAt !== s.firstRefillAt
            ))) ||
        (s.state === "confirmed") !== (s.firstRefillAt !== null) ||
        (s.firstRefillAt !== null &&
          (s.firstRefillAt <= s.announcedAt || s.firstRefillAt > s.asOf)) ||
        (s.activity === "control" && Object.values(s.work).some((n) => n !== 0))
    )
  )
    throw new Error("Invalid reset report");
  return p.data;
}
