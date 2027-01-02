import { sql, type SQL } from "drizzle-orm";
import { postgresSessions } from "../storage/schemas/session-schema";
import { SessionStatus, type SessionRecord } from "./types";

type InspectedWorkspace = Pick<
  SessionRecord,
  "sessionId" | "createdAt" | "repoUrl" | "status" | "agentId" | "lastActivityAt" | "prState"
>;

/**
 * Only the planning handoff needs the workspace table. Ordinary task operations
 * can run under logins that have no access to it. Keep this condition local to
 * the handoff, but apply it in the task UPDATE, never as a separate read.
 */
export class PlanningWorkspaceCondition {
  readonly observed: Readonly<InspectedWorkspace>;

  constructor(row: InspectedWorkspace) {
    const { sessionId, createdAt, repoUrl, status, agentId, lastActivityAt, prState } = row;
    this.observed = {
      sessionId,
      createdAt,
      repoUrl,
      status,
      agentId,
      lastActivityAt,
      prState: prState && structuredClone(prState),
    };
  }

  /** Lock the observed row and reject any competing binding for the same task. */
  predicate(taskId: string, projectId: string | null): SQL {
    const w = this.observed;
    if (w.status !== SessionStatus.CREATED && w.status !== SessionStatus.ACTIVE) return sql`false`;
    const s = postgresSessions;
    return sql`exists (select 1 from ${s}
      where ${s.taskId} = ${taskId}
        and ${s.sessionId} = ${w.sessionId}
        and ${s.createdAt} = ${w.createdAt}
        and ${s.repoUrl} = ${w.repoUrl}
        and ${s.status} = ${w.status}
        and ${s.projectId} is not distinct from ${projectId}
        and ${s.agentId} is not distinct from ${w.agentId ?? null}
        and ${s.lastActivityAt} is not distinct from ${w.lastActivityAt ?? null}
        and ${s.prBranch} is null
        and ${s.prApproved} is null
        and ${s.pullRequest} is null
        and ${s.prState} is not distinct from ${w.prState ? JSON.stringify(w.prState) : null}
      for update)
      and not exists (select 1 from ${s}
        where ${s.taskId} = ${taskId} and ${s.sessionId} <> ${w.sessionId})`;
  }
}
