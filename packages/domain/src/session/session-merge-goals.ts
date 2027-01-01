import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows.ts";
import { MAIN_GOAL_TAG_PREFIX, mainGoalChat } from "../watch/standing-goals.ts";
import { GOAL_READ_MS } from "./session-merge-sync-report";

export async function readMergedGoals(
  db: Pick<PostgresJsDatabase, "transaction">,
  taskId: string,
  signal: AbortSignal
): Promise<string[]> {
  signal.throwIfAborted();
  return db.transaction(
    async (tx) => {
      signal.throwIfAborted();
      // Drizzle execute has no AbortSignal. Bound server work on this transaction only.
      await tx.execute(sql`select set_config('statement_timeout', ${String(GOAL_READ_MS)}, true)`);
      signal.throwIfAborted();
      return queryGoalsWithoutSteps(tx, taskId);
    },
    { accessMode: "read only" }
  );
}

/**
 * One snapshot includes the merged task itself even when it has no ancestors.
 * UNION deduplicates ids on the way up and (goal, id) pairs on the way down,
 * so cycles terminate and a shared descendant counts for each of its goals.
 */
async function queryGoalsWithoutSteps(
  db: Pick<PostgresJsDatabase, "execute">,
  taskId: string
): Promise<string[]> {
  const terminal = sql.join(
    TERMINAL_TASK_STATUS_VALUES.map((status) => sql`${status}`),
    sql`, `
  );
  const rows = await db.execute(sql`
    with recursive above(id) as (
      select id from tasks where id = ${taskId}
      union
      select r.to_task_id from task_relationships r join above a on r.from_task_id = a.id
      where r.type = 'parent'
    ), candidates as (
      select a.id, t.status, t.tags from above a left join tasks t on t.id = a.id
    ), below(goal, id) as (
      select c.id, r.from_task_id from candidates c join task_relationships r on r.to_task_id = c.id
      where r.type = 'parent' and c.status not in (${terminal})
        and c.tags like ${`%"${MAIN_GOAL_TAG_PREFIX}%`}
      union
      select b.goal, r.from_task_id from below b join task_relationships r on r.to_task_id = b.id
      where r.type = 'parent'
    ), totals as (
      select b.goal, count(*) - count(t.status) as missing,
        count(case when t.status not in (${terminal}) then 1 end) as remaining
      from below b left join tasks t on t.id = b.id group by b.goal
    )
    select c.*, totals.missing, totals.remaining, count(*) over () as expected
    from candidates c left join totals on totals.goal = c.id order by c.id
  `);

  const merged = rows.find((row) => row.id === taskId);
  if (merged?.status !== "DONE" || Number(merged.expected) !== rows.length) {
    throw new Error("Cannot confirm the merged task and its ancestors");
  }
  return rows.flatMap((row) => {
    if (!row.status || Number(row.missing) > 0) throw new Error("Incomplete task graph");
    if (row.remaining == null || Number(row.remaining) !== 0) return [];
    const tags: unknown = JSON.parse(String(row.tags));
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
      throw new Error("Unreadable goal tags");
    }
    return mainGoalChat(tags) ? [String(row.id)] : [];
  });
}
