import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import { EVIDENCE_CAP, sizingEvidence } from "./task-sizing-feedback-store";
import { fromTaskCreation } from "./task-sizing-timeline";
import type { HistoryRow, HistoryWindow } from "./task-sizing-history";

// The archive held 27,265 envelopes at the first full historical replay.
// Only this explicit request gets the longer lookback. Regular sizing reads
// retain the shorter limit and neither consults an unbounded webhook stream.
const HISTORY_ARCHIVE_CAP = 32_768;
const date = z.iso.date();
type Query = (statement: SQL) => Promise<readonly HistoryRow[]>;

function historyQuery(project: string, { since, until }: HistoryWindow) {
  const evidence = sizingEvidence("creation", HISTORY_ARCHIVE_CAP);
  const limit = EVIDENCE_CAP + 1;
  return sql`
    WITH cohort AS MATERIALIZED (
      SELECT t.id,t.status,t.project_id,p.slug,t.created_at AS ready,
        replace(t.id,'mt#','task/mt-') AS branch
      FROM tasks t JOIN projects p ON t.project_id=p.id
      WHERE t.project_id=${project} AND t.kind='implementation' AND t.created_at IS NOT NULL
        ${since ? sql`AND t.created_at >= ${`${since}T00:00:00Z`}::timestamptz` : sql``}
        ${until ? sql`AND t.created_at < ${`${until}T00:00:00Z`}::timestamptz` : sql``}
      ORDER BY t.created_at DESC,t.id LIMIT ${DEFAULT_LIST_CAP + 1}
    ), ${evidence.receipts},
    lifecycle AS MATERIALIZED (
      SELECT c.id,e.id AS event_id,e.event_type,e.created_at,
        e.payload->>'newStatus' AS status,
        CASE WHEN e.event_type IN ('changeset.created','pr.merged')
          AND jsonb_typeof(e.payload->'prNumber')='number' THEN (e.payload->>'prNumber')::int END AS number,
        e.payload->'sizing' AS forecast,e.payload->'sizingComparison' AS comparison
      FROM cohort c JOIN system_events e ON e.related_task_id=c.id
      WHERE e.created_at >= c.ready
        AND e.event_type IN ('task.status_changed','changeset.created','pr.merged')
    ), snapshots AS (
      SELECT DISTINCT ON (id) id,created_at,forecast,comparison FROM lifecycle
      WHERE event_type='task.status_changed' AND status='READY' AND forecast IS NOT NULL
      ORDER BY id,created_at,event_id
    ), links AS MATERIALIZED (
      SELECT id,number FROM receipts
      UNION SELECT id,number FROM lifecycle WHERE number>0
    ), decisions AS MATERIALIZED (
      SELECT l.id,l.number,m.head_sha,m.created_at,m.iteration_index,m.verdict,m.new_blocker_count
      FROM links l JOIN cohort c ON c.id=l.id JOIN reviewer_convergence_metrics m
        ON m.pr_number=l.number AND m.pr_owner=split_part(c.slug,'/',1)
        AND m.pr_repo=split_part(c.slug,'/',2) AND m.created_at >= c.ready
    )
    SELECT c.id AS "taskId",c.status,c.project_id AS project,
      (extract(epoch FROM c.ready)*1000)::double precision AS created,
      (extract(epoch FROM s.created_at)*1000)::double precision AS recorded,s.forecast,s.comparison,
      EXISTS(SELECT 1 FROM archive a WHERE a.cutoff>=ws.since) AS incomplete,
      ${evidence.workers},
      to_jsonb(ARRAY(SELECT jsonb_strip_nulls(jsonb_build_object(
        'at',extract(epoch FROM e.created_at)*1000,'status',e.status,
        'mergedPr',CASE WHEN e.event_type='pr.merged' THEN e.number END,
        'createdPr',CASE WHEN e.event_type='changeset.created' THEN e.number END))
        FROM lifecycle e WHERE e.id=c.id ORDER BY e.created_at,e.event_id LIMIT ${limit})) AS events,
      to_jsonb(ARRAY(SELECT jsonb_build_object(
        'number',r.number,'at',r.opened,'changed',extract(epoch FROM coalesce(r.changed,r.received_at))*1000,
        'delivery',r.delivery,'action',r.action,'head',r.head,'files',r.files,'mergedAt',r.merged_at)
        FROM receipts r WHERE r.id=c.id ORDER BY r.changed,r.received_at,r.delivery LIMIT ${limit})) AS receipts,
      to_jsonb(ARRAY(SELECT jsonb_build_object(
        'number',m.number,'head',m.head_sha,'at',extract(epoch FROM m.created_at)*1000,
        'iteration',m.iteration_index,'verdict',m.verdict,'blockers',m.new_blocker_count)
        FROM decisions m WHERE m.id=c.id ORDER BY m.created_at,m.number,m.iteration_index LIMIT ${limit})) AS reviews
    FROM cohort c JOIN window_start ws ON ws.id=c.id LEFT JOIN snapshots s ON c.id=s.id
    ORDER BY c.ready DESC,c.id
  `;
}

export async function readHistoryTasks(project: string, window: HistoryWindow, query: Query) {
  const { since, until } = window;
  const first = since === undefined ? -Infinity : Date.parse(date.parse(since));
  const end = until === undefined ? Infinity : Date.parse(date.parse(until));
  if (first >= end) throw new Error("Invalid creation date range");
  const data = (await query(historyQuery(project, window))).filter(
    (r) => r.project === project && r.created >= first && r.created < end
  );
  const rows = data.slice(0, DEFAULT_LIST_CAP).map((input): HistoryRow => {
    const r = fromTaskCreation(input);
    if (
      r.incomplete ||
      [r.workspaces, r.launches, r.receipts, r.events, r.reviews].some(
        (a) => a.length > EVIDENCE_CAP
      )
    ) {
      // The surviving prefix could hide a merge. Count the task, withhold partial claims.
      return {
        ...r,
        incomplete: true,
        workspaces: [],
        launches: [],
        receipts: [],
        events: [],
        reviews: [],
      };
    }
    return r;
  });
  return { rows, truncated: data.length > DEFAULT_LIST_CAP || rows.some((r) => r.incomplete) };
}
