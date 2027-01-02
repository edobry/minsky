/** Private references only. Interchat owns the message, its attempts and delivery proof. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { resetDayChangeSchema, resetDayRevision, type ResetDayChange } from "./reset-day-changes";

const latest = "coordinator:reset:latest";
const eventKey = (eventId: string) => `coordinator:${eventId}`;
const requestKey = (id: string) => `coordinator:reset:request:${id}`;
const reservation = z.strictObject({
  projectId: z.uuid().lowercase(),
  serviceId: z.string().min(1),
  submittedAt: z.int().positive(),
  expiresAtMs: z.int().positive(),
});
const stored = z.strictObject({
  day: resetDayChangeSchema,
  requestId: z.uuidv4().lowercase(),
  reservation: reservation.nullable(),
});
type Entry = z.infer<typeof stored>;
type Reservation = z.infer<typeof reservation>;

function read(db: Database, key: string) {
  return db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?").get(key)
    ?.value;
}

function readResetDayEntry(db: Database, eventId: string): Entry | null {
  const value = read(db, eventKey(eventId));
  if (value === undefined) return null;
  const row = stored.parse(JSON.parse(value));
  const r = row.reservation;
  if (
    resetDayRevision(row.day).eventId !== eventId ||
    read(db, requestKey(row.requestId)) !== eventId ||
    (r && (r.submittedAt < row.day.changedAt || r.submittedAt >= r.expiresAtMs))
  )
    throw new Error("Inconsistent day reference");
  return row;
}

/** Keep older receipts as history, never evidence for a current decision. */
export function currentResetDayEntry(db: Database, eventId: string): Entry | null {
  const row = readResetDayEntry(db, eventId);
  if (row && read(db, latest) !== eventId) throw new Error("Superseded day reference");
  return row;
}

/** Existing owner-only outbox. Serialize against other connections before choosing a UUID.
 * Keep superseded references for lookups, never for first dispatch. */
export function resetDayOutbox(db: Database) {
  const lookup = (eventId: string) => readResetDayEntry(db, eventId);
  function stage(day: ResetDayChange, requestId: () => string) {
    const observed = resetDayChangeSchema.parse(day);
    const { eventId } = resetDayRevision(observed);
    let result: Entry | null = null;
    db.transaction(() => {
      const previous = read(db, latest);
      if (previous !== undefined) {
        const last = lookup(previous);
        if (!last) throw new Error("Missing prior reset day");
        if (last.day.changedAt > observed.changedAt) return;
        if (last.day.changedAt === observed.changedAt) {
          if (!isDeepStrictEqual(last.day, observed)) throw new Error("Conflicting reset day");
          result = last;
          return;
        }
      }
      const entry = stored.parse({ day: observed, requestId: requestId(), reservation: null });
      db.query("INSERT INTO kept(name,value) VALUES (?,?),(?,?)").run(
        eventKey(eventId),
        JSON.stringify(entry),
        requestKey(entry.requestId),
        eventId
      );
      db.query(
        "INSERT INTO kept(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value"
      ).run(latest, eventId);
      result = entry;
    }).immediate();
    return result as Entry | null;
  }

  /** Commit the irreversible lookup-only transition before handing the request to the port. */
  function reserve(expected: Entry, authorize: () => Reservation | null): boolean {
    const { eventId } = resetDayRevision(expected.day);
    let won = false;
    db.transaction(() => {
      if (read(db, latest) !== eventId || expected.reservation !== null) return;
      const current = lookup(eventId);
      if (!current || !isDeepStrictEqual(current, expected)) return;
      const proof = authorize();
      if (!proof) return;
      const next = reservation.parse(proof);
      if (next.submittedAt < current.day.changedAt || next.submittedAt >= next.expiresAtMs) return;
      const updated = JSON.stringify({ ...current, reservation: next });
      won =
        db.query("UPDATE kept SET value=? WHERE name=?").run(updated, eventKey(eventId)).changes ===
        1;
    }).immediate();
    return won;
  }
  return { lookup, stage, reserve };
}
