/**
 * The private host stores the scheduling decision and the resulting state together.
 * A caller may act on the first confirmed commit only. A recovered record proves
 * persistence, never a second opportunity to start work.
 */
import { isDeepStrictEqual } from "node:util";

export interface JournalIdentity {
  readonly issuer: string;
  readonly tenure: string;
  readonly generation: string;
}

export interface JournalSnapshot<S> {
  readonly revision: number;
  readonly state: S;
}

export interface JournalCommit<S> {
  readonly identity: JournalIdentity;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly state: S;
}

export interface JournalRecord<S> {
  readonly command: JournalCommit<S>;
  readonly revision: number;
}

type AppendResult<S> =
  | { readonly kind: "inserted" | "existing"; readonly record: JournalRecord<S> }
  | { readonly kind: "conflict" | "uncertain" };

export interface AdmissionJournal<S> {
  /** The most recent complete snapshot. Revision zero holds the initial state. */
  current(): JournalSnapshot<S> | null;
  /** A passive read of the original operation, even after a later revision. */
  lookup(operationId: string): JournalRecord<S> | null;
  /**
   * One transaction checks the active issuer, tenure and generation, then the globally
   * unique operation id, then the prior revision. An existing id yields its original
   * record. Insert only at the expected revision, advancing the revision by one.
   * An interrupted caller must never interpret the result of lookup as inserted.
   */
  append(command: JournalCommit<S>): AppendResult<S>;
}

export type JournalResult<S> =
  | { readonly kind: "committed" | "replayed"; readonly snapshot: JournalSnapshot<S> }
  | { readonly kind: "conflict" | "unavailable"; readonly snapshot: null };

const unavailable = { kind: "unavailable", snapshot: null } as const;
const conflict = { kind: "conflict", snapshot: null } as const;

function named(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

export function validIdentity(identity: JournalIdentity): boolean {
  return named(identity.issuer) && named(identity.tenure) && named(identity.generation);
}

/** Reject lossy conversions, including undefined, non-finite numbers and sparse arrays. */
function copy<T>(record: T): T | null {
  const parsed: T = JSON.parse(JSON.stringify(record));
  return isDeepStrictEqual(parsed, record) ? parsed : null;
}

function validRevision(revision: number) {
  return Number.isSafeInteger(revision) && revision >= 0;
}

export function readAdmission<S>(journal: AdmissionJournal<S>): JournalSnapshot<S> | null {
  try {
    const snapshot = journal.current();
    if (!snapshot || !validRevision(snapshot.revision) || snapshot.state == null) return null;
    return copy(snapshot);
  } catch {
    // intentional-swallow: the host cannot attest the prior revision. Never initialize on failure.
    return null;
  }
}

function compareRecord<S>(
  command: JournalCommit<S>,
  record: JournalRecord<S> | null,
  first: boolean
): JournalResult<S> {
  if (!record || record.command.operationId !== command.operationId) return unavailable;
  if (!isDeepStrictEqual(command, record.command)) return first ? unavailable : conflict;
  if (record.revision !== command.expectedRevision + 1) return unavailable;
  return {
    kind: first ? "committed" : "replayed",
    snapshot: { revision: record.revision, state: command.state },
  };
}

function appendOnce<S>(journal: AdmissionJournal<S>, request: JournalCommit<S>): AppendResult<S> {
  try {
    return journal.append(request);
  } catch {
    // intentional-swallow: a transport failure can occur on either side of the commit.
    return { kind: "uncertain" };
  }
}

export function commitAdmission<S>(
  journal: AdmissionJournal<S>,
  request: JournalCommit<S>
): JournalResult<S> {
  try {
    const command = copy(request);
    if (
      !command ||
      !validIdentity(command.identity) ||
      !named(command.operationId) ||
      !validRevision(command.expectedRevision) ||
      !validRevision(command.expectedRevision + 1) ||
      command.state == null
    )
      return unavailable;

    // Keep the expected command independent of any mutable object passed to the host.
    const result = appendOnce(journal, structuredClone(command));
    switch (result.kind) {
      case "conflict":
        return conflict;
      case "existing":
      case "inserted":
        return compareRecord(command, result.record, result.kind === "inserted");
      case "uncertain":
        return compareRecord(command, journal.lookup(command.operationId), false);
      default:
        return unavailable;
    }
  } catch {
    // intentional-swallow: unreadable data or a lost lookup gives no authority to act.
    return unavailable;
  }
}
