import { sql, type SQL } from "drizzle-orm";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import type { FeedbackTask, Opening } from "./task-sizing-feedback";

interface Receipt {
  number: number;
  at: number;
  repo: string;
  headRepo: string;
  branch: string;
  head: string;
  action: string;
  merged: boolean;
  files: number | null;
}

export type FeedbackRow = Omit<FeedbackTask, "pulls"> & {
  project: string;
  repo: string;
  receipts: Receipt[];
  reviews: (Opening["reviews"][number] & { number: number })[];
  merged: number[];
  findings: { number: number; disposition: string | null }[];
};

type Query = (statement: SQL) => Promise<readonly FeedbackRow[]>;

/** One database snapshot. Select the FIRST recorded forecast per task before
 * applying the cohort limit. Only project and branch matched PR metadata is
 * returned, never webhook bodies, task prose or reviewer comments. */
function history(project: string) {
  return sql`
    WITH earliest AS (
      SELECT DISTINCT ON (t.id) t.id, t.status, p.slug, t.project_id, e.created_at AS ready,
        e.payload->'sizing' AS forecast
      FROM tasks t JOIN projects p ON p.id = t.project_id
      JOIN system_events e ON e.related_task_id = t.id
      WHERE t.project_id = ${project} AND e.event_type = 'task.status_changed'
        AND e.payload->>'newStatus' = 'READY' AND e.payload ? 'sizing'
      ORDER BY t.id, e.created_at, e.id
    ), cohort AS MATERIALIZED (
      SELECT *, replace(id,'mt#','task/mt-') AS branch FROM earliest
      ORDER BY ready DESC, id LIMIT ${DEFAULT_LIST_CAP + 1}
    ), window_start AS (
      -- A task can wait months before READY. Include any earlier workspace
      -- without scanning unrelated webhook bodies from its entire backlog age.
      SELECT least(min(c.ready), min(s.created_at)) AS since
      FROM cohort c LEFT JOIN system_events s
        ON s.related_task_id = c.id AND s.event_type = 'session.started'
    ), receipts AS MATERIALIZED (
      SELECT c.id, w.received_at, w.body->>'action' AS action,
        w.body#>>'{repository,full_name}' AS repo, w.body#>>'{pull_request,head,repo,full_name}' AS head_repo,
        w.body#>>'{pull_request,head,ref}' AS branch, w.body#>>'{pull_request,head,sha}' AS head,
        w.body#>'{pull_request,number}' AS number, w.body#>'{pull_request,changed_files}' AS files,
        w.body#>'{pull_request,merged}' AS merged,
        extract(epoch FROM (w.body#>>'{pull_request,created_at}')::timestamptz) * 1000 AS opened
      FROM reviewer_webhook_events w JOIN cohort c
        ON w.body#>>'{repository,full_name}' = c.slug
        AND w.body#>>'{pull_request,head,ref}' = c.branch
        AND w.body#>>'{pull_request,head,repo,full_name}' = c.slug
      WHERE w.event_type = 'pull_request' AND w.received_at >= (SELECT since FROM window_start)
        AND w.body->>'action' IN ('opened','synchronize','closed','reopened')
    )
    SELECT c.id AS "taskId", c.status, c.project_id AS project, c.slug AS repo,
      (extract(epoch FROM c.ready) * 1000)::double precision AS ready, c.forecast,
      EXISTS (SELECT 1 FROM system_events e WHERE e.related_task_id = c.id AND e.created_at < c.ready
        AND (e.event_type = 'changeset.created' OR e.event_type = 'pr.merged'
          OR (e.event_type = 'task.status_changed' AND e.payload->>'newStatus' IN ('IN-PROGRESS','IN-REVIEW','DONE')))) AS "priorWork",
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id',e.payload->>'sessionId','owner',l.agent_session_id,
        'started',extract(epoch FROM e.created_at)*1000) ORDER BY e.created_at)
        FROM system_events e LEFT JOIN minsky_session_links l
          ON l.minsky_session_id = e.payload->>'sessionId' AND l.link_type = 'session_creator'
        WHERE e.related_task_id = c.id AND e.event_type = 'session.started'), '[]') AS workspaces,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'agent',i.agent_session_id,'parent',i.parent_agent_session_id,'workspace',i.subagent_session_id,
        'started',extract(epoch FROM i.started_at)*1000,'ended',extract(epoch FROM i.ended_at)*1000)
        ORDER BY i.started_at)
        FROM subagent_invocations i WHERE i.task_id = c.id AND i.agent_type = 'implementer'), '[]') AS launches,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('repo',r.repo,'headRepo',r.head_repo,
        'branch',r.branch,'head',r.head,'number',r.number,'action',r.action,
        'files',r.files,'at',r.opened,'merged',r.merged) ORDER BY r.received_at)
        FROM receipts r WHERE r.id=c.id), '[]') AS receipts,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('number',m.pr_number,'head',m.head_sha,
        'at',extract(epoch FROM m.created_at)*1000,'iteration',m.iteration_index,
        'verdict',m.verdict,'blockers',m.new_blocker_count) ORDER BY m.created_at, m.id)
        FROM reviewer_convergence_metrics m
        WHERE m.pr_owner=split_part(c.slug,'/',1) AND m.pr_repo=split_part(c.slug,'/',2)
          AND m.pr_number IN (SELECT (r.number::text)::int FROM receipts r WHERE r.id=c.id AND r.action='opened')), '[]') AS reviews,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('number',f.pr_number,'disposition',f.disposition) ORDER BY f.created_at,f.id)
        FROM reviewer_findings f
        WHERE f.pr_owner=split_part(c.slug,'/',1) AND f.pr_repo=split_part(c.slug,'/',2) AND f.severity='BLOCKING'
          AND f.pr_number IN (SELECT (r.number::text)::int FROM receipts r WHERE r.id=c.id AND r.action='opened')), '[]') AS findings,
      COALESCE((SELECT jsonb_agg(e.payload->'prNumber') FROM system_events e
        WHERE e.related_task_id=c.id AND e.event_type='pr.merged' AND e.created_at >= c.ready), '[]') AS merged
    FROM cohort c ORDER BY c.ready DESC, c.id
  `;
}

function prEvidence(row: FeedbackRow) {
  // A synchronize or close can prove the PR already existed at READY, even
  // without an opening delivery. Only the opening delivery can prove its scope.
  let priorWork = row.priorWork;
  const pulls = new Map<number, Opening>();
  const branch = row.taskId.replace("mt#", "task/mt-");
  for (const receipt of row.receipts) {
    const { number, head, files, action, at } = receipt;
    if (
      receipt.repo !== row.repo ||
      receipt.headRepo !== row.repo ||
      receipt.branch !== branch ||
      !Number.isSafeInteger(number) ||
      !Number.isFinite(at) ||
      !head
    )
      continue;
    if (at < row.ready) priorWork = true;
    if (action === "opened" && !pulls.has(number)) {
      const merged = row.merged.includes(number);
      pulls.set(number, {
        number,
        at,
        head,
        files: files !== null && Number.isSafeInteger(files) && files >= 0 ? files : null,
        blockers: row.findings.filter((f) => f.number === number).map((f) => f.disposition),
        closed: merged,
        merged,
        revisions: [],
        reviews: row.reviews.filter((r) => r.number === number),
      });
    }
  }
  for (const receipt of row.receipts) {
    const pr = pulls.get(receipt.number);
    if (
      !pr ||
      receipt.repo !== row.repo ||
      receipt.headRepo !== row.repo ||
      receipt.branch !== branch
    )
      continue;
    if (receipt.action === "synchronize" && receipt.head) pr.revisions.push(receipt.head);
    if (receipt.action === "closed") {
      pr.closed = true;
      pr.merged ||= receipt.merged === true;
    }
    if (receipt.action === "reopened" && !pr.merged) pr.closed = false;
  }
  return { priorWork, pulls: [...pulls.values()] };
}

export async function readFeedbackTasks(project: string, query: Query) {
  const rows = (await query(history(project))).filter((row) => row.project === project);
  const tasks: FeedbackTask[] = rows.slice(0, DEFAULT_LIST_CAP).map((row) => ({
    taskId: row.taskId,
    status: row.status,
    ready: row.ready,
    forecast: row.forecast,
    launches: row.launches,
    workspaces: row.workspaces,
    ...prEvidence(row),
  }));
  return { tasks, truncated: rows.length > DEFAULT_LIST_CAP };
}
