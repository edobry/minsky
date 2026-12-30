import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { withinLimit } from "./authority";
import {
  deliveryLink,
  dispatchPermit,
  interchatEnvelope,
  type DeliveryLink,
  type DispatchPermit,
  type ProtectedAttempt,
  type StoredAttempt,
} from "./dispatch-model";
import type { AppServer } from "./host";
import { confirmOutput, locateOutput, outputInput } from "./receipts";
import { label, type Update } from "./types";

/**
 * Private writer for a single logical request. transaction resolves with the exact
 * callback result only after the top-level commit. lock checks the committed
 * original, the issuer, grant, appointment and absence of another unresolved
 * attempt. link verifies the new link on that transaction. linked uses a fresh
 * committed read. The writer holds its exclusive fence through the first write.
 */
export interface ProtectedWriter<Tx> {
  transaction<T extends object>(work: (tx: Tx) => Promise<T>): Promise<T>;
  lock(tx: Tx): Promise<ProtectedAttempt | undefined>;
  link(tx: Tx, expected: ProtectedAttempt): Promise<DeliveryLink | undefined>;
  linked(expected: DeliveryLink): Promise<DeliveryLink | undefined>;
}

export interface ProtectedArchive<Tx> {
  insert(tx: Tx, attempt: ProtectedAttempt): Promise<boolean>;
  read(attempt: ProtectedAttempt): Promise<StoredAttempt | undefined>;
  advance(prior: StoredAttempt, next: Update, fresh: () => boolean): Promise<boolean>;
}

/**
 * The enrolled host rechecks its exclusive fence, grant, audience, generation
 * and receiver output evidence on every call to current(). Return the original
 * permit object only while all conditions still hold, otherwise undefined.
 * Revoke synchronously even when the same holder is later reappointed.
 * The receiver must synchronously begin the write before its first await.
 */
export interface DispatchHost {
  readonly generation: string;
  readonly receiver: Pick<AppServer, "threadId" | "call">;
  current(): unknown;
  nowMs(): number;
  signal?: AbortSignal;
}

const UNAVAILABLE = "unavailable";
const UNCERTAIN = "unconfirmed";
const INSERTED = "inserted";
const ACCEPTED = "accepted";
const RESERVED = "reserved";
const accepted = z.object({ turn: z.object({ id: label }) });

type Outcome = typeof UNAVAILABLE | typeof UNCERTAIN | typeof INSERTED | typeof ACCEPTED;

// Date.parse discards sub-millisecond digits. At equality any nonzero remainder
// means the appointment has not begun at the sampled clock instant.
function started(since: string, now: number) {
  const start = Date.parse(since);
  return start < now || (start === now && !/\.\d{3}0*[1-9]/u.test(since));
}

// A protected receiver object spans attempts. The owner must fence that
// connection and issue a distinct generation when it is replaced or restarted.
const observed = new WeakMap<DispatchHost["receiver"], number>();

function sample(host: DispatchHost) {
  const now = host.nowMs();
  const receiver = host.receiver;
  if (!Number.isSafeInteger(now) || now <= 0 || now < (observed.get(receiver) ?? 0)) {
    return undefined;
  }
  observed.set(receiver, now);
  return now;
}

// Consume each issued object before invoking any callbacks. The durable
// reservation prevents duplicate sends across hosts and restarts.
const boundOperations = new WeakSet<DispatchPermit>();

function bindOperation(host: DispatchHost, operation: DispatchPermit) {
  if (boundOperations.has(operation)) return undefined;
  boundOperations.add(operation);
  const initial = dispatchPermit.safeParse(operation);
  if (!initial.success || sample(host) === undefined) return undefined;
  const permission = initial.data;
  const { action, attempt, revision, generation, expiresAtMs } = permission;
  const { receiver, signal } = host;
  const { recipient } = attempt.appointment;
  const { principal } = attempt.grant;
  const threadId = recipient.holder;
  const input = outputInput(threadId, interchatEnvelope(attempt));
  if (
    action === "dispatch" &&
    (attempt.hostGeneration !== generation ||
      attempt.transportRevision !== revision ||
      !withinLimit(input.toolOutput.output, permission.maxOutputBytes))
  )
    return undefined;

  let revoked = false;
  function fresh(): boolean {
    if (revoked) return false;
    const live = host.current();
    const current = dispatchPermit.safeParse(live);
    const now = sample(host);
    revoked =
      live !== operation ||
      !current.success ||
      !isDeepStrictEqual(current.data, permission) ||
      host.receiver !== receiver ||
      receiver.threadId !== threadId ||
      host.generation !== generation ||
      host.signal !== signal ||
      signal?.aborted === true ||
      now === undefined ||
      !started(recipient.since, now) ||
      (principal.kind === "chat" && !started(principal.since, now)) ||
      now >= expiresAtMs ||
      (action === "dispatch" && now >= attempt.submission.expiresAtMs);
    return !revoked;
  }
  return fresh() ? { action, attempt, input, receiver, fresh } : undefined;
}

type Admission = NonNullable<ReturnType<typeof bindOperation>>;

/** Every failure inside transaction must throw so an unlinked insert rolls back. */
function requireMatch(condition: boolean): asserts condition {
  if (!condition) throw new Error("Unconfirmed delivery reservation");
}

async function committed<Tx>(
  writer: ProtectedWriter<Tx>,
  archive: ProtectedArchive<Tx>,
  admission: Admission
) {
  const { attempt, fresh } = admission;
  const link = deliveryLink(attempt);
  if (!fresh() || !isDeepStrictEqual(await writer.linked({ ...link }), link) || !fresh()) {
    return undefined;
  }
  const stored = await archive.read(structuredClone(attempt));
  if (!stored || !isDeepStrictEqual(stored.attempt, attempt) || !fresh()) return undefined;
  return stored;
}

async function reconcile<Tx>(
  admission: Admission,
  archive: ProtectedArchive<Tx>,
  stored: StoredAttempt
): Promise<Outcome> {
  const { fresh, receiver, input } = admission;
  const { threadId, toolOutput } = input;
  const { evidence } = stored;
  if (!fresh()) return UNCERTAIN;
  if (evidence.state === INSERTED) return INSERTED;
  const history = await receiver.call("thread/read", { threadId, includeTurns: true });
  const receipt = locateOutput(
    input,
    history,
    evidence.state === ACCEPTED ? evidence.turnId : undefined
  );
  if (!receipt || !fresh()) return UNCERTAIN;
  const detail = await receiver.call("thread/items/read", {
    threadId,
    turnId: receipt.turnId,
    itemIds: [receipt.itemId],
  });
  if (!confirmOutput(toolOutput.output, receipt, detail) || !fresh()) return UNCERTAIN;
  const changed = await archive.advance(stored, { state: INSERTED, receipt }, fresh);
  return changed && fresh() ? INSERTED : UNCERTAIN;
}

/**
 * Bind before handing the handle to the writer. See INTERCHAT.md for the protected contract.
 * The trusted operation is issued independently. current() may only revalidate it.
 * A copied message, permit, callback result or restart cannot recreate a winning commit.
 *
 * Installation is opt-in. Bind the receiver to its enrolled controller and
 * postgresDispatchArchive to the protected writer's connection only. Run one
 * operation inside the writer's exclusive lease. Return undefined from current()
 * to stop new operations, invalidate outstanding leases, then drain admitted
 * transactions before detaching the writer or replacing a host. On loss of
 * confirmation keep the pair unresolved. Only a new reconcile permission for
 * that exact attempt can inspect its history. An insertion grants no other right.
 */
export function createInterchatDispatch<Tx>(
  host: DispatchHost,
  writer: ProtectedWriter<Tx>,
  archive: ProtectedArchive<Tx>,
  operation: DispatchPermit
) {
  let bound: Admission | undefined;
  try {
    bound = bindOperation(host, operation);
  } catch {
    // intentional-swallow: an unreadable lease creates an inert handle, even if the host recovers.
    bound = undefined;
  }

  function take(action: DispatchPermit["action"], unexpected: never[]) {
    const lease = bound;
    bound = undefined;
    if (!lease || unexpected.length || lease.action !== action || !lease.fresh()) return undefined;
    return lease;
  }

  return {
    async dispatch(...unexpected: never[]): Promise<Outcome> {
      let voted = false;
      let callbacks = 0;
      let closed = false;
      try {
        const admission = take("dispatch", unexpected);
        if (!admission) return UNAVAILABLE;
        const { attempt, input, receiver } = admission;
        // Count a second entry even if the transaction wrapper catches its error
        // and subsequently returns the first vote. Recheck after every wait.
        const fresh = () => admission.fresh() && callbacks === 1;
        const winner = Object.freeze({});
        const result = await writer.transaction(async (tx) => {
          callbacks++;
          requireMatch(!closed && fresh());
          const locked = await writer.lock(tx);
          requireMatch(isDeepStrictEqual(locked, attempt) && !closed && fresh());
          const inserted = await archive.insert(tx, structuredClone(attempt));
          requireMatch(inserted === true && !closed && fresh());
          const linked = await writer.link(tx, structuredClone(attempt));
          requireMatch(isDeepStrictEqual(linked, deliveryLink(attempt)) && !closed && fresh());
          voted = true;
          return winner;
        });
        closed = true;
        if (!voted || result !== winner || !fresh()) return UNCERTAIN;
        const stored = await committed(writer, archive, { ...admission, fresh });
        if (stored?.evidence.state !== RESERVED || !fresh()) return UNCERTAIN;
        // Consume synchronously. No code outside this activation can call this write.
        const reply = accepted.safeParse(await receiver.call("turn/start", input));
        if (!reply.success || !fresh()) return UNCERTAIN;
        const changed = await archive.advance(
          stored,
          { state: ACCEPTED, turnId: reply.data.turn.id },
          fresh
        );
        return changed && fresh() ? ACCEPTED : UNCERTAIN;
      } catch {
        // intentional-swallow: a private exception may contain the message. Never replay a vote.
        return voted ? UNCERTAIN : UNAVAILABLE;
      } finally {
        closed = true;
      }
    },

    async reconcile(...unexpected: never[]): Promise<Outcome> {
      try {
        const admission = take("reconcile", unexpected);
        if (!admission) return UNAVAILABLE;
        const saved = await committed(writer, archive, admission);
        if (!saved) return UNAVAILABLE;
        return await reconcile(admission, archive, saved);
      } catch {
        // intentional-swallow: no observation is positive evidence when the read fails.
        return UNCERTAIN;
      }
    },
  };
}
