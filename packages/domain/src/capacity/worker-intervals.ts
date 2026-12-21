/**
 * Worker lifecycle intervals (mt#5631): real launch and completion events of an explicitly
 * chosen worker command, kept apart from the decision telemetry in `dispatch-ledger.ts`
 * and joined to it only by an optional opaque decision id.
 *
 * Pure. Time and storage are injected. Events never carry a command line, a prompt, a path
 * or a provider account id. They DO carry the stable stored subscription id the account was
 * verified to belong to at that moment, so a later remap of an account cannot re-attribute
 * an old run: the id is a join key for the private local file and is never put in a per-run or coverage report
 * (the proposal's existing `subscription.ref` is the one place a subscription reference prints).
 *
 * Honesty rules:
 * - Launching never promises exclusivity. A run becomes eligible evidence only through a
 *   separate, immutable post-run `attested` event confirming the worker's subscription and
 *   model and that nothing else drew on the allowance across a stated window, which the
 *   estimator checks against the measured bracket.
 * - An unfinished interval has an unknown end. It is handed to the estimator as work that
 *   may still be running, so it contaminates every later interval of its provider.
 * - Unverified, switched, failed or corrupt records are unknown and never exclusive.
 * - Interactive work, other machines and unrecorded launches are invisible here by design.
 */
import { z } from "zod";
import { SIZE_BANDS, WORKLOAD_KINDS } from "./demand-estimate";

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const SECRET_SHAPE = /(sk-|ghp_|gho_|github_pat|xox[a-z]-|eyJ|AKIA|bearer)/i;
const MODEL = /^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const id = z
  .string()
  .regex(ID)
  .refine((s) => !SECRET_SHAPE.test(s), "secret-shaped");
const instant = z.int().min(0).max(8_640_000_000_000_000);
const model = z.string().regex(MODEL).max(48);
/** Stored subscription id (lower-case uuid), or null when it could not be verified. */
const subscriptionId = z.string().regex(UUID);

export const WORKER_OUTCOMES = ["exited-zero", "exited-nonzero", "signaled"] as const;
export type WorkerOutcome = (typeof WORKER_OUTCOMES)[number];

/** The labels a caller states about a worker; the one canonical validation. */
const metaSchema = z.strictObject({
  provider: z.enum(["openai", "anthropic"]),
  model,
  kind: z.enum(WORKLOAD_KINDS),
  size: z.enum(SIZE_BANDS),
  /** Optional opaque correlation key to a dispatch-ledger decision. */
  decisionId: id.optional(),
});
export type WorkerMeta = z.output<typeof metaSchema>;

/** Validates labels against the storage schema; null means "do not record". */
export function parseWorkerMeta(raw: unknown): WorkerMeta | null {
  const parsed = metaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const launchFields = {
  ...metaSchema.shape,
  intervalId: id,
  at: instant,
  /** Verified stored subscription at launch; null when it could not be confirmed. */
  subscription: subscriptionId.nullable(),
};

const startedSchema = z.strictObject({ type: z.literal("started"), ...launchFields });
const spawnFailedSchema = z.strictObject({ type: z.literal("spawn-failed"), ...launchFields });
const finishedSchema = z.strictObject({
  type: z.literal("finished"),
  intervalId: id,
  at: instant,
  outcome: z.enum(WORKER_OUTCOMES),
  /** Verified stored subscription at completion; null when it could not be confirmed. */
  subscription: subscriptionId.nullable(),
});
const attestedSchema = z.strictObject({
  type: z.literal("attested"),
  intervalId: id,
  at: instant,
  /** The subscription and model the attester confirms the worker actually used. */
  subscription: subscriptionId,
  model,
  /** Concrete window across which nothing else drew on the allowance. */
  from: instant,
  to: instant,
});
const eventSchema = z.discriminatedUnion("type", [
  startedSchema,
  spawnFailedSchema,
  finishedSchema,
  attestedSchema,
]);

export type WorkerEvent = z.output<typeof eventSchema>;
export type WorkerLaunchInput = Omit<z.input<typeof startedSchema>, "type">;
export type WorkerFinishInput = Omit<z.input<typeof finishedSchema>, "type">;
export type WorkerAttestInput = Omit<z.input<typeof attestedSchema>, "type">;

/** A stored row that no longer parses is corrupt: counted, never trusted. */
export function parseStoredEvent(body: string): WorkerEvent | null {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    // intentional-swallow: an unparseable row is reported as corrupt by the caller
    return null;
  }
}

export type WorkerIntervalRefusal =
  | "malformed"
  | "conflicting-duplicate"
  | "no-start"
  | "not-finished"
  | "finish-before-start"
  | "already-finished"
  | "already-attested"
  | "attestation-mismatch"
  | "unknown-interval"
  | "unverified-subscription"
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

type Of<T extends WorkerEvent["type"]> = Extract<WorkerEvent, { type: T }>;
const find = <T extends WorkerEvent["type"]>(
  events: readonly WorkerEvent[],
  type: T,
  intervalId: string
) => events.find((e): e is Of<T> => e.type === type && e.intervalId === intervalId);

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
    const event = parseEvent({ type: "finished", ...input }) as Of<"finished">;
    return this.store.append(`${event.intervalId}:finish`, (existing) => {
      const start = find(existing, "started", event.intervalId);
      if (start === undefined) throw new WorkerIntervalError("no-start");
      if (event.at < start.at) throw new WorkerIntervalError("finish-before-start");
      const prior = find(existing, "finished", event.intervalId);
      if (prior === undefined) return event;
      if (same(prior, event)) return "skip";
      throw new WorkerIntervalError("already-finished");
    });
  }

  /**
   * Post-run attestation, appended as its own immutable event. Refused unless the run
   * finished, its launch and completion both verified the attested subscription, the model
   * matches the launch label, and the window covers the whole run and ends by `at`.
   */
  recordAttested(input: WorkerAttestInput): boolean {
    const event = parseEvent({ type: "attested", ...input }) as Of<"attested">;
    return this.store.append(`${event.intervalId}:attest`, (existing) => {
      const start = find(existing, "started", event.intervalId);
      if (start === undefined) throw new WorkerIntervalError("no-start");
      const fin = find(existing, "finished", event.intervalId);
      if (fin === undefined) throw new WorkerIntervalError("not-finished");
      if (
        fin.outcome !== "exited-zero" ||
        start.subscription !== event.subscription ||
        fin.subscription !== event.subscription ||
        start.model !== event.model ||
        event.from > start.at ||
        event.to < fin.at ||
        event.to > event.at ||
        event.from > event.to
      ) {
        throw new WorkerIntervalError("attestation-mismatch");
      }
      const prior = find(existing, "attested", event.intervalId);
      if (prior === undefined) return event;
      if (same(prior, event)) return "skip";
      throw new WorkerIntervalError("already-attested");
    });
  }

  records(): WorkerIntervalRecord[] {
    return foldWorkerIntervals(this.store.all());
  }

  private appendLaunch(raw: unknown): boolean {
    const event = parseEvent(raw);
    return this.store.append(`${event.intervalId}:start`, (existing) => {
      const prior = existing.find(
        (e) =>
          (e.type === "started" || e.type === "spawn-failed") && e.intervalId === event.intervalId
      );
      if (prior === undefined) return event;
      if (same(prior, event)) return "skip";
      throw new WorkerIntervalError("conflicting-duplicate");
    });
  }
}

export type IntervalStatus = "spawn-failed" | "incomplete" | "complete";

export interface WorkerAttestation {
  readonly subscription: string;
  readonly model: string;
  readonly from: number;
  readonly to: number;
}

export interface WorkerIntervalRecord {
  readonly intervalId: string;
  readonly decisionId: string | null;
  readonly provider: "openai" | "anthropic";
  readonly model: string;
  readonly kind: (typeof WORKLOAD_KINDS)[number];
  readonly size: (typeof SIZE_BANDS)[number];
  readonly status: IntervalStatus;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly outcome: WorkerOutcome | null;
  readonly subscriptionAtStart: string | null;
  readonly subscriptionAtEnd: string | null;
  /** Present only when it is consistent with this run's own launch and completion. */
  readonly attestation: WorkerAttestation | null;
  /** The stored events contradict each other; the run is attributed to nobody. */
  readonly inconsistent: boolean;
}

export interface WorkerAudit {
  readonly records: WorkerIntervalRecord[];
  /** Events that contradict the append-time rules: orphans, repeats, or out-of-order. */
  readonly anomalies: number;
}

/** The append-time rules for an attestation, re-checked against what was actually stored. */
function attestationHolds(start: Of<"started">, fin: Of<"finished">, att: Of<"attested">): boolean {
  return (
    fin.outcome === "exited-zero" &&
    start.subscription !== null &&
    start.subscription === att.subscription &&
    fin.subscription === att.subscription &&
    start.model === att.model &&
    att.from <= start.at &&
    att.from <= att.to &&
    att.to >= fin.at &&
    att.to <= att.at
  );
}

/**
 * Folds persisted events into one record per interval, oldest first, re-validating the
 * causal order and cross-event consistency that `append` enforced at write time (a stored row
 * can still parse and contradict its neighbours). This is the single trust boundary: every
 * consumer reads `attestation` and `inconsistent` from here, and a run is `inconsistent`
 * (and carries NO attestation) when any of its events is an orphan, a repeat, stored before
 * its prerequisite (completion ahead of launch, attestation ahead of completion), a completion
 * stamped before its launch, or an attestation that contradicts its launch or completion.
 *
 * Each such event is flagged once, by its position in the ledger, and `anomalies` is the number
 * of flagged positions, so an inconsistent run always implies at least one anomaly and no
 * event is counted twice. Callers treat any anomaly as grounds to trust no exclusivity.
 *
 * An inconsistent run is never trusted and never dropped: with several launches it starts at
 * the earliest one (a started launch outranks a spawn failure), and with several completions,
 * a completion for a spawn failure, or a completion before its launch its end is unknown
 * (running to now).
 */
export function auditWorkerEvents(events: readonly WorkerEvent[]): WorkerAudit {
  interface Life {
    starts: (Of<"started"> | Of<"spawn-failed">)[];
    fins: Of<"finished">[];
    atts: Of<"attested">[];
    /** Ledger positions of this run's events, parallel to the arrays above by kind. */
    finAt: number[];
    attAt: number[];
    /** Every ledger position that belongs to this run, in order. */
    positions: number[];
    /** An event arrived before its prerequisite, or contradicts what was already stored. */
    flawed: boolean;
    /** Completion evidence is early, repeated, or for a launch that never ran: end unknown. */
    endAmbiguous: boolean;
  }
  const lives = new Map<string, Life>();
  /** Ledger positions of events that contradict the ledger's rules, each counted once. */
  const anomalous = new Set<number>();
  events.forEach((e, pos) => {
    let life = lives.get(e.intervalId);
    if (!life) {
      life = {
        starts: [],
        fins: [],
        atts: [],
        finAt: [],
        attAt: [],
        positions: [],
        flawed: false,
        endAmbiguous: false,
      };
      lives.set(e.intervalId, life);
    }
    life.positions.push(pos);
    const flag = () => {
      anomalous.add(pos);
      life.flawed = true;
    };
    if (e.type === "started" || e.type === "spawn-failed") {
      if (life.starts.length > 0) flag();
      life.starts.push(e);
    } else if (e.type === "finished") {
      const spawnOnly = life.starts.length > 0 && life.starts.every((s) => s.type !== "started");
      if (life.starts.length === 0 || spawnOnly || life.fins.length > 0) {
        flag();
        life.endAmbiguous = true;
      }
      // A completion stored ahead of its launch is evidence of nothing; it is not kept.
      if (life.starts.length > 0) {
        life.fins.push(e);
        life.finAt.push(pos);
      }
    } else {
      if (life.fins.length === 0 || life.atts.length > 0) flag();
      life.atts.push(e);
      life.attAt.push(pos);
    }
  });
  const out: WorkerIntervalRecord[] = [];
  for (const life of lives.values()) {
    if (life.starts.length === 0) continue;
    const earliest = (xs: readonly { at: number }[]) => Math.min(...xs.map((x) => x.at));
    const ran = life.starts.filter((s): s is Of<"started"> => s.type === "started");
    const pool = ran.length > 0 ? ran : life.starts;
    const e = pool.reduce((a, b) => (b.at < a.at ? b : a));
    const startedAt = earliest(life.starts);
    const startedEvent = e.type === "started" ? e : undefined;
    // One unambiguous completion that follows its launch; anything else leaves the end unknown.
    const only =
      !life.endAmbiguous && life.fins.length === 1 && ran.length > 0 ? life.fins[0] : undefined;
    const fin = only !== undefined && only.at >= startedAt ? only : undefined;
    if (only !== undefined && fin === undefined) anomalous.add(life.finAt[0] as number);
    const att = life.atts.length === 1 ? life.atts[0] : undefined;
    const holds =
      !life.flawed &&
      life.starts.length === 1 &&
      startedEvent !== undefined &&
      fin !== undefined &&
      att !== undefined &&
      attestationHolds(startedEvent, fin, att);
    // An attestation is only itself contradictory against a usable completion; an unusable
    // completion is already flagged, and the attestation merely depends on it.
    if (att !== undefined && !holds && !life.flawed && life.starts.length === 1 && fin) {
      anomalous.add(life.attAt[0] as number);
    }
    const inconsistent =
      life.flawed || (life.fins.length > 0 && fin === undefined) || (att !== undefined && !holds);
    // Every inconsistent run owns at least one flagged event position.
    if (inconsistent && !life.positions.some((p) => anomalous.has(p))) {
      anomalous.add(life.positions[0] as number);
    }
    out.push({
      intervalId: e.intervalId,
      decisionId: e.decisionId ?? null,
      provider: e.provider,
      model: e.model,
      kind: e.kind,
      size: e.size,
      status:
        e.type === "spawn-failed" && life.fins.length === 0
          ? "spawn-failed"
          : fin
            ? "complete"
            : "incomplete",
      startedAt,
      endedAt: fin?.at ?? null,
      outcome: fin?.outcome ?? null,
      subscriptionAtStart: e.subscription,
      subscriptionAtEnd: fin?.subscription ?? null,
      // The only place an attestation is ever surfaced: an inconsistent run never has one.
      attestation:
        holds && att !== undefined && !inconsistent
          ? { subscription: att.subscription, model: att.model, from: att.from, to: att.to }
          : null,
      inconsistent,
    });
  }
  return {
    records: out.sort(
      (a, b) => a.startedAt - b.startedAt || (a.intervalId < b.intervalId ? -1 : 1)
    ),
    anomalies: anomalous.size,
  };
}

export const foldWorkerIntervals = (events: readonly WorkerEvent[]): WorkerIntervalRecord[] =>
  auditWorkerEvents(events).records;

export interface WorkerLedgerRead {
  readonly records: WorkerIntervalRecord[];
  /** Stored rows that no longer parse. */
  readonly corruptEvents: number;
  /** Parsed rows that contradict the ledger's own rules (orphans, repeats). */
  readonly inconsistentEvents: number;
}

/** The persisted read path: raw stored bodies to audited records plus trust counters. */
export function ledgerFromBodies(bodies: readonly string[]): WorkerLedgerRead {
  const events = bodies.map(parseStoredEvent);
  const audit = auditWorkerEvents(events.filter((e): e is WorkerEvent => e !== null));
  return {
    records: audit.records,
    corruptEvents: events.filter((e) => e === null).length,
    inconsistentEvents: audit.anomalies,
  };
}

export type AccountCheck = "verified-same" | "switched" | "unverified";

/** The identity check made at launch and completion; an unchecked side is never "same". */
export function accountCheck(r: WorkerIntervalRecord): AccountCheck {
  if (r.subscriptionAtStart === null || r.subscriptionAtEnd === null) return "unverified";
  return r.subscriptionAtStart === r.subscriptionAtEnd ? "verified-same" : "switched";
}

export interface WorkerCoverage {
  readonly records: number;
  readonly complete: number;
  readonly incomplete: number;
  readonly spawnFailed: number;
  /** Runs with a post-run attestation event. */
  readonly attested: number;
  readonly unattested: number;
  /** Rows in the file that no longer parse; any makes every run non-exclusive. */
  readonly corruptEvents: number;
  /** Orphan or repeated events; any makes every run non-exclusive. */
  readonly inconsistentEvents: number;
  /** Runs whose own events contradict each other; never attributed. */
  readonly inconsistentRuns: number;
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
 * `currentSubscription` is the verified stored subscription being assessed (null = unknown).
 * `now` closes unfinished intervals: their end is unknown, so they are passed as running
 * until `now`, which makes them contaminate every later bracket of the provider.
 * `corruptEvents > 0` means history is incomplete, so nothing may be called exclusive.
 */
export function attributeIntervals(
  records: readonly WorkerIntervalRecord[],
  currentSubscription: string | null,
  now: number,
  corruptEvents = 0,
  inconsistentEvents = 0
): AttributedIntervals {
  const intervals: Record<string, unknown>[] = [];
  let attested = 0;
  let unattested = 0;
  let notSuccessful = 0;
  let accountUnverified = 0;
  let accountSwitched = 0;
  let otherAccount = 0;
  const completeSpans: [number, number][] = [];

  for (const r of records) {
    if (r.status === "spawn-failed") continue;
    if (r.attestation !== null) attested += 1;
    else unattested += 1;
    const check = accountCheck(r);
    const complete = r.status === "complete";
    if (complete && check === "unverified") accountUnverified += 1;
    if (complete && check === "switched") accountSwitched += 1;
    // Only an attestation is evidence about the WORKER's subscription. The launch and
    // completion probes describe the ambient client, which a differently configured worker
    // would not share, so an unattested run stays a possible contaminant whatever they say.
    if (
      r.attestation !== null &&
      currentSubscription !== null &&
      r.attestation.subscription !== currentSubscription
    ) {
      otherAccount += 1;
      continue;
    }
    if (!complete) {
      // Unknown end: may still be running, so it overlaps everything after its start.
      intervals.push(row(r, Math.max(now, r.startedAt), null));
      continue;
    }
    const endedAt = r.endedAt as number;
    completeSpans.push([r.startedAt, endedAt]);
    if (r.outcome !== "exited-zero") notSuccessful += 1;
    const a = r.attestation;
    const exclusive =
      a !== null &&
      corruptEvents === 0 &&
      inconsistentEvents === 0 &&
      !r.inconsistent &&
      a.subscription === r.subscriptionAtStart &&
      r.outcome === "exited-zero" &&
      check === "verified-same" &&
      currentSubscription !== null &&
      a.subscription === currentSubscription &&
      a.model === r.model &&
      a.from <= r.startedAt &&
      a.to >= endedAt;
    intervals.push(row(r, endedAt, exclusive ? a : null));
  }

  const complete = records.filter((r) => r.status === "complete");
  return {
    intervals,
    coverage: {
      records: records.length,
      complete: complete.length,
      incomplete: records.filter((r) => r.status === "incomplete").length,
      spawnFailed: records.filter((r) => r.status === "spawn-failed").length,
      attested,
      unattested,
      corruptEvents,
      inconsistentEvents,
      inconsistentRuns: records.filter((r) => r.inconsistent).length,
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

function row(r: WorkerIntervalRecord, endedAt: number, exclusive: WorkerAttestation | null) {
  return {
    workUnit: r.intervalId,
    provider: r.provider,
    subscription: "current",
    model: r.model,
    kind: r.kind,
    size: r.size,
    startedAt: r.startedAt,
    endedAt,
    origin: "captured",
    ...(exclusive === null
      ? {}
      : { isolation: "exclusive", attestedFrom: exclusive.from, attestedTo: exclusive.to }),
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
  readonly attested: boolean;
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
      attested: r.attestation !== null,
      account: accountCheck(r),
      attribution: "unverified" as const,
    }));
}
