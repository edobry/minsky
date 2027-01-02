/** Private state in Conductor's existing notice database. No network or launch path. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ratePosition } from "./service-pace-terms";
import { limitGuide } from "./service-pace-review";
import { comparePace, type Comparison, type PaceEvent, type PaceInput } from "./service-pace-cycle";
import {
  guideChange,
  paceGuide,
  sameWindow,
  type PaceDirection,
  type PaceGuide,
} from "./service-pace-guide";

export interface PaceIssuer extends Pick<PaceDirection, "program" | "subject" | "allowance"> {
  readonly serviceId: string;
  readonly tenure: string;
  readonly generation: number;
  readonly policyRevision: number;
  readonly since: number;
  readonly expiresAt: number;
}

interface Host {
  now(): number;
  requestId(): string;
  /** A passive observation is never an instruction, even when it is material. */
  observationId?(): string;
  currentIssuer(): PaceIssuer | null;
}

interface Expected {
  readonly revision: number;
  readonly issuer?: PaceIssuer;
}

interface Instruction {
  readonly issuer: PaceIssuer;
  readonly reference: string;
  readonly revision: number;
  readonly at: number;
  readonly priorRevision: number;
  readonly guide: PaceGuide;
  readonly reason: PaceEvent["reason"];
}

type Manual = ReturnType<typeof comparePace>["manual"][number];
interface State {
  readonly manual?: readonly Manual[];
  readonly revision: number;
  readonly recordedAt: number;
  readonly comparison: Comparison;
  readonly notice: PaceInput["notice"];
  readonly effective: readonly Instruction[];
}

export const PACE_CHECKPOINT_SCHEMA =
  "CREATE TABLE IF NOT EXISTS kept (name TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT";
const CHECKPOINT = "service-pace";
const OBSERVED = "service-pace:observed:";
const CHANGE = "service-pace:change:";
const id = z.uuidv4().refine((v) => v.toLowerCase() === v);
type Row = { value: string };
const noticeHeader = z.object({
  reference: id,
  reason: z.enum([
    "direction",
    "mode",
    "horizon",
    "announcement",
    "outside-guide",
    "restriction",
    "resumed",
    "renewed",
    "coverage-lost",
    "recovered",
  ]),
});
const observedHeader = noticeHeader.extend({
  reason: z.enum([
    ...noticeHeader.shape.reason.options,
    "collection-missed",
    "collection-recovered",
    "evaluator-missed",
    "evaluator-recovered",
    "delivery-missed",
    "delivery-recovered",
    "plan-review",
  ] as const),
});
function notice(row: Row | null, key: string) {
  if (!row) throw new Error("Unreadable pace obligation");
  if (key.startsWith(OBSERVED)) {
    const { reference, reason } = observedHeader.parse(JSON.parse(row.value));
    if (OBSERVED + reference !== key) throw new Error("Unreadable pace comparison");
    return { sourceRef: `conductor:${reference}`, reason, kind: "comparison" as const };
  }
  const parsed = noticeHeader.safeParse(JSON.parse(row.value));
  if (!parsed.success || CHANGE + parsed.data.reference !== key)
    throw new Error("Unreadable pace obligation");
  const { reference, reason } = parsed.data;
  return { sourceRef: `conductor:${reference}`, reason };
}

// Validate enough of a binding to compare it without accepting a partial checkpoint.
const binding = z.object({
  program: z.enum(["codex", "claude", "antigravity", "grok"]),
  subject: z.string().nullable(),
  allowance: z.object({ scope: z.string(), limitId: z.string(), durationMinutes: z.int() }),
});
const accepted = binding.extend({
  subject: z.string().min(1),
  revision: z.int().positive(),
  recordedAt: z.int().positive(),
  mode: z.enum(["pause", "pace"]),
  validUntil: z.int().positive(),
});
const premise = binding.extend({
  subject: z.string().min(1),
  observedAt: z.int().positive(),
  resetAt: z.int().positive(),
  exhausted: z.boolean(),
  stopLinePercent: z.number().min(0).max(100),
  planRevision: z.int().positive().optional(),
  endsAt: z.int().positive().optional(),
});
const decision = binding.extend({
  subject: z.string().min(1),
  revision: z.int().positive(),
  sourceRef: z.string().min(1),
});
const tracked = z.object({
  context: decision.extend({
    recordedAt: z.int().positive(),
    scope: z.enum(["period", "conditional", "standing", "legacy"]),
    premises: z.array(premise),
    alternative: z
      .object({ reason: z.enum(["refilled", "exhausted"]), policy: accepted })
      .optional(),
  }),
  original: accepted,
  permitted: accepted.nullable(),
  expiresAt: z.int().positive().nullable(),
  pending: decision
    .extend({
      openedAt: z.int().positive(),
      previous: accepted,
      reason: z.enum([
        "renewed",
        "exhausted",
        "refilled",
        "benefit-ended",
        "plan-changed",
        "unscoped",
      ]),
      conditions: z.array(
        z.object({
          resetAt: z.int().positive(),
          exhausted: z.boolean(),
          ended: z.boolean(),
          planRevision: z.int().positive().optional(),
        })
      ),
      recommendation: z.literal("review-allocation"),
      options: z.tuple([z.literal("replace"), z.literal("retain"), z.literal("end")]),
    })
    .nullable(),
});
const checkpoint = z.object({
  manual: z
    .array(z.enum(["evaluator", "direction", "delivery", "collection", "announcement"]))
    .optional(),
  revision: z.int().positive(),
  recordedAt: z.int().positive(),
  comparison: z.object({
    claudeRates: z.array(ratePosition).optional(),
    readings: z.object({ entries: z.array(z.object({ row: binding, gapOpen: z.boolean() })) }),
    anchors: z.array(z.object({ window: binding, policy: accepted.nullable() })),
    lastDirections: z.array(accepted),
    duties: z.array(z.object({})),
    plans: z.array(tracked),
  }),
  effective: z.array(
    z.object({ reference: id, revision: z.int().positive(), guide: z.object({ window: binding }) })
  ),
});

function decode(value: string): State {
  const data: unknown = JSON.parse(value);
  if (!checkpoint.safeParse(data).success) throw new Error("Unreadable private pace checkpoint");
  const state = data as State;
  const { anchors, readings, lastDirections } = state.comparison;
  if (
    anchors.length !== readings.entries.length ||
    lastDirections.some((d) => !anchors.some((a) => sameWindow(a.window, d)))
  )
    throw new Error("Unreadable private pace checkpoint");
  for (const { context, original, pending, permitted } of state.comparison.plans) {
    if (
      !sameWindow(context, original) ||
      context.revision !== original.revision ||
      context.recordedAt !== original.recordedAt ||
      (permitted &&
        !isDeepStrictEqual(permitted, original) &&
        !isDeepStrictEqual(permitted, context.alternative?.policy)) ||
      (pending &&
        (permitted ||
          !sameWindow(context, pending) ||
          pending.revision !== context.revision ||
          pending.sourceRef !== context.sourceRef ||
          !isDeepStrictEqual(pending.previous, original) ||
          pending.conditions.length !== context.premises.length))
    )
      throw new Error("Unreadable private pace checkpoint");
  }
  for (const anchor of anchors) {
    const row = readings.entries.find(
      ({ row }) =>
        row.subject === anchor.window.subject &&
        row.program === anchor.window.program &&
        isDeepStrictEqual(row.allowance, anchor.window.allowance)
    );
    const directions = lastDirections.filter((d) => sameWindow(anchor.window, d));
    if (
      !row ||
      directions.length > 1 ||
      (anchor.policy && !isDeepStrictEqual(anchor.policy, directions[0]))
    )
      throw new Error("Unreadable private pace checkpoint");
  }
  return state;
}

/** Bun's immediate transaction is typed as void. Read the result only after commit. */
function immediate<T>(db: Database, work: () => T): T {
  let result: T | undefined;
  db.transaction(() => {
    result = work();
  }).immediate();
  if (result === undefined) throw new Error("Missing pace journal result");
  return result;
}

/** A read must work on an owner-only, read-only connection without initializing a new outbox. */
export function readPaceCheckpoint(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kept'").get())
    return null;
  const row = db.query<Row, [string]>("SELECT value FROM kept WHERE name=?").get(CHECKPOINT);
  return row ? decode(row.value) : null;
}

/** Owner-only view. The caller controls the private file, its lifetime and permissions. */
export function paceJournal(db: Database, host: Host) {
  db.run(PACE_CHECKPOINT_SCHEMA);
  const get = db.query<Row, [string]>("SELECT value FROM kept WHERE name=?");
  const save = db.query(
    "INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE kept.value<>excluded.value"
  );

  function read(): State | null {
    const row = get.get(CHECKPOINT);
    return row ? decode(row.value) : null;
  }

  function notices() {
    const rows = db
      .query<
        Row & { name: string },
        []
      >("SELECT name,value FROM kept WHERE name GLOB 'service-pace:change:*' OR name GLOB 'service-pace:observed:*' ORDER BY rowid")
      .all();
    return rows.map((row) => notice(row, row.name));
  }

  function active(issuer: PaceIssuer, at: number) {
    const now = host.now();
    return (
      !!issuer.serviceId.trim() &&
      !!issuer.tenure.trim() &&
      Number.isSafeInteger(issuer.generation) &&
      issuer.generation > 0 &&
      Number.isSafeInteger(issuer.since) &&
      issuer.since > 0 &&
      issuer.since <= at &&
      Number.isSafeInteger(now) &&
      at <= now &&
      Number.isSafeInteger(issuer.expiresAt) &&
      now < issuer.expiresAt &&
      isDeepStrictEqual(issuer, host.currentIssuer())
    );
  }

  function current() {
    const live = host.currentIssuer();
    if (!live || !active(live, host.now())) return null;
    const state = read();
    const entry = state?.effective.find((x) => isDeepStrictEqual(x.issuer, live));
    const latest = state?.comparison.anchors.find((x) => sameWindow(x.window, live));
    const row = state?.comparison.readings.entries.find((e) => sameWindow(e.row, live))?.row;
    if (!state || !entry || !latest || !row || guideChange(entry.guide, latest)) return null;
    // A fresh in-band sample sustains an instruction without generating another one.
    // The original decision remains immutable. Its supporting view has its own expiry.
    const plan = state.comparison.plans.find((p) => sameWindow(p.context, live));
    if (plan && !isDeepStrictEqual(plan.permitted, latest.policy)) return null;
    const evidence = limitGuide(
      paceGuide({
        window: row,
        direction: latest.policy,
        notice: state.notice,
        now: host.now(),
      }),
      plan,
      host.now()
    );
    if (
      guideChange(entry.guide, evidence) ||
      !evidence.expiresAt ||
      evidence.expiresAt <= host.now() ||
      !active(live, host.now())
    )
      return null;
    const key = CHANGE + entry.reference;
    const saved = get.get(key);
    notice(saved, key);
    if (!saved || !isDeepStrictEqual(JSON.parse(saved.value), entry))
      throw new Error("Mismatched pace obligation");
    return { ...entry, evidence };
  }

  function record(input: PaceInput, expected: Expected) {
    return immediate(db, () => {
      const old = read();
      const priorRevision = old?.revision ?? 0;
      if (expected.revision !== priorRevision) return { state: "conflict" } as const;
      if (
        !Number.isSafeInteger(input.now) ||
        input.now <= 0 ||
        input.now < (old?.recordedAt ?? 0)
      ) {
        return { state: "unavailable" } as const;
      }
      const view = comparePace(input, old?.comparison);
      const revision = priorRevision + 1;
      let effective = old?.effective ?? [];
      let instruction: Instruction | undefined;
      const { issuer } = expected;
      const reviewing =
        issuer &&
        view.snapshot.plans.some((p) => sameWindow(p.context, issuer) && p.permitted === null);
      if (issuer && !reviewing) {
        if (!active(issuer, input.now)) return { state: "unavailable" } as const;
        const index = view.guides.findIndex((g) => sameWindow(g.window, issuer));
        const guide = view.guides[index];
        if (
          !guide?.policy ||
          guide.policy.revision !== issuer.policyRevision ||
          !guide.expiresAt ||
          guide.expiresAt <= host.now() ||
          guide.mode === "unverified" ||
          guide.mode === "observe"
        )
          return { state: "unavailable" } as const;
        const last = effective.find((x) => sameWindow(x.guide.window, issuer));
        const change = view.changes.find((c) => "windowIndex" in c && c.windowIndex === index);
        // A comparison can advance before the writer. Check what the issuer last
        // committed even when this observation no longer produces a fresh event.
        const pending = last ? guideChange(last.guide, guide) : null;
        if (!last || change || pending || !isDeepStrictEqual(last.issuer, issuer)) {
          instruction = {
            issuer,
            reference: id.parse(host.requestId()),
            revision,
            at: input.now,
            priorRevision: last?.revision ?? 0,
            guide,
            reason: change?.reason ?? pending ?? "direction",
          };
          effective = [...effective.filter((e) => e !== last), instruction];
        }
      }
      if (
        !instruction &&
        isDeepStrictEqual(old?.comparison, view.snapshot) &&
        isDeepStrictEqual(old?.manual, view.manual) &&
        isDeepStrictEqual(old?.notice, input.notice)
      )
        return { state: "unchanged", view } as const;
      const next: State = {
        revision,
        recordedAt: input.now,
        comparison: view.snapshot,
        manual: view.manual,
        notice: input.notice,
        effective,
      };
      const data = JSON.stringify(next);
      if (
        issuer &&
        (!active(issuer, input.now) ||
          (instruction && (instruction.guide.expiresAt ?? 0) <= host.now()))
      )
        return { state: "unavailable" } as const;
      save.run(CHECKPOINT, data);
      // A comparison can be read by the same obligation consumer. It cannot become an
      // effective order, and its private details never enter the returned notice.
      if (!issuer && host.observationId) {
        const insert = db.query("INSERT INTO kept(name,value) VALUES(?,?)");
        const changes = [
          ...view.changes,
          ...(view.rateReview
            ? [{ reason: "plan-review" as const, trigger: "claude-rate", ...view.rateReview }]
            : []),
          ...view.openedReviews.map((_, reviewIndex) => ({
            reason: "plan-review" as const,
            reviewIndex,
          })),
        ];
        for (const change of changes) {
          const reference = id.parse(host.observationId());
          insert.run(
            OBSERVED + reference,
            JSON.stringify({ ...change, reference, revision, at: input.now })
          );
        }
      }
      // The private change is also the pending obligation. It has no dispatch side effect.
      if (instruction) {
        db.query("INSERT INTO kept(name,value) VALUES(?,?)").run(
          CHANGE + instruction.reference,
          JSON.stringify(instruction)
        );
      }
      return { state: "recorded", view } as const;
    });
  }

  return { read, record, notices, current };
}
