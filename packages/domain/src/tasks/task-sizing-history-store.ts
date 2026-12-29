import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import { EVIDENCE_CAP, sizingEvidence } from "./task-sizing-feedback-store";
import { historyEvidence } from "./task-sizing-timeline";
import type { HistoryRow, HistoryWindow } from "./task-sizing-history";

// The archive held 27,265 envelopes at the first full historical replay.
// Only this explicit request gets the longer lookback. Regular sizing reads
// retain the shorter limit and neither consults an unbounded webhook stream.
const HISTORY_ARCHIVE_CAP = 32_768;
const date = z.iso.date();
type Query = (statement: SQL) => Promise<readonly HistoryRow[]>;

function historyQuery(project: string, { since, until }: HistoryWindow, measuredAt: number) {
  const observed = sql`to_timestamp(${measuredAt}::double precision/1000)`;
  const evidence = sizingEvidence("creation", HISTORY_ARCHIVE_CAP);
  const limit = EVIDENCE_CAP + 1;
  return sql`
    WITH cohort AS MATERIALIZED (
      SELECT t.id,t.status,t.project_id,p.slug,t.created_at AS ready,${observed} AS observed,
        replace(t.id,'mt#','task/mt-') AS branch
      FROM tasks t JOIN projects p ON t.project_id=p.id
      WHERE t.project_id=${project} AND t.kind='implementation' AND t.created_at <= ${observed}
        ${since ? sql`AND t.created_at >= ${`${since}T00:00:00Z`}::timestamptz` : sql``}
        ${until ? sql`AND t.created_at < ${`${until}T00:00:00Z`}::timestamptz` : sql``}
      ORDER BY t.created_at DESC,t.id LIMIT ${DEFAULT_LIST_CAP + 1}
    ), ${evidence.receipts},
    lifecycle AS MATERIALIZED (
      SELECT c.id,e.id AS event_id,e.event_type,e.created_at,e.related_session_id,
        e.payload->>'newStatus' AS status,
        CASE WHEN e.event_type IN ('changeset.created','pr.merged')
          AND jsonb_typeof(e.payload->'prNumber')='number' THEN (e.payload->>'prNumber')::int END AS number,
        e.payload->'sizing' AS forecast,e.payload->'sizingComparison' AS comparison
      FROM cohort c JOIN system_events e ON e.related_task_id=c.id
      WHERE e.created_at BETWEEN c.ready AND c.observed
        AND e.event_type IN ('task.status_changed','changeset.created','pr.merged')
    ), merge_candidates AS (
      -- Choose the host time for each PR before choosing the first merged
      -- PR. A later activity timestamp on its delivery cannot move that time.
      SELECT r.id,r.number,r.merged_at AS at,r.opened,'webhook' AS source
      FROM receipts r JOIN cohort c ON c.id=r.id
      WHERE r.number>0 AND r.merged_at <= c.observed
        AND extract(epoch FROM r.merged_at)*1000 >= r.opened
      UNION ALL
      SELECT id,number,created_at,NULL,'project-event'
      FROM lifecycle WHERE event_type='pr.merged' AND number>0
    ), per_pr AS (
      SELECT DISTINCT ON (id,number) * FROM merge_candidates
      ORDER BY id,number,(source='webhook') DESC,at,opened
    ), first_merge AS (
      SELECT DISTINCT ON (id) * FROM per_pr ORDER BY id,at,number
    ), bounded AS MATERIALIZED (
      SELECT c.*, coalesce(m.at,c.observed) AS through,
        CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
          'at',extract(epoch FROM m.at)*1000,'number',m.number,
          'openedAt',m.opened,'source',m.source) END AS accepted
      FROM cohort c LEFT JOIN first_merge m ON m.id=c.id
    ), task_events AS MATERIALIZED (
      SELECT e.* FROM lifecycle e JOIN bounded c ON e.id=c.id AND e.created_at<=c.through
    ), openings AS MATERIALIZED (
      -- Even if the action was later, the receipt establishes this PR existed.
      -- Never take a file count or a commit from this projection.
      SELECT r.id,r.number,min(r.opened) AS opened FROM receipts r JOIN bounded c ON r.id=c.id
      WHERE r.number>0 AND r.opened<=extract(epoch FROM c.through)*1000
      GROUP BY r.id,r.number
    ), actions AS MATERIALIZED (
      SELECT r.* FROM receipts r JOIN bounded c ON r.id=c.id
      WHERE r.opened<=extract(epoch FROM c.through)*1000
        AND coalesce(r.changed,r.received_at)<=c.through
    ), snapshots AS (
      SELECT DISTINCT ON (id) id,created_at,forecast,comparison FROM task_events
      WHERE event_type='task.status_changed' AND status='READY' AND forecast IS NOT NULL
      ORDER BY id,created_at,event_id
    ), links AS MATERIALIZED (
      SELECT id,number FROM openings
      UNION SELECT id,number FROM task_events WHERE number>0
      UNION SELECT id,number FROM first_merge
    ), authors AS MATERIALIZED (
      -- Locate a local archive even when no creation link survived. Never
      -- project a PR author as a workspace start, a dispatch or a worker.
      SELECT DISTINCT e.id,e.related_session_id AS workspace,l.agent_session_id AS owner
      FROM task_events e JOIN minsky_session_links l
        ON l.minsky_session_id=e.related_session_id AND l.link_type='pr_author'
      WHERE e.event_type='changeset.created' AND e.number>0
    ), decisions AS MATERIALIZED (
      SELECT l.id,l.number,m.head_sha,m.created_at,m.iteration_index,m.verdict,m.new_blocker_count
      FROM links l JOIN bounded c ON c.id=l.id JOIN reviewer_convergence_metrics m
        ON m.pr_number=l.number AND m.pr_owner=split_part(c.slug,'/',1)
        AND m.pr_repo=split_part(c.slug,'/',2) AND m.created_at BETWEEN c.ready AND c.through
    )
    SELECT c.id AS "taskId",c.status,c.project_id AS project,c.accepted AS "merge",
      (extract(epoch FROM c.ready)*1000)::double precision AS created,
      (extract(epoch FROM s.created_at)*1000)::double precision AS recorded,s.forecast,s.comparison,
      EXISTS(SELECT 1 FROM archive a WHERE a.cutoff>=ws.since) AS incomplete,
      ${evidence.workers},
      to_jsonb(ARRAY(SELECT jsonb_build_object('id',a.workspace,'owner',a.owner)
        FROM authors a WHERE a.id=c.id ORDER BY a.workspace,a.owner LIMIT ${limit})) AS "directAuthors",
      to_jsonb(ARRAY(SELECT jsonb_build_object('number',o.number,'at',o.opened)
        FROM openings o WHERE o.id=c.id ORDER BY o.opened,o.number LIMIT ${limit})) AS openings,
      to_jsonb(ARRAY(SELECT jsonb_strip_nulls(jsonb_build_object(
        'at',extract(epoch FROM e.created_at)*1000,'status',e.status,
        'mergedPr',CASE WHEN e.event_type='pr.merged' THEN e.number END,
        'createdPr',CASE WHEN e.event_type='changeset.created' THEN e.number END))
        FROM task_events e WHERE e.id=c.id ORDER BY e.created_at,e.event_id LIMIT ${limit})) AS events,
      to_jsonb(ARRAY(SELECT jsonb_build_object(
        'number',r.number,'at',r.opened,'changed',extract(epoch FROM coalesce(r.changed,r.received_at))*1000,
        'delivery',r.delivery,'action',r.action,'head',r.head,'files',r.files,'mergedAt',extract(epoch FROM r.merged_at)*1000)
        FROM actions r WHERE r.id=c.id ORDER BY r.changed,r.received_at,r.delivery LIMIT ${limit})) AS receipts,
      to_jsonb(ARRAY(SELECT jsonb_build_object(
        'number',m.number,'head',m.head_sha,'at',extract(epoch FROM m.created_at)*1000,
        'iteration',m.iteration_index,'verdict',m.verdict,'blockers',m.new_blocker_count)
        FROM decisions m WHERE m.id=c.id ORDER BY m.created_at,m.number,m.iteration_index LIMIT ${limit})) AS reviews
    FROM bounded c JOIN window_start ws ON ws.id=c.id LEFT JOIN snapshots s ON c.id=s.id
    ORDER BY c.ready DESC,c.id
  `;
}

export async function readHistoryTasks(
  project: string,
  window: HistoryWindow,
  query: Query,
  nowMs: number = Date.now()
) {
  const { since, until } = window;
  const first = since === undefined ? -Infinity : Date.parse(date.parse(since));
  const end = until === undefined ? Infinity : Date.parse(date.parse(until));
  if (first >= end) throw new Error("Invalid creation date range");
  const data = (await query(historyQuery(project, window, nowMs))).filter(
    (r) => r.project === project && r.created >= first && r.created < end && r.created <= nowMs
  );
  const rows = data.slice(0, DEFAULT_LIST_CAP).map((input): HistoryRow => {
    const r = historyEvidence(input, nowMs);
    if (
      r.incomplete ||
      [
        r.workspaces,
        r.directAuthors ?? [],
        r.launches,
        r.openings ?? [],
        r.receipts,
        r.events,
        r.reviews,
      ].some((a) => a.length > EVIDENCE_CAP)
    ) {
      // Keep the independently selected merge. Withhold every partial series.
      return {
        ...r,
        incomplete: true,
        workspaces: [],
        directAuthors: [],
        launches: [],
        openings: [],
        receipts: [],
        events: [],
        reviews: [],
      };
    }
    return r;
  });
  return { rows, truncated: data.length > DEFAULT_LIST_CAP || rows.some((r) => r.incomplete) };
}
