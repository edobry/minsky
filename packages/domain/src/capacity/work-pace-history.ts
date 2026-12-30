/** Private work directions in the notice database. No dispatch, grant or reset accounting. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { sameWindow, type PaceDirection } from "./service-pace-guide";
import { readPaceCheckpoint } from "./service-pace-journal";
import { WEEK_MINUTES } from "./reset-use";
import {
  projectWorkInstruction,
  workEvidenceSchema,
  type WorkEvidence,
} from "./work-pace-instruction";

interface Host {
  now(): number;
  /** Synchronous read of protected operator, appointment, controls and signed meter state.
   * The host holds its authority through commit. Never accept evidence from a request. */
  current(): unknown;
}

const prefix = "work-pace:direction:";
const key = (revision: number) => prefix + String(revision).padStart(16, "0");
const stored = z.strictObject({
  revision: z.int().positive(),
  recordedAt: z.int().positive(),
  evidence: workEvidenceSchema,
  previous: z.string().nullable(),
  confirmation: z.string(),
  replacedPause: z.string().nullable(),
});
type Entry = z.infer<typeof stored>;
type Row = { name: string; value: string };
type Result =
  | { state: "unavailable" }
  | { state: "already-recorded" | "recorded"; revision: number };

function reference(entry: Pick<Entry, "revision" | "previous" | "evidence" | "replacedPause">) {
  const payload = JSON.stringify([
    entry.revision,
    entry.previous,
    entry.evidence,
    entry.replacedPause,
  ]);
  // A preview is only an equality check. Authority must still be present at commit.
  const digest = createHash("sha256").update(payload).digest("hex");
  return `${entry.revision}.${digest}`;
}

// A legacy pause can be retired only if it was actually checkpointed. Keep its exact
// terms through later comparisons, including when the older source still publishes it.
function pauseReference(pause: PaceDirection) {
  return createHash("sha256").update(JSON.stringify(pause)).digest("hex");
}

function predecessor(db: Database, prior: Entry | null, evidence: WorkEvidence, now: number) {
  const state = readPaceCheckpoint(db);
  const { instruction } = evidence;
  const subject = instruction.owner;
  const allowance = { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES } as const;
  const existing = state?.comparison.lastDirections.find((d) =>
    sameWindow({ program: "codex", subject, allowance }, d)
  );
  if (state && state.recordedAt > now) return null;
  const sameWeek =
    prior !== null &&
    prior.evidence.instruction.owner === subject &&
    prior.evidence.instruction.resetAt === instruction.resetAt;
  if (sameWeek) {
    // The operator can end the general pause without also cancelling a reservation.
    // Keep any more specific limits until their own authority changes.
    const old = prior.evidence.instruction;
    if (
      old.target.kind === "pause" &&
      (instruction.reservePoints < old.reservePoints ||
        instruction.stopLinePercent > old.stopLinePercent ||
        (old.priority.length > 0 && !isDeepStrictEqual(instruction.priority, old.priority)))
    )
      return null;
  }
  let replacedPause = sameWeek ? prior.replacedPause : null;
  if (existing) {
    if (existing.recordedAt >= instruction.effectiveAt) return null;
    const previous =
      prior && projectWorkInstruction(prior.evidence, prior.recordedAt, prior.revision);
    // The old period's own direction still provides the ordering floor, never its authority.
    if (!isDeepStrictEqual(existing, previous?.direction)) {
      // Never silently erase an unrelated pace, reserve or model-specific direction.
      const general = evidence.generalPause;
      if (
        existing.mode !== "pause" ||
        !general ||
        general.revision !== existing.revision ||
        general.recordedAt !== existing.recordedAt ||
        existing.priority.length !== 0 ||
        existing.reservePoints !== 0 ||
        existing.stopLinePercent !== 100 ||
        existing.workingHorizon !== undefined ||
        existing.estimate !== null
      )
        return null;
      replacedPause = pauseReference(existing);
    }
  }
  return { revision: Math.max(existing?.revision ?? 0, prior?.revision ?? 0) + 1, replacedPause };
}

function decode(row: Row | null) {
  if (!row) return null;
  const entry = stored.parse(JSON.parse(row.value));
  if (
    row.name !== key(entry.revision) ||
    reference(entry) !== entry.confirmation ||
    !projectWorkInstruction(entry.evidence, entry.recordedAt, entry.revision)
  )
    throw new Error("Invalid work pace history");
  return entry;
}

/** A changed instruction cannot legitimize an older sample of the same allowance. */
function consistentReading(
  before: Entry["evidence"]["reading"],
  after: Entry["evidence"]["reading"]
) {
  if (before.owner !== after.owner || before.resetAt !== after.resetAt) return true;
  return (
    after.receivedAt >= before.receivedAt &&
    (after.observedAt > before.observedAt ||
      (after.observedAt === before.observedAt &&
        after.usedPercent === before.usedPercent &&
        isDeepStrictEqual(after.shortWindows, before.shortWindows)))
  );
}

function immediate(db: Database, write: () => Result) {
  let result: Result | undefined;
  db.transaction(() => {
    result = write();
  }).immediate();
  if (!result) throw new Error("Missing work instruction transaction result");
  return result;
}

function hasHistoryTable(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kept'").get();
}

function latestEntry(db: Database) {
  if (!hasHistoryTable(db)) return null;
  return decode(
    db
      .query<
        Row,
        []
      >("SELECT name,value FROM kept WHERE name GLOB 'work-pace:direction:*' ORDER BY name DESC LIMIT 1")
      .get()
  );
}

/** Link the private report to the exact issuer decision without disclosing its source reference. */
export function latestWorkPace(db: Database, owner: string) {
  const entry = latestEntry(db);
  if (!entry || entry.evidence.instruction.owner !== owner) return null;
  const { evidence, recordedAt, revision } = entry;
  const issued = projectWorkInstruction(evidence, recordedAt, revision);
  if (!issued) throw new Error("Invalid work decision");
  const { target, effectiveAt, guideMs, tolerancePoints, resetAt } = evidence.instruction;
  return {
    direction: issued.direction,
    resetAt,
    recordedAt,
    until: Math.min(issued.direction.validUntil, evidence.issuer.expiresAt),
    summary: {
      revision,
      effectiveAt,
      validUntil: issued.direction.validUntil,
      ...(target.kind === "pause" ? {} : { targetAt: target.at }),
      guideMs,
      tolerancePoints,
      kind: target.kind,
      ...(target.kind === "estimate"
        ? { zone: target.zone, localDate: target.localDate, localTime: target.localTime }
        : {}),
    },
  };
}

export function workPaceHistory(db: Database, host: Host) {
  function alreadyRecorded(sourceRef: string) {
    // Each row is one operator decision. Compare the original reference even when
    // another instruction has since replaced it.
    return (
      db
        .query<{ present: number }, [string]>(
          `
      SELECT 1 AS present FROM kept
      WHERE name GLOB 'work-pace:direction:*'
        AND json_extract(value, '$.evidence.instruction.sourceRef') = ?
      LIMIT 1
    `
        )
        .get(sourceRef) !== null
    );
  }

  function candidate() {
    const prior = latestEntry(db);
    const input = workEvidenceSchema.safeParse(host.current());
    if (!input.success) return null;
    const evidence = input.data;
    const { instruction } = evidence;
    const now = host.now();
    const previous = predecessor(db, prior, evidence, now);
    if (!previous) return null;
    const { revision, replacedPause } = previous;
    const projection = projectWorkInstruction(evidence, now, revision);
    if (!projection) return null;
    if (
      prior &&
      (instruction.effectiveAt <= prior.evidence.instruction.effectiveAt ||
        prior.recordedAt > now ||
        !consistentReading(prior.evidence.reading, evidence.reading) ||
        alreadyRecorded(instruction.sourceRef))
    )
      return null;
    const entry = {
      revision,
      replacedPause,
      previous: prior?.confirmation ?? null,
      recordedAt: now,
      evidence,
    };
    return { entry: { ...entry, confirmation: reference(entry) }, projection };
  }

  function preview() {
    const next = candidate();
    if (!next) return null;
    const { entry, projection } = next;
    const { instruction, reading, issuer, holds } = entry.evidence;
    return {
      confirmation: entry.confirmation,
      priorRevision: entry.revision - 1,
      target: instruction.target,
      effectiveAt: instruction.effectiveAt,
      validUntil: projection.direction.validUntil,
      observedAt: reading.observedAt,
      resetAt: reading.resetAt,
      usedPercent: reading.usedPercent,
      shortWindows: reading.shortWindows,
      generation: issuer.generation,
      tenure: issuer.tenure,
      guideMs: instruction.guideMs,
      tolerancePoints: instruction.tolerancePoints,
      reservePoints: instruction.reservePoints,
      stopLinePercent: instruction.stopLinePercent,
      holdCount: holds.length,
      expiresAt: projection.evidenceUntil,
    };
  }

  function confirm(confirmation: string): Result {
    if (!/^[1-9][0-9]{0,15}[.][0-9a-f]{64}$/.test(confirmation)) return { state: "unavailable" };
    const revision = Number(confirmation.split(".")[0]);
    if (!Number.isSafeInteger(revision)) return { state: "unavailable" };
    return immediate(db, () => {
      const row = hasHistoryTable(db)
        ? decode(
            db.query<Row, [string]>("SELECT name,value FROM kept WHERE name=?").get(key(revision))
          )
        : null;
      if (row) {
        const now = host.now();
        const input = workEvidenceSchema.safeParse(host.current());
        if (
          input.success &&
          row.confirmation === confirmation &&
          row.evidence.reading.owner === input.data.reading.owner &&
          isDeepStrictEqual(row.evidence.issuer, input.data.issuer) &&
          now >= row.recordedAt &&
          now < input.data.issuer.expiresAt
        )
          return { state: "already-recorded", revision };
        return { state: "unavailable" };
      }
      const next = candidate();
      if (!next || next.entry.confirmation !== confirmation) return { state: "unavailable" };
      const { entry } = next;
      const input = workEvidenceSchema.safeParse(host.current());
      const now = host.now();
      if (
        !input.success ||
        !isDeepStrictEqual(entry.evidence, input.data) ||
        now < entry.recordedAt ||
        now >= next.projection.evidenceUntil
      )
        return { state: "unavailable" };
      db.run("CREATE TABLE IF NOT EXISTS kept (name TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT");
      db.query("INSERT INTO kept(name,value) VALUES(?,?)").run(
        key(revision),
        JSON.stringify(entry)
      );
      return { state: "recorded", revision };
    });
  }

  function current() {
    const last = latestEntry(db);
    if (!last) return null;
    const input = workEvidenceSchema.safeParse(host.current());
    const now = host.now();
    if (!input.success || now < last.recordedAt) return null;
    const { reading, issuer, instruction } = input.data;
    const prior = last.evidence;
    if (
      !isDeepStrictEqual(prior.instruction, instruction) ||
      !isDeepStrictEqual(prior.issuer, issuer) ||
      !consistentReading(prior.reading, reading)
    )
      return null;
    const applied = projectWorkInstruction(input.data, now, last.revision);
    if (!applied) return null;
    return {
      ...applied,
      replaces: (d: PaceDirection) =>
        d.mode === "pause" &&
        d.revision < last.revision &&
        d.recordedAt < instruction.effectiveAt &&
        last.replacedPause === pauseReference(d),
    };
  }
  return { preview, confirm, current };
}

const comparisonKey = "work-pace:comparison";
const assessment = z.strictObject({
  revision: z.int().positive(),
  expiresAt: z.int().positive(),
  meterUntil: z.int().positive().nullable(),
  reason: z
    .enum([
      "controls-unverified",
      "observation-changed",
      "week-changed",
      "notice-changed",
      "expired",
    ])
    .nullable(),
});
export type WorkAssessment = z.infer<typeof assessment>;
const compared = assessment.extend({ checkpoint: z.int().positive() });

/** Save the reason or control lifetime alongside the same checked observation. The
 * existing journal transaction nests here, so failure cannot leave a partial result. */
export function recordWorkComparison<T extends { state: string }>(
  db: Database,
  work: WorkAssessment | null,
  record: () => T
): T {
  if (!work) return record();
  let result: T | undefined;
  db.transaction(() => {
    result = record();
    // The same meter may have a shorter control lifetime without changing the anchor.
    if (result.state !== "recorded" && result.state !== "unchanged") return;
    const checkpoint = readPaceCheckpoint(db)?.revision;
    const value = compared.parse({ ...work, checkpoint });
    db.query(
      "INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE kept.value<>excluded.value"
    ).run(comparisonKey, JSON.stringify(value));
  }).immediate();
  if (!result) throw new Error("Incomplete work comparison");
  return result;
}

export function readWorkComparison(db: Database, checkpoint: number, revision: number) {
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name=?")
    .get(comparisonKey);
  if (!row) return null;
  const value = compared.parse(JSON.parse(row.value));
  return value.checkpoint === checkpoint && value.revision === revision ? value : null;
}
