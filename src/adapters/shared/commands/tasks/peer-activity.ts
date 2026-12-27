/**
 * Who else is on a task (mt#6189): the open claims of other actors and the sessions they
 * started that are still open, with what they mean. `tasks.get` and `session.start` carry it
 * in their answer.
 *
 * The sentences say what `user-preferences.mdc`, "Probe before claiming a shared resource",
 * says. Change them there first.
 */

import { conversationIdFromAgentId } from "@minsky/domain/agent-identity/format";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { listEvents } from "@minsky/domain/events/query";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { SessionStatus, type SessionRecord } from "@minsky/domain/session/types";
import { isTerminal } from "@minsky/domain/tasks/workflows";
import {
  buildPresenceClaimRepository,
  normalizeTaskSubjectId,
  PRESENCE_CLAIM_TTL_MS,
} from "@minsky/domain/presence/index";
import type { SystemEvent } from "@minsky/domain/storage/schemas/system-events-schema";
import { log } from "@minsky/shared/logger";

export const PEER_ACTIVITY_NOTE =
  "A session.started event you did not cause is positive evidence of another actor. " +
  "An open claim is a signal, not proof: it says when to look closer, never who holds the task. " +
  "An unfamiliar actorId may be your own. Confirm any hit with events_list (relatedTaskId), " +
  "session_list, the open pull requests and the recent commits. " +
  'If a probe returns "another actor is here", do not recommend the same action: surface which ' +
  "actor and what evidence to the principal, and let the principal resolve who continues.";

/** In place of a read that failed, so that it never looks like an empty result. */
export const PEER_ACTIVITY_UNREAD =
  'Peer activity could not be read: an empty result is not "nobody".';

/** `not-compared`: the writer's id names no conversation, so it may be the caller's own. */
type Comparison = { relation?: "not-compared" };

export interface PeerActivity {
  /** Present where there is somebody to act on. */
  note?: string;
  /** Present where a read failed. */
  unread?: string;
  claims: Array<{ actorId: string; lastRefreshedAt: string } & Comparison>;
  sessions: Array<{ sessionId: string; actorId: string; startedAt: string } & Comparison>;
}

/** The two records of activity that are read. */
export interface PeerSources {
  /** Claims on the presence key of a task (`mt101`), each marked stale or not. */
  claims: (
    subjectId: string
  ) => Promise<Array<{ actorId: string; lastRefreshedAt: string; stale: boolean }>>;
  /** `session.started` events of a task, under its id as the events write it (`mt#101`). */
  startedSessions: (taskId: string) => Promise<SystemEvent[]>;
}

/** `null` where there is no database to read. */
export type ResolvePeerSources = () => Promise<PeerSources | null>;

/** The session records of the task: a session with none, or a finished one, holds nothing. */
export type ReadSessionRecords = (
  taskId: string
) => Promise<Array<Pick<SessionRecord, "sessionId" | "status" | "prState" | "pullRequest">>>;

export function peerSourcesFrom(getProvider: (() => unknown) | undefined): ResolvePeerSources {
  return async () => {
    const provider = getProvider?.() as SqlCapablePersistenceProvider | undefined;
    if (!provider?.getDatabaseConnection) return null;
    const db = await provider.getDatabaseConnection();
    const repo = db ? buildPresenceClaimRepository(db) : null;
    if (!db || !repo) return null;
    return {
      claims: (subjectId) => repo.listClaims("task", subjectId, PRESENCE_CLAIM_TTL_MS),
      startedSessions: (taskId) =>
        listEvents(db, { eventType: "session.started", relatedTaskId: taskId }),
    };
  };
}

function isOpen(record: Awaited<ReturnType<ReadSessionRecords>>[number]): boolean {
  return (
    record.status !== SessionStatus.MERGED &&
    record.status !== SessionStatus.CLOSED &&
    !record.prState?.mergedAt &&
    record.pullRequest?.state !== "merged"
  );
}

/** The value of a read, or `undefined` after logging why it failed. */
function valueOf<T>(result: PromiseSettledResult<T>, taskId: string): T | undefined {
  if (result.status === "fulfilled") return result.value;
  log.warn("Could not read who else is on the task", {
    taskId,
    error: getLoggableErrorSummary(result.reason),
  });
  return undefined;
}

/**
 * The field for one task. `undefined` means nothing was asked: the caller's id names no
 * conversation, so its own rows cannot be told from anybody else's. Empty lists mean the
 * reads found nobody, and `unread` that one failed. An event with no writer is not known to
 * be anybody else's, so it is left out. Never throws: a failed read must not cost the caller
 * its answer.
 */
export async function peerActivityFor(input: {
  taskId: string;
  callerActorId: string | null;
  resolveSources: ResolvePeerSources;
  sessionRecords: ReadSessionRecords;
  /** A task that is DONE or CLOSED has no session that another actor is working in. */
  taskStatus?: string;
  /** The session this very call started. */
  ownSessionId?: string;
}): Promise<PeerActivity | undefined> {
  const { taskId, resolveSources, sessionRecords, taskStatus, ownSessionId } = input;
  const caller = conversationIdFromAgentId(input.callerActorId)?.toLowerCase();
  if (!caller) return undefined;

  const relate = (actorId: string): "caller" | Comparison => {
    const theirs = conversationIdFromAgentId(actorId)?.toLowerCase();
    if (!theirs) return { relation: "not-compared" };
    return theirs === caller ? "caller" : {};
  };

  const [sources] = await Promise.allSettled([resolveSources()]);
  const resolved = valueOf(sources, taskId);
  if (!resolved) return { unread: PEER_ACTIVITY_UNREAD, claims: [], sessions: [] };

  const finished = isTerminal(taskStatus);
  const [claimRead, eventRead, recordRead] = await Promise.allSettled([
    resolved.claims(normalizeTaskSubjectId(taskId)),
    finished ? [] : resolved.startedSessions(taskId),
    finished ? [] : sessionRecords(taskId),
  ]);
  const allClaims = valueOf(claimRead, taskId);
  const events = valueOf(eventRead, taskId);
  const records = valueOf(recordRead, taskId);

  const claims = (allClaims ?? []).flatMap((claim) => {
    const relation = relate(claim.actorId);
    if (claim.stale || relation === "caller") return [];
    return [{ actorId: claim.actorId, lastRefreshedAt: claim.lastRefreshedAt, ...relation }];
  });

  const open = new Set((records ?? []).filter(isOpen).map((record) => record.sessionId));
  const sessions = (events ?? []).flatMap((event) => {
    const sessionId = String(event.payload["sessionId"] ?? "");
    if (!event.actor || sessionId === ownSessionId || !open.has(sessionId)) return [];
    const relation = relate(event.actor);
    if (relation === "caller") return [];
    return [{ sessionId, actorId: event.actor, startedAt: event.createdAt, ...relation }];
  });

  const unread = !allClaims || !events || !records;
  return {
    ...((claims.length > 0 || sessions.length > 0) && { note: PEER_ACTIVITY_NOTE }),
    ...(unread && { unread: PEER_ACTIVITY_UNREAD }),
    claims,
    sessions,
  };
}
