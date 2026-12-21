/**
 * Opt-in local ledger of worker-dispatch decisions and outcomes (mt#5584).
 *
 * Records what was requested, what the alternatives looked like, what was
 * chosen and why it departed from a recommendation, then what happened. It
 * observes only: it never schedules, spends, switches models or reads
 * credentials, and it never polls.
 *
 * The ledger is an append-only event log folded into per-decision records, so
 * replays are idempotent by construction. Closed vocabularies, trusted task
 * references (`mt#123`) and closed model-id families are accepted. Event ids
 * are caller-generated opaque correlation keys: format-bounded with a
 * credential-prefix denylist, which is NOT proof of provenance, so producers
 * must generate them (e.g. random hex), never derive them from prompt text.
 *
 * Usage deltas are ACCOUNT-level signals (see history-store.ts: quota
 * observations and Claude consumption). Linking one to an individual worker is
 * UNVERIFIED, so the best attribution this module will ever report is
 * "isolated-window-unverified": no other Minsky-recorded launch on the same
 * provider overlapped, which says nothing about use outside the ledger.
 */
import { z } from "zod";

export const MAX_ALTERNATIVES = 8;
export const MAX_OVERRIDE_REASONS = 4;

export const OVERRIDE_REASONS = [
  "operator-directive",
  "capability-needed",
  "quota-concern",
  "cost-concern",
  "latency",
  "context-continuity",
  "recommendation-stale",
  "other-coded",
] as const;

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
/** Credential-shaped prefixes and JWT/bearer shapes; belt and braces behind the closed charset. */
const SECRET_SHAPE = /(sk-|ghp_|gho_|github_pat|xox[a-z]-|eyJ|AKIA|bearer)/i;
const id = z
  .string()
  .regex(ID)
  .refine((s) => !SECRET_SHAPE.test(s), "secret-shaped");
/** Trusted task reference shape only (e.g. `mt#5584`); arbitrary words are not references. */
const taskRef = z.string().regex(/^[a-z]{1,4}#\d{1,9}$/);
/** Closed model-id families; an arbitrary single word or opaque token is not a model. */
const model = z
  .string()
  .regex(/^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/)
  .max(48)
  .refine(
    (s) => !SECRET_SHAPE.test(s) && s.split("-").every((p) => p.length <= 20),
    "secret-shaped"
  );
const instant = z.int().min(0).max(8_640_000_000_000_000);
const provider = z.enum(["openai", "anthropic"]);
const target = z.strictObject({ provider, model });
const alternative = z.strictObject({
  provider,
  model,
  fit: z.enum(["fits", "does-not-fit", "unknown"]),
});

/** Which provider each provider-specific source can describe; manual-delta is scoped to the chosen provider. */
const SOURCE_PROVIDER = {
  "claude-consumption": "anthropic",
  "codex-consumption": "openai",
} as const;

/** Usage totals are CONSUMPTION signals (history-store ClaudeConsumption), never quota percentages. */
export const USAGE_SOURCES = ["claude-consumption", "codex-consumption", "manual-delta"] as const;
const usageSchema = z
  .strictObject({
    source: z.enum(USAGE_SOURCES),
    /** The interval the account delta actually covers; may differ from the worker lifecycle. */
    observedFrom: instant,
    observedTo: instant,
    tokens: z.int().nonnegative(),
    costUsd: z.number().nonnegative().finite(),
    tokensComplete: z.boolean(),
    costComplete: z.boolean(),
  })
  .refine((u) => u.observedFrom <= u.observedTo, "observation-window-inverted");
export type UsageDelta = Readonly<z.infer<typeof usageSchema>>;

const decisionSchema = z.strictObject({
  decisionId: id,
  mode: z.enum(["manual", "recommended"]),
  request: z.strictObject({
    taskRef,
    kind: z.enum(["implementation", "review", "audit", "refactor", "cleanup"]),
    estimate: z.strictObject({ tokens: z.int().positive() }).optional(),
  }),
  alternatives: z.array(alternative).max(MAX_ALTERNATIVES),
  recommended: target.nullable(),
  chosen: target,
  overrideReasons: z.array(z.enum(OVERRIDE_REASONS)).max(MAX_OVERRIDE_REASONS),
  /** When the capacity evidence behind this decision was observed; null when none was consulted. */
  evidenceAt: instant.nullable(),
});
export type DecisionInput = z.input<typeof decisionSchema>;

const completionSchema = z.strictObject({
  completionId: id,
  outcome: z.enum(["success", "failed", "failed-start", "abandoned"]),
  /**
   * When the worker finished, as reported by the caller. Optional; defaults to the server-stamped
   * recording time. Validated against the launch and the recording time, never trusted past either.
   */
  workerCompletedAt: instant.optional(),
  waitedMs: z.int().nonnegative(),
  interventions: z.int().nonnegative().max(1000),
  /** null means nothing was observed; an observed zero is a real value. */
  usage: usageSchema.nullable(),
});
export type CompletionInput = z.input<typeof completionSchema>;
export type Outcome = CompletionInput["outcome"];

export type Attribution = "no-observation" | "isolated-window-unverified" | "ambiguous-overlap";

type Decision = z.output<typeof decisionSchema>;
type Completion = z.output<typeof completionSchema>;

export type LedgerEvent =
  | { type: "decided"; at: number; decision: Decision }
  | { type: "acknowledged"; at: number; decisionId: string; ackId: string; applied: boolean }
  | { type: "launched"; at: number; decisionId: string; launchId: string }
  | { type: "completed"; at: number; decisionId: string; completion: Completion };

/**
 * Runs atomically with the append, against the events already stored: it stamps the event time
 * from that snapshot, validates, and returns the event, "skip" for a replay of an accepted event,
 * or throws to refuse. Stores must call it inside their write transaction so concurrent writers
 * can neither both pass it nor stamp from a stale read.
 */
export type EventBuilder = (events: readonly LedgerEvent[]) => LedgerEvent | "skip";

/** Synchronous, bounded, append-only. `append` returns false for an already-stored key or a skipped replay. */
export interface LedgerStore {
  append(key: string, build: EventBuilder): boolean;
  all(): readonly LedgerEvent[];
}

export class MemoryLedgerStore implements LedgerStore {
  private readonly keys = new Set<string>();
  private readonly events: LedgerEvent[] = [];
  constructor(private readonly maxEvents = 50_000) {}
  append(key: string, build: EventBuilder): boolean {
    const event = build(this.events);
    if (event === "skip") return false;
    if (this.keys.has(key)) return false;
    if (this.events.length >= this.maxEvents) throw new Error("ledger-full");
    this.keys.add(key);
    this.events.push(event);
    return true;
  }
  all(): readonly LedgerEvent[] {
    return this.events;
  }
}

export interface DecisionRecord {
  readonly decisionId: string;
  readonly mode: "manual" | "recommended";
  readonly request: Decision["request"];
  readonly alternatives: Decision["alternatives"];
  readonly recommended: Decision["recommended"];
  readonly chosen: Decision["chosen"];
  readonly overrideReasons: readonly string[];
  readonly evidenceAt: number | null;
  readonly decidedAt: number;
  /** Distinct acknowledgments. Seeing a recommendation is not a start. */
  readonly acknowledgments: number;
  /** Some acknowledgment reported the recommendation was acted on. Still not a start. */
  readonly applied: boolean;
  /** Only a launch event starts a worker. */
  readonly started: boolean;
  readonly startedAt: number | null;
  /** Launch events beyond the first; never counted as starts. */
  readonly extraLaunchAttempts: number;
  /** Server-stamped time the completion was recorded (validated, transactional). */
  readonly completedAt: number | null;
  /** When the worker finished as reported by the caller; equals completedAt when not reported. */
  readonly workerCompletedAt: number | null;
  readonly outcome: Outcome | null;
  readonly waitedMs: number | null;
  readonly interventions: number | null;
  readonly usage: UsageDelta | null;
  readonly attribution: Attribution;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function fold(events: readonly LedgerEvent[]): Map<string, Mutable<DecisionRecord>> {
  const records = new Map<string, Mutable<DecisionRecord>>();
  const ackSeen = new Set<string>();
  for (const e of events) {
    if (e.type === "decided") {
      // Detach from stored events: a reader mutating a record must not alter replayed history.
      const d = structuredClone(e.decision);
      records.set(d.decisionId, {
        decisionId: d.decisionId,
        mode: d.mode,
        request: d.request,
        alternatives: d.alternatives,
        recommended: d.recommended,
        chosen: d.chosen,
        overrideReasons: d.overrideReasons,
        evidenceAt: d.evidenceAt,
        decidedAt: e.at,
        acknowledgments: 0,
        applied: false,
        started: false,
        startedAt: null,
        extraLaunchAttempts: 0,
        completedAt: null,
        workerCompletedAt: null,
        outcome: null,
        waitedMs: null,
        interventions: null,
        usage: null,
        attribution: "no-observation",
      });
      continue;
    }
    const rec = records.get(e.decisionId);
    if (!rec) continue;
    if (e.type === "acknowledged") {
      const k = `${e.decisionId}\0${e.ackId}`;
      if (!ackSeen.has(k)) {
        ackSeen.add(k);
        rec.acknowledgments += 1;
      }
      rec.applied ||= e.applied;
    } else if (e.type === "launched") {
      if (rec.started) rec.extraLaunchAttempts += 1;
      else {
        rec.started = true;
        rec.startedAt = e.at;
      }
    } else {
      rec.completedAt = e.at;
      rec.workerCompletedAt = e.completion.workerCompletedAt ?? e.at;
      rec.outcome = e.completion.outcome;
      rec.waitedMs = e.completion.waitedMs;
      rec.interventions = e.completion.interventions;
      rec.usage = structuredClone(e.completion.usage);
    }
  }
  return records;
}

function withAttribution(
  records: Map<string, Mutable<DecisionRecord>>,
  asOf: number
): DecisionRecord[] {
  const list = [...records.values()];
  const windowEnd = (r: DecisionRecord) => r.workerCompletedAt ?? asOf;
  for (const r of list) {
    if (r.usage === null) {
      r.attribution = "no-observation";
      continue;
    }
    // The MEASURED window is what the delta covers, not the worker's lifecycle.
    const { observedFrom, observedTo } = r.usage;
    const overlaps = list.some(
      (o) =>
        o !== r &&
        o.started &&
        o.chosen.provider === r.chosen.provider &&
        (o.startedAt as number) < observedTo &&
        observedFrom < windowEnd(o)
    );
    r.attribution = overlaps ? "ambiguous-overlap" : "isolated-window-unverified";
  }
  return list;
}

function sameTarget(a: Decision["chosen"], b: Decision["chosen"]): boolean {
  return a.provider === b.provider && a.model === b.model;
}

export class DispatchLedger {
  constructor(
    private readonly store: LedgerStore,
    private readonly now: () => number
  ) {}

  /** Event time never runs backwards within a decision, even if the wall clock does. Reads the snapshot it is given. */
  private stamp(events: readonly LedgerEvent[], decisionId: string): number {
    const last = events
      .filter((e) => (e.type === "decided" ? e.decision.decisionId : e.decisionId) === decisionId)
      .reduce((m, e) => Math.max(m, e.at), 0);
    return Math.max(this.now(), last);
  }

  private decisionOf(events: readonly LedgerEvent[], decisionId: string): Decision {
    for (const e of events)
      if (e.type === "decided" && e.decision.decisionId === decisionId) return e.decision;
    throw new Error("unknown-decision");
  }

  /** Returns false when this decision id was already recorded (idempotent replay). */
  recordDecision(input: DecisionInput): boolean {
    const decision = decisionSchema.parse(input);
    const departs =
      decision.recommended !== null && !sameTarget(decision.recommended, decision.chosen);
    if (departs && decision.overrideReasons.length === 0)
      throw new Error("override-reason-required");
    return this.store.append(`decided\0${decision.decisionId}`, () => {
      const at = this.now();
      if (decision.evidenceAt !== null && decision.evidenceAt > at)
        throw new Error("evidence-after-decision");
      return { type: "decided", at, decision };
    });
  }

  acknowledge(decisionId: string, ackId: string, applied: boolean): boolean {
    const d = id.parse(decisionId);
    const a = id.parse(ackId);
    const wasApplied = z.boolean().parse(applied);
    return this.store.append(`ack\0${d}\0${a}`, (events) => {
      this.decisionOf(events, d);
      return {
        type: "acknowledged",
        at: this.stamp(events, d),
        decisionId: d,
        ackId: a,
        applied: wasApplied,
      };
    });
  }

  /** True only for the first new launch event; later launches are stored but never counted as starts. */
  recordLaunch(decisionId: string, launchId: string): boolean {
    const d = id.parse(decisionId);
    const l = id.parse(launchId);
    let alreadyStarted = false;
    const stored = this.store.append(`launch\0${d}\0${l}`, (events) => {
      this.decisionOf(events, d);
      const mine = events.filter((e) => e.type !== "decided" && e.decisionId === d);
      // An already-accepted launch id replays as a no-op, even after completion.
      if (mine.some((e) => e.type === "launched" && e.launchId === l)) return "skip";
      if (mine.some((e) => e.type === "completed")) throw new Error("launch-after-completion");
      alreadyStarted = mine.some((e) => e.type === "launched");
      return { type: "launched", at: this.stamp(events, d), decisionId: d, launchId: l };
    });
    return stored && !alreadyStarted;
  }

  recordCompletion(decisionId: string, input: CompletionInput): boolean {
    const d = id.parse(decisionId);
    const completion = completionSchema.parse(input);
    // One completion per decision: the key carries no completion id, so storage itself refuses
    // a second writer, and the builder (run inside the write transaction) tells replay from conflict.
    return this.store.append(`complete\0${d}`, (events) => {
      const decision = this.decisionOf(events, d);
      const done = events.find((e) => e.type === "completed" && e.decisionId === d);
      if (done?.type === "completed") {
        if (done.completion.completionId === completion.completionId) return "skip";
        throw new Error("already-completed");
      }
      const started = events.some((e) => e.type === "launched" && e.decisionId === d);
      if (!started && (completion.outcome === "success" || completion.outcome === "failed"))
        throw new Error("completion-without-launch");
      if (started && completion.outcome === "failed-start")
        throw new Error("failed-start-after-launch");
      const u = completion.usage;
      if (
        u !== null &&
        u.source !== "manual-delta" &&
        SOURCE_PROVIDER[u.source] !== decision.chosen.provider
      )
        throw new Error("usage-provider-mismatch");
      // `at` is the server-stamped recording time; the worker's own completion time is separate.
      const at = this.stamp(events, d);
      const launch = events.find((e) => e.type === "launched" && e.decisionId === d);
      const decided = events.find((e) => e.type === "decided" && e.decision.decisionId === d);
      const floor = Math.max(launch?.at ?? 0, decided?.at ?? 0);
      const workerCompletedAt = completion.workerCompletedAt ?? at;
      if (workerCompletedAt > at) throw new Error("worker-completion-after-recording");
      if (workerCompletedAt < floor) throw new Error("worker-completion-before-launch");
      // A measurement may close after the worker finished, but never after it was recorded.
      if (u !== null && u.observedTo > at) throw new Error("observation-after-recording");
      return {
        type: "completed",
        at,
        decisionId: d,
        completion: { ...completion, workerCompletedAt },
      };
    });
  }

  records(): DecisionRecord[] {
    return withAttribution(fold(this.store.all()), this.now());
  }
}

export interface LedgerOptions {
  readonly enabled: boolean;
  readonly store?: LedgerStore;
  readonly now?: () => number;
}

/** Opt-in: returns null unless explicitly enabled, so callers write nothing by default. */
export function createDispatchLedger(options: LedgerOptions): DispatchLedger | null {
  if (!options.enabled) return null;
  return new DispatchLedger(options.store ?? new MemoryLedgerStore(), options.now ?? Date.now);
}

export interface BaselineMetrics {
  readonly decisions: number;
  readonly acknowledged: number;
  readonly applied: number;
  /** Launch events only. Acknowledgments and applied recommendations are not starts. */
  readonly starts: number;
  /** Decisions that waited on capacity while a non-chosen alternative was recorded as fitting. */
  readonly avoidableWaits: number;
  readonly interventions: number;
  readonly failedStarts: number;
  /**
   * Mean |observed - estimated| / estimated tokens over completed decisions with an estimate, a complete
   * non-ambiguous usage observation. null (not 0) when there are no such samples.
   */
  readonly estimateError: { samples: number; meanAbsoluteRelativeError: number | null };
}

export function baselineMetrics(records: readonly DecisionRecord[]): BaselineMetrics {
  let avoidableWaits = 0;
  let interventions = 0;
  let failedStarts = 0;
  const errors: number[] = [];
  for (const r of records) {
    if (
      (r.waitedMs ?? 0) > 0 &&
      r.alternatives.some((a) => a.fit === "fits" && !sameTarget(a, r.chosen))
    )
      avoidableWaits += 1;
    interventions += r.interventions ?? 0;
    if (r.outcome === "failed-start") failedStarts += 1;
    const estimate = r.request.estimate?.tokens;
    if (
      estimate !== undefined &&
      r.usage !== null &&
      r.usage.tokensComplete &&
      r.attribution === "isolated-window-unverified" &&
      // The measured window must cover the whole worker lifecycle, else tokens are partial.
      r.startedAt !== null &&
      r.workerCompletedAt !== null &&
      r.usage.observedFrom <= r.startedAt &&
      r.usage.observedTo >= r.workerCompletedAt
    )
      errors.push(Math.abs(r.usage.tokens - estimate) / estimate);
  }
  return {
    decisions: records.length,
    acknowledged: records.filter((r) => r.acknowledgments > 0).length,
    applied: records.filter((r) => r.applied).length,
    starts: records.filter((r) => r.started).length,
    avoidableWaits,
    interventions,
    failedStarts,
    estimateError: {
      samples: errors.length,
      meanAbsoluteRelativeError: errors.length
        ? errors.reduce((a, b) => a + b, 0) / errors.length
        : null,
    },
  };
}
