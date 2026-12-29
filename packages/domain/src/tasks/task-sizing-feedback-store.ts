import { sql, type SQL } from "drizzle-orm";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import type { FeedbackTask, Opening } from "./task-sizing-feedback";

// In this project's archive one PR had up to 62 blockers, a task up to 19
// deliveries, 18 reviews and 5 implementers. Fetch one extra to detect overflow.
export const EVIDENCE_CAP = 64;
// 16,047 webhook envelopes arrived over five days in the project archive,
// 9,026 over the most recent 501 implementation tasks. Bound the index scan
// itself before inspecting event type, signatures or any JSON bodies.
const ARCHIVE_CAP = 16_384;

interface Receipt {
  delivery?: string;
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

/** Both readers supply a bounded cohort keyed by project, branch and start.
 * Build the archive join only once per query, before any per-task projections. */
export function sizingEvidence(start: "creation" | "forecast", archiveCap = ARCHIVE_CAP) {
  // For history c.ready is creation. For a forecast, earlier workspace and
  // launch evidence is essential to detect work that predates the forecast.
  const fromCreation = start === "creation";
  const windowStart = fromCreation
    ? sql`SELECT id, ready AS since FROM cohort`
    : sql`SELECT c.id, least(c.ready, min(s.created_at)) AS since
      FROM cohort c LEFT JOIN system_events s
        ON s.related_task_id = c.id AND s.event_type = 'session.started'
      GROUP BY c.id, c.ready`;
  const cutoff = fromCreation ? sql`AND received_at <= (SELECT max(observed) FROM cohort)` : sql``;
  const receipts = sql`window_start AS MATERIALIZED (
      ${windowStart}
    ), archive AS MATERIALIZED (
      -- Fetch only timestamps from the received_at index to find the budget
      -- boundary. Exclude all ties there instead of taking an arbitrary subset.
      SELECT received_at AS cutoff FROM reviewer_webhook_events
      WHERE received_at >= (SELECT min(since) FROM window_start)
        ${cutoff}
      ORDER BY received_at DESC OFFSET ${archiveCap} LIMIT 1
    ), envelopes AS MATERIALIZED (
      SELECT received_at, delivery_id, event_type, outcome, body
      FROM reviewer_webhook_events
      WHERE received_at >= (SELECT min(since) FROM window_start)
        ${cutoff}
        AND received_at > coalesce((SELECT cutoff FROM archive), '-infinity'::timestamptz)
      LIMIT ${archiveCap}
    ), branches AS MATERIALIZED (
      -- Extract the join key once per authenticated pull event. A nested
      -- loop must not decompress the entire webhook for every cohort task.
      SELECT received_at, delivery_id, body, body#>>'{pull_request,head,ref}' AS branch
      FROM envelopes WHERE event_type='pull_request' AND outcome <> 'failed_at_signature'
    ), matched AS MATERIALIZED (
      SELECT c.id,c.slug,c.ready,w.* FROM branches w JOIN cohort c ON w.branch = c.branch
    ), raw_receipts AS MATERIALIZED (
      SELECT w.id, w.ready, w.received_at, w.delivery_id AS delivery, w.body->>'action' AS action,
        (w.body#>>'{pull_request,updated_at}')::timestamptz AS changed,
        w.body#>>'{repository,full_name}' AS repo, w.body#>>'{pull_request,head,repo,full_name}' AS head_repo,
        w.branch, w.body#>>'{pull_request,head,sha}' AS head,
        (w.body#>>'{pull_request,number}')::int AS number, w.body#>'{pull_request,changed_files}' AS files,
        w.body#>'{pull_request,merged}' AS merged,
        (w.body#>>'{pull_request,merged_at}')::timestamptz AS merged_at,
        extract(epoch FROM (w.body#>>'{pull_request,created_at}')::timestamptz) * 1000 AS opened
      FROM matched w
      WHERE w.body#>>'{repository,full_name}' = w.slug
        AND w.body#>>'{pull_request,head,repo,full_name}' = w.slug
        AND w.body->>'action' IN ('opened','synchronize','closed','reopened')
    ), receipts AS MATERIALIZED (
      -- The webhook store enforces unique delivery IDs. Collapse repeated
      -- payloads under new IDs as well, retaining the original event order.
      SELECT DISTINCT ON (id, number, action, head, changed) * FROM raw_receipts
      ${
        fromCreation
          ? sql`WHERE opened >= extract(epoch FROM ready)*1000
        AND coalesce(changed, received_at) >= ready`
          : sql``
      }
      ORDER BY id, number, action, head, changed, received_at, delivery
    )`;
  return { receipts, workers: workerEvidenceColumns(fromCreation) };
}

function workerEvidenceColumns(fromCreation: boolean) {
  const limit = EVIDENCE_CAP + 1;
  return sql`to_jsonb(ARRAY(SELECT jsonb_build_object(
        'id',e.payload->>'sessionId','owner',l.agent_session_id,
        'started',extract(epoch FROM e.created_at)*1000)
        FROM system_events e LEFT JOIN minsky_session_links l
          ON l.minsky_session_id = e.payload->>'sessionId' AND l.link_type = 'session_creator'
        WHERE e.related_task_id = c.id AND e.event_type = 'session.started'
        ${fromCreation ? sql`AND e.created_at BETWEEN c.ready AND c.through` : sql``}
        ORDER BY e.created_at, e.id LIMIT ${limit})) AS workspaces,
      to_jsonb(ARRAY(SELECT jsonb_build_object(
        'agent',a.agent,'parent',a.parent,'workspace',a.workspace,'spawnTool',a.tool,
        'started',extract(epoch FROM a.started)*1000,'ended',extract(epoch FROM a.ended)*1000)
        FROM (
          SELECT i.agent_session_id AS agent, i.parent_agent_session_id AS parent,
            i.subagent_session_id AS workspace, NULL::text AS tool, i.started_at AS started,
            i.ended_at AS ended, i.id::text AS tie
          FROM subagent_invocations i WHERE i.task_id=c.id AND i.agent_type='implementer'
          ${fromCreation ? sql`AND i.started_at BETWEEN c.ready AND c.through` : sql``}
          UNION ALL
          -- The stop hook can only see the caller's working directory. Independently
          -- resolve the dispatch via the workspace in the prompt, then require the
          -- same native tool, child, actual tool use and completion on the local host.
          SELECT DISTINCT substring(s.child_agent_session_id FROM 7),s.parent_agent_session_id,
            l.minsky_session_id,s.parent_tool_use_id,s.spawned_at,receipt.ended_at,
            s.child_agent_session_id
          FROM system_events e JOIN minsky_session_links l
            ON l.minsky_session_id=e.payload->>'sessionId' AND l.link_type='subagent_spawn'
          JOIN agent_spawns s ON s.child_agent_session_id=l.agent_session_id
          JOIN minsky_session_links creator ON creator.minsky_session_id=l.minsky_session_id
            AND creator.link_type='session_creator' AND creator.agent_session_id=s.parent_agent_session_id
          LEFT JOIN subagent_invocations receipt
            ON receipt.parent_agent_session_id=s.parent_agent_session_id
            AND receipt.parent_tool_use_id=s.parent_tool_use_id
            AND receipt.agent_session_id=substring(s.child_agent_session_id FROM 7)
            AND receipt.task_id='unknown'
          WHERE e.related_task_id=c.id AND e.event_type='session.started'
            AND s.agent_kind='implementer' AND s.child_agent_session_id ~ '^agent-[a-f0-9]{1,64}$'
            AND s.parent_tool_use_id IS NOT NULL AND s.spawned_at>=e.created_at
            ${fromCreation ? sql`AND e.created_at>=c.ready AND s.spawned_at<=c.through` : sql``}
            AND NOT EXISTS (SELECT 1 FROM minsky_session_links other
              WHERE other.agent_session_id=l.agent_session_id AND other.link_type='subagent_spawn'
                AND other.minsky_session_id<>l.minsky_session_id)
            AND NOT EXISTS (SELECT 1 FROM subagent_invocations known
              WHERE known.parent_agent_session_id=s.parent_agent_session_id
                AND (known.parent_tool_use_id=s.parent_tool_use_id
                  OR known.agent_session_id=substring(s.child_agent_session_id FROM 7))
                AND (known.task_id IS DISTINCT FROM 'unknown'
                  OR (known.subagent_session_id IS NOT NULL
                    AND known.subagent_session_id<>l.minsky_session_id)
                  OR (known.agent_session_id IS NOT NULL
                    AND known.agent_session_id<>substring(s.child_agent_session_id FROM 7))))
        ) a ORDER BY a.started,a.tie LIMIT ${limit})) AS launches`;
}

/** One database snapshot. Select the FIRST recorded forecast per task before
 * applying the cohort limit. Only project and branch matched PR metadata is
 * returned, never webhook bodies, task prose or reviewer comments. */
function history(project: string) {
  const evidence = sizingEvidence("forecast");
  const limit = EVIDENCE_CAP + 1;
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
    ), ${evidence.receipts}, first_pr AS (
      SELECT DISTINCT ON (id) id, number FROM receipts WHERE action = 'opened'
      ORDER BY id, opened, number
    )
    SELECT c.id AS "taskId", c.status, c.project_id AS project, c.slug AS repo,
      (extract(epoch FROM c.ready) * 1000)::double precision AS ready, c.forecast,
      EXISTS (SELECT 1 FROM archive a WHERE a.cutoff >= ws.since) AS incomplete,
      (EXISTS (SELECT 1 FROM receipts r WHERE r.id=c.id AND r.opened < extract(epoch FROM c.ready)*1000)
      OR EXISTS (SELECT 1 FROM system_events e WHERE e.related_task_id = c.id AND e.created_at < c.ready
        AND (e.event_type = 'changeset.created' OR e.event_type = 'pr.merged'
          OR (e.event_type = 'task.status_changed' AND e.payload->>'newStatus' IN ('IN-PROGRESS','IN-REVIEW','DONE'))))) AS "priorWork",
      ${evidence.workers},
      to_jsonb(ARRAY(SELECT jsonb_build_object('repo',r.repo,'headRepo',r.head_repo,
        'branch',r.branch,'head',r.head,'number',r.number,'action',r.action,'delivery',r.delivery,
        'files',r.files,'at',r.opened,'merged',r.merged)
        FROM receipts r WHERE r.id=c.id AND r.number=pr.number
        ORDER BY r.changed, r.received_at, r.delivery LIMIT ${limit})) AS receipts,
      to_jsonb(ARRAY(SELECT jsonb_build_object('number',m.pr_number,'head',m.head_sha,
        'at',extract(epoch FROM m.created_at)*1000,'iteration',m.iteration_index,
        'verdict',m.verdict,'blockers',m.new_blocker_count)
        FROM reviewer_convergence_metrics m
        WHERE m.pr_owner=split_part(c.slug,'/',1) AND m.pr_repo=split_part(c.slug,'/',2)
          AND m.pr_number=pr.number ORDER BY m.created_at, m.id LIMIT ${limit})) AS reviews,
      to_jsonb(ARRAY(SELECT jsonb_build_object('number',f.pr_number,'disposition',f.disposition)
        FROM reviewer_findings f
        WHERE f.pr_owner=split_part(c.slug,'/',1) AND f.pr_repo=split_part(c.slug,'/',2) AND f.severity='BLOCKING'
          AND f.pr_number=pr.number ORDER BY f.created_at,f.id LIMIT ${limit})) AS findings,
      to_jsonb(ARRAY(SELECT DISTINCT pr.number FROM system_events e
        WHERE e.related_task_id=c.id AND e.event_type='pr.merged' AND e.created_at >= c.ready
          AND e.payload->'prNumber'=to_jsonb(pr.number) LIMIT 1)) AS merged
    FROM cohort c JOIN window_start ws ON ws.id=c.id LEFT JOIN first_pr pr ON pr.id=c.id ORDER BY c.ready DESC, c.id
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
  const seen = new Set<string>();
  for (const receipt of row.receipts) {
    if (receipt.delivery) {
      if (seen.has(receipt.delivery)) continue;
      seen.add(receipt.delivery);
    }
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
  const tasks = rows.slice(0, DEFAULT_LIST_CAP).map((row): FeedbackTask => {
    const { taskId, status, ready, forecast, launches, workspaces } = row;
    const base = { taskId, status, ready, forecast };
    const evidence = [launches, workspaces, row.receipts, row.reviews, row.findings, row.merged];
    if (row.incomplete || evidence.some((records) => records.length > EVIDENCE_CAP)) {
      return { ...base, incomplete: true, launches: [], workspaces: [], pulls: [] };
    }
    return { ...base, launches, workspaces, ...prEvidence(row) };
  });
  return { tasks, truncated: rows.length > DEFAULT_LIST_CAP || tasks.some((t) => t.incomplete) };
}
