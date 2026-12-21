/**
 * Worker lifecycle intervals (mt#5631): real launch and completion events of an explicitly
 * chosen worker command, kept apart from the decision telemetry in `dispatch-ledger.ts`
 * and joined to it only by an optional opaque decision id.
 *
 * Pure. Time and storage are injected. Nothing here reads a command line, a prompt, a path
 * or a provider account id: events carry closed enums, opaque ids, instants and a keyed
 * account FINGERPRINT (never the account id).
 *
 * Honesty rules:
 * - A recorded interval says a worker ran; it never says nothing else did. Exclusivity is
 *   only ever passed on when the caller attested it at launch AND the account was checked
 *   identically at launch and completion; ledger silence is never promoted to exclusivity.
 * - An unfinished interval has an unknown end. It is handed to the estimator as work that
 *   may still be running, so it contaminates every later interval of its provider.
 * - Interactive work, other machines and unrecorded launches are invisible here by design.
 */
import { z } from "zod";
import { SIZE_BANDS, WORKLOAD_KINDS } from "./demand-estimate";

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const SECRET_SHAPE = /(sk-|ghp_|gho_|github_pat|xox[a-z]-|eyJ|AKIA|bearer)/i;
const MODEL = /^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/;
const FINGERPRINT = /^[0-9a-f]{32}$/;

const id = z
  .string()
  .regex(ID)
  .refine((s) => !SECRET_SHAPE.test(s), "secret-shaped");
const instant = z.int().min(0).max(8_640_000_000_000_000);
const fingerprint = z.string().regex(FINGERPRINT).nullable();

export const WORKER_OUTCOMES = ["exited-zero", "exited-nonzero", "signaled"] as const;
export type WorkerOutcome = (typeof WORKER_OUTCOMES)[number];

const launchFields = {
  intervalId: id,
  at: instant,
  provider: z.enum(["openai", "anthropic"]),
  model: z.string().regex(MODEL).max(48),
  kind: z.enum(WORKLOAD_KINDS),
  size: z.enum(SIZE_BANDS),
  /** Optional opaque correlation key to a dispatch-ledger decision. */
  decisionId: id.optional(),
  /** Whether the caller attested, at launch, that nothing else drew on the account. */
  isolation: z.enum(["attested-exclusive", "unattested"]),
  /** Keyed fingerprint of the verified account at launch; null when it could not be checked. */
  account: fingerprint,
};

const startedSchema = z.strictObject({ type: z.literal("started"), ...launchFields });
const spawnFailedSchema = z.strictObject({ type: z.literal("spawn-failed"), ...launchFields });
const finishedSchema = z.strictObject({
  type: z.literal("finished"),
  intervalId: id,
  at: instant,
  outcome: z.enum(WORKER_OUTCOMES),
  /** Fingerprint of the verified account at completion; null when it could not be checked. */
  account: fingerprint,
});
const eventSchema = z.discriminatedUnion("type", [
  startedSchema,
  spawnFailedSchema,
  finishedSchema,
]);

export type WorkerEvent = z.output<typeof eventSchema>;
export type WorkerLaunchInput = Omit<z.input<typeof startedSchema>, "type">;
export type WorkerFinishInput = Omit<z.input<typeof finishedSchema>, "type">;

export type WorkerIntervalRefusal =
  | "malformed"
  | "conflicting-duplicate"
  | "no-start"
  | "finish-before-start"
  | "already-finished"
  | "ledger-full";

export class WorkerIntervalError extends Error {
  constructor(readonly code: WorkerIntervalRefusal) {
    super(code);
  }
}

export type WorkerEventBuilder = (existing: readonly WorkerEvent[]) => WorkerEvent | "skip";

/** Append-only storage. `append` stamps, guards and stores atomically; false = already there. */
export interface WorkerEventStore {
  append(key: string, build: WorkerEventBuilder): boolean;
  all(): readonly WorkerEvent[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const parseEvent = (raw: unknown): WorkerEvent => {
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) throw new WorkerIntervalError("malformed");
  return parsed.data;
};

export class WorkerIntervalLog {
  constructor(private readonly store: WorkerEventStore) {}

  /** A worker process really started. Replaying the same event is a no-op. */
  recordStarted(input: WorkerLaunchInput): boolean {
    return this.appendLaunch({ type: "started", ...input });
  }

  /** The spawn itself failed: no worker ran, so no quota can be attributed. */
  recordSpawnFailed(input: WorkerLaunchInput): boolean {
    return this.appendLaunch({ type: "spawn-failed", ...input });
  }

  recordFinished(input: WorkerFinishInput): boolean {
    const event = parseEvent({ type: "finished", ...input });
    if (event.type !== "finished") throw new WorkerIntervalError("malformed");
    return this.store.append(`${event.intervalId}:finish`, (existing) => {
      const start = existing.find((e) => e.type === "started" && e.intervalId === event.intervalId);
      if (start === undefined) throw new WorkerIntervalError("no-start");
      if (event.at < start.at) throw new WorkerIntervalError("finish-before-start");
      const prior = existing.find(
        (e) => e.type === "finished" && e.intervalId === event.intervalId
      );
      if (prior === undefined) return event;
      if (same(prior, event)) return "skip";
      throw new WorkerIntervalError("already-finished");
    });
  }

  records(): WorkerIntervalRecord[] {
    return foldWorkerIntervals(this.store.all());
  }

  private appendLaunch(raw: unknown): boolean {
    const event = parseEvent(raw);
    return this.store.append(`${event.intervalId}:start`, (existing) => {
      const prior = existing.find(
        (e) => e.type !== "finished" && e.intervalId === event.intervalId
      );
      if (prior === undefined) return event;
      if (same(prior, event)) return "skip";
      throw new WorkerIntervalError("conflicting-duplicate");
    });
  }
}

export type IntervalStatus = "spawn-failed" | "incomplete" | "complete";

export interface WorkerIntervalRecord {
  readonly intervalId: string;
  readonly decisionId: string | null;
  readonly provider: "openai" | "anthropic";
  readonly model: string;
  readonly kind: (typeof WORKLOAD_KINDS)[number];
  readonly size: (typeof SIZE_BANDS)[number];
  readonly isolation: "attested-exclusive" | "unattested";
  readonly status: IntervalStatus;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly outcome: WorkerOutcome | null;
  readonly accountAtStart: string | null;
  readonly accountAtEnd: string | null;
}

/** Folds events into one record per interval, oldest first. Orphan finishes are ignored. */
export function foldWorkerIntervals(events: readonly WorkerEvent[]): WorkerIntervalRecord[] {
  const finishes = new Map<string, Extract<WorkerEvent, { type: "finished" }>>();
  for (const e of events)
    if (e.type === "finished" && !finishes.has(e.intervalId)) finishes.set(e.intervalId, e);
  const seen = new Set<string>();
  const out: WorkerIntervalRecord[] = [];
  for (const e of events) {
    if (e.type === "finished" || seen.has(e.intervalId)) continue;
    seen.add(e.intervalId);
    const fin = e.type === "started" ? finishes.get(e.intervalId) : undefined;
    out.push({
      intervalId: e.intervalId,
      decisionId: e.decisionId ?? null,
      provider: e.provider,
      model: e.model,
      kind: e.kind,
      size: e.size,
      isolation: e.isolation,
      status: e.type === "spawn-failed" ? "spawn-failed" : fin ? "complete" : "incomplete",
      startedAt: e.at,
      endedAt: fin?.at ?? null,
      outcome: fin?.outcome ?? null,
      accountAtStart: e.account,
      accountAtEnd: fin?.account ?? null,
    });
  }
  return out.sort((a, b) => a.startedAt - b.startedAt || (a.intervalId < b.intervalId ? -1 : 1));
}

export type AccountCheck = "verified-same" | "switched" | "unverified";

/** The identity check made at launch and completion; an unchecked side is never "same". */
export function accountCheck(r: WorkerIntervalRecord): AccountCheck {
  if (r.accountAtStart === null || r.accountAtEnd === null) return "unverified";
  return r.accountAtStart === r.accountAtEnd ? "verified-same" : "switched";
}

export interface WorkerCoverage {
  readonly records: number;
  readonly complete: number;
  readonly incomplete: number;
  readonly spawnFailed: number;
  readonly attestedExclusive: number;
  readonly unattested: number;
  readonly notSuccessful: number;
  readonly accountUnverified: number;
  readonly accountSwitched: number;
  readonly otherAccount: number;
  /** First launch to last completion among completed intervals; null with none. */
  readonly spanStart: number | null;
  readonly spanEnd: number | null;
  /** Wall-clock time covered by the union of completed intervals. */
  readonly recordedMs: number;
  /** Always false: absence of a record is not evidence that no other work ran. */
  readonly exclusivityInferredFromSilence: false;
}

export interface AttributedIntervals {
  /** Rows for `ProposalInput.intervals`; contaminants are included without an attestation. */
  readonly intervals: readonly Record<string, unknown>[];
  readonly coverage: WorkerCoverage;
}

function unionMs(spans: readonly (readonly [number, number])[]): number {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curEnd = -Infinity;
  for (const [s, e] of sorted) {
    if (s > curEnd) {
      total += e - s;
      curEnd = e;
    } else if (e > curEnd) {
      total += e - curEnd;
      curEnd = e;
    }
  }
  return total;
}

/**
 * Turns recorded intervals into estimator input.
 *
 * `currentAccount` is the fingerprint of the account being assessed (null = unknown).
 * `now` closes unfinished intervals: their end is unknown, so they are passed as running
 * until `now`, which makes them contaminate every later bracket of the provider.
 */
export function attributeIntervals(
  records: readonly WorkerIntervalRecord[],
  currentAccount: string | null,
  now: number
): AttributedIntervals {
  const intervals: Record<string, unknown>[] = [];
  let attestedExclusive = 0;
  let unattested = 0;
  let notSuccessful = 0;
  let accountUnverified = 0;
  let accountSwitched = 0;
  let otherAccount = 0;
  const completeSpans: [number, number][] = [];

  for (const r of records) {
    if (r.status === "spawn-failed") continue;
    if (r.isolation === "attested-exclusive") attestedExclusive += 1;
    else unattested += 1;
    const check = accountCheck(r);
    const complete = r.status === "complete";
    if (complete && check === "unverified") accountUnverified += 1;
    if (complete && check === "switched") accountSwitched += 1;
    // A verified, different account cannot have moved this counter; everything else might.
    if (
      check === "verified-same" &&
      currentAccount !== null &&
      r.accountAtStart !== currentAccount
    ) {
      otherAccount += 1;
      continue;
    }
    if (!complete) {
      // Unknown end: may still be running, so it overlaps everything after its start.
      intervals.push(row(r, Math.max(now, r.startedAt), false));
      continue;
    }
    const endedAt = r.endedAt as number;
    completeSpans.push([r.startedAt, endedAt]);
    if (r.outcome !== "exited-zero") notSuccessful += 1;
    const exclusive =
      r.isolation === "attested-exclusive" &&
      r.outcome === "exited-zero" &&
      check === "verified-same" &&
      currentAccount !== null;
    intervals.push(row(r, endedAt, exclusive));
  }

  const complete = records.filter((r) => r.status === "complete");
  return {
    intervals,
    coverage: {
      records: records.length,
      complete: complete.length,
      incomplete: records.filter((r) => r.status === "incomplete").length,
      spawnFailed: records.filter((r) => r.status === "spawn-failed").length,
      attestedExclusive,
      unattested,
      notSuccessful,
      accountUnverified,
      accountSwitched,
      otherAccount,
      spanStart: completeSpans.length ? Math.min(...completeSpans.map((s) => s[0])) : null,
      spanEnd: completeSpans.length ? Math.max(...completeSpans.map((s) => s[1])) : null,
      recordedMs: unionMs(completeSpans),
      exclusivityInferredFromSilence: false,
    },
  };
}

function row(r: WorkerIntervalRecord, endedAt: number, exclusive: boolean) {
  return {
    workUnit: r.intervalId,
    provider: r.provider,
    subscription: "current",
    model: r.model,
    kind: r.kind,
    size: r.size,
    startedAt: r.startedAt,
    endedAt,
    ...(exclusive ? { isolation: "exclusive" } : {}),
  };
}

export interface WorkerIntervalView {
  readonly intervalId: string;
  readonly decisionId: string;
  readonly status: IntervalStatus;
  readonly outcome: WorkerOutcome | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly durationMs: number | null;
  readonly provider: "openai" | "anthropic";
  readonly model: string;
  readonly kind: (typeof WORKLOAD_KINDS)[number];
  readonly size: (typeof SIZE_BANDS)[number];
  readonly isolation: "attested-exclusive" | "unattested";
  readonly account: AccountCheck;
  /** Always unverified: a wall-clock interval is not a measured draw on an allowance. */
  readonly attribution: "unverified";
}

/** Read API: every interval recorded under one decision id, oldest first. */
export function intervalsForDecision(
  records: readonly WorkerIntervalRecord[],
  decisionId: string
): WorkerIntervalView[] {
  return records
    .filter((r) => r.decisionId === decisionId)
    .map((r) => ({
      intervalId: r.intervalId,
      decisionId,
      status: r.status,
      outcome: r.outcome,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      durationMs: r.endedAt === null ? null : r.endedAt - r.startedAt,
      provider: r.provider,
      model: r.model,
      kind: r.kind,
      size: r.size,
      isolation: r.isolation,
      account: accountCheck(r),
      attribution: "unverified" as const,
    }));
}
