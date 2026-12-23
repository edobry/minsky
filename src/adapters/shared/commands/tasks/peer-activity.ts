/**
 * Who else is on a task (mt#6189): the open claims and started sessions of other actors,
 * with what they mean. `tasks.get` and `session.start` carry it in their answer.
 *
 * The sentences say what `user-preferences.mdc`, "Probe before claiming a shared resource",
 * says. Change them there first.
 */

import { conversationIdFromAgentId } from "@minsky/domain/agent-identity/format";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { listEvents } from "@minsky/domain/events/query";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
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
  "If another actor is here, do not recommend the same action: say which actor and what " +
  "evidence, and let the principal resolve who continues.";

export interface PeerActivity {
  note: string;
  claims: Array<{ actorId: string; lastRefreshedAt: string }>;
  sessions: Array<{ sessionId: string; actorId: string; startedAt: string }>;
}

/** The two records that are read. */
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

/** The same actor id, or the same conversation under two spellings of it. */
function isCaller(actorId: string, callerActorId: string): boolean {
  if (actorId === callerActorId) return true;
  const theirs = conversationIdFromAgentId(actorId);
  const mine = conversationIdFromAgentId(callerActorId);
  return theirs !== null && theirs.toLowerCase() === mine?.toLowerCase();
}

/**
 * The field for one task, or `undefined` where there is nothing to say: no other actor,
 * no known caller, or nothing to read. An event with no writer is not known to be anybody
 * else's, so it is left out. Never throws: a failed read must not cost the caller its answer.
 */
export async function peerActivityFor(input: {
  taskId: string;
  callerActorId: string | null;
  resolveSources: ResolvePeerSources;
  /** The session this very call started. */
  ownSessionId?: string;
}): Promise<PeerActivity | undefined> {
  const { taskId, callerActorId, resolveSources, ownSessionId } = input;
  if (!callerActorId) return undefined;
  try {
    const sources = await resolveSources();
    if (!sources) return undefined;
    const [allClaims, events] = await Promise.all([
      sources.claims(normalizeTaskSubjectId(taskId)),
      sources.startedSessions(taskId),
    ]);

    const claims = allClaims
      .filter((c) => !c.stale && !isCaller(c.actorId, callerActorId))
      .map((c) => ({ actorId: c.actorId, lastRefreshedAt: c.lastRefreshedAt }));

    const sessions = events.flatMap((event) => {
      const sessionId = String(event.payload["sessionId"] ?? "");
      if (!event.actor || isCaller(event.actor, callerActorId)) return [];
      if (ownSessionId && sessionId === ownSessionId) return [];
      return [{ sessionId, actorId: event.actor, startedAt: event.createdAt }];
    });

    if (claims.length === 0 && sessions.length === 0) return undefined;
    return { note: PEER_ACTIVITY_NOTE, claims, sessions };
  } catch (error) {
    log.warn("Could not read who else is on the task", {
      taskId,
      error: getLoggableErrorSummary(error),
    });
    return undefined;
  }
}
