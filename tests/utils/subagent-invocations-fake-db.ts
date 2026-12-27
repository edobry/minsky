/**
 * An in-memory stand-in for the `subagent_invocations` table, for tests of
 * `SubagentDispatchTracker` and of the hooks that write through it.
 *
 * It implements the part of the drizzle query builder the tracker uses: select, insert and
 * update, with WHERE support by rendering the condition through `PgDialect` and reading the
 * SQL back. Moved here from `src/mcp/subagent-dispatch-tracker.test.ts`, so a second
 * test file can run the real tracker.
 *
 * It enforces the primary key and the UNIQUE index on the launch pair, and rejects a write
 * that breaks either, as Postgres does.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { SubagentInvocationInput } from "../../src/mcp/subagent-dispatch-tracker";
import type { SubagentInvocationOutcome } from "@minsky/domain/storage/schemas/subagent-invocations-schema";
import { subagentInvocationsTable } from "@minsky/domain/storage/schemas/subagent-invocations-schema";

// ---------------------------------------------------------------------------
// Row type + ID counter
// ---------------------------------------------------------------------------

export interface FakeRow {
  id: string;
  taskId: string;
  sessionId: string | null;
  agentSessionId: string | null;
  parentSessionId: string | null;
  parentTaskId: string | null;
  subagentSessionId: string | null;
  parentAgentSessionId: string | null;
  parentToolUseId: string | null;
  agentType: string;
  suggestedModel: string | null;
  actualModel: string | null;
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number | null;
  toolUseCount: number | null;
  totalTokens: number | null;
  outcome: SubagentInvocationOutcome;
  errorSummary: string | null;
  summary: string | null;
  prUrl: string | null;
  lastCommitHash: string | null;
  handoffWritten: boolean | null;
  resumedFromInvocationId: string | null;
  attemptNumber: number;
}

let nextId = 1;

/** Start the generated row ids at 1 again, so a test's ids do not depend on earlier tests. */
export function resetFakeRowIds(): void {
  nextId = 1;
}

export function inputToRow(input: SubagentInvocationInput): FakeRow {
  return {
    id: input.id ?? `fake-id-${nextId++}`,
    taskId: input.taskId,
    sessionId: input.sessionId ?? null,
    agentSessionId: input.agentSessionId ?? null,
    parentSessionId: input.parentSessionId ?? null,
    parentTaskId: input.parentTaskId ?? null,
    subagentSessionId: input.subagentSessionId ?? null,
    parentAgentSessionId: input.parentAgentSessionId ?? null,
    parentToolUseId: input.parentToolUseId ?? null,
    agentType: input.agentType,
    suggestedModel: input.suggestedModel ?? null,
    actualModel: input.actualModel ?? null,
    startedAt:
      input.startedAt instanceof Date ? input.startedAt : new Date(input.startedAt ?? Date.now()),
    endedAt:
      input.endedAt instanceof Date
        ? input.endedAt
        : input.endedAt
          ? new Date(input.endedAt)
          : null,
    durationMs: input.durationMs ?? null,
    toolUseCount: input.toolUseCount ?? null,
    totalTokens: input.totalTokens ?? null,
    outcome: input.outcome,
    errorSummary: input.errorSummary ?? null,
    summary: input.summary ?? null,
    prUrl: input.prUrl ?? null,
    lastCommitHash: input.lastCommitHash ?? null,
    handoffWritten: input.handoffWritten ?? null,
    resumedFromInvocationId: input.resumedFromInvocationId ?? null,
    attemptNumber: input.attemptNumber ?? 1,
  };
}

// ---------------------------------------------------------------------------
// WHERE clause evaluator
//
// Uses PgDialect to render drizzle condition objects to SQL + params, then
// parses the rendered SQL to build JavaScript predicates.
//
// Column name → FakeRow field mapping
// ---------------------------------------------------------------------------

const COLUMN_TO_FIELD: Record<string, keyof FakeRow> = {
  id: "id",
  outcome: "outcome",
  started_at: "startedAt",
  ended_at: "endedAt",
  parent_session_id: "parentSessionId",
  subagent_session_id: "subagentSessionId",
  agent_type: "agentType",
  task_id: "taskId",
  session_id: "sessionId",
  actual_model: "actualModel",
  parent_agent_session_id: "parentAgentSessionId",
  parent_tool_use_id: "parentToolUseId",
};

const pgDialect = new PgDialect();

/**
 * Render a drizzle condition to `{ sql, params }` using PgDialect.
 * Wraps the condition in a dummy SELECT so the dialect can render it.
 */
export function renderCondition(condition: unknown): { sqlStr: string; params: unknown[] } {
  try {
    // Use drizzle's sql template to wrap the condition
    const rendered = pgDialect.sqlToQuery(
      sql`SELECT 1 WHERE ${condition as Parameters<typeof sql>[0]}`
    );
    return { sqlStr: rendered.sql, params: rendered.params };
  } catch {
    return { sqlStr: "", params: [] };
  }
}

/**
 * Parse a rendered SQL WHERE clause into a JavaScript predicate function.
 *
 * Supports patterns produced by the tracker:
 *   - `"col" = $N`                (eq)
 *   - `"col" >= $N`               (gte)
 *   - `"col" is not null`         (isNotNull)
 *   - `(cond1 and cond2)`         (and — compound)
 *
 * Column names in the SQL are fully qualified: `"table_name"."col_name"`.
 * The column extractor strips the table prefix.
 */
function buildPredicate(condition: unknown): (row: FakeRow) => boolean {
  if (!condition) {
    throw new Error("buildPredicate: condition is null/undefined — refusing permissive default");
  }

  const { sqlStr, params } = renderCondition(condition);
  if (!sqlStr) {
    throw new Error(
      "buildPredicate: PgDialect could not render condition — refusing permissive default"
    );
  }

  // Extract just the WHERE clause
  const whereIdx = sqlStr.toUpperCase().indexOf("WHERE");
  const whereClause = whereIdx >= 0 ? sqlStr.slice(whereIdx + 5).trim() : sqlStr;

  return parseWhere(whereClause, params);
}

function parseWhere(clause: string, params: unknown[]): (row: FakeRow) => boolean {
  clause = clause.trim();

  // Strip outer parentheses: `(expr)` → `expr`
  if (clause.startsWith("(") && clause.endsWith(")")) {
    clause = clause.slice(1, -1).trim();
  }

  // AND clause: `(A and B)` — split on top-level " and "
  // After stripping outer parens, find " and " not inside parens
  const andIdx = findTopLevelAnd(clause);
  if (andIdx >= 0) {
    const left = clause.slice(0, andIdx).trim();
    const right = clause.slice(andIdx + 4).trim(); // " and ".length = 5, but we advance 4 after stripping spaces
    const leftPred = parseWhere(left, params);
    const rightPred = parseWhere(right, params);
    return (row) => leftPred(row) && rightPred(row);
  }

  // IN: `"table"."col" in ($1, $2)` (mt#5610 — closeInvocations)
  const inMatch = clause.match(/"[^"]+"\."([^"]+)" in \(([^)]*)\)/i);
  if (inMatch) {
    const field = COLUMN_TO_FIELD[inMatch[1] ?? ""];
    if (!field) throw new Error(`parseWhere: unknown column in IN clause: ${clause}`);
    const values = [...(inMatch[2] ?? "").matchAll(/\$(\d+)/g)].map(
      (match) => params[Number(match[1]) - 1]
    );
    return (row) => values.includes(row[field]);
  }

  // IS NOT NULL: `"table"."col" is not null`
  const isNotNullMatch = clause.match(/"[^"]+"\."([^"]+)" is not null/i);
  if (isNotNullMatch) {
    const colName = isNotNullMatch[1];
    if (!colName) {
      throw new Error(`parseWhere: malformed IS NOT NULL clause: ${clause}`);
    }
    const field = COLUMN_TO_FIELD[colName];
    if (!field) {
      throw new Error(`parseWhere: unknown column in IS NOT NULL clause: ${colName}`);
    }
    return (row) => row[field] != null;
  }

  // IS NULL: `"table"."col" is null` (mt#2831 — isNull(endedAt) in the
  // heuristic upsert target selector). Checked after IS NOT NULL above so a
  // literal "is not null" clause is never mis-parsed here.
  const isNullMatch = clause.match(/"[^"]+"\."([^"]+)" is null/i);
  if (isNullMatch) {
    const colName = isNullMatch[1];
    if (!colName) {
      throw new Error(`parseWhere: malformed IS NULL clause: ${clause}`);
    }
    const field = COLUMN_TO_FIELD[colName];
    if (!field) {
      throw new Error(`parseWhere: unknown column in IS NULL clause: ${colName}`);
    }
    return (row) => row[field] == null;
  }

  // Comparison: `"table"."col" >= $N` or `"table"."col" = $N`
  const cmpMatch = clause.match(/"[^"]+"\."([^"]+)"\s*(=|>=|<=|>|<)\s*\$(\d+)/);
  if (cmpMatch) {
    const colName = cmpMatch[1];
    const op = cmpMatch[2];
    const paramIdxStr = cmpMatch[3];
    if (!colName || !op || !paramIdxStr) {
      throw new Error(`parseWhere: malformed comparison clause: ${clause}`);
    }
    const paramIdx = parseInt(paramIdxStr, 10) - 1; // $1 → params[0]
    const paramVal = params[paramIdx];
    const field = COLUMN_TO_FIELD[colName];
    if (!field) {
      throw new Error(`parseWhere: unknown column in comparison clause: ${colName}`);
    }

    return (row) => {
      const rowVal = row[field];
      if (rowVal == null) return false;
      // Date comparison
      if (
        paramVal instanceof Date ||
        (typeof paramVal === "string" && !isNaN(Date.parse(paramVal as string)))
      ) {
        const rowDate = rowVal instanceof Date ? rowVal : new Date(rowVal as string);
        const paramDate = paramVal instanceof Date ? paramVal : new Date(paramVal as string);
        switch (op) {
          case "=":
            return rowDate.getTime() === paramDate.getTime();
          case ">=":
            return rowDate.getTime() >= paramDate.getTime();
          case ">":
            return rowDate.getTime() > paramDate.getTime();
          case "<=":
            return rowDate.getTime() <= paramDate.getTime();
          case "<":
            return rowDate.getTime() < paramDate.getTime();
          default:
            return false;
        }
      }
      // String/number comparison
      switch (op) {
        case "=":
          return rowVal === paramVal;
        case ">=":
          return (rowVal as string | number) >= (paramVal as string | number);
        case ">":
          return (rowVal as string | number) > (paramVal as string | number);
        case "<=":
          return (rowVal as string | number) <= (paramVal as string | number);
        case "<":
          return (rowVal as string | number) < (paramVal as string | number);
        default:
          return false;
      }
    };
  }

  // Unrecognized WHERE shape — fail-fast rather than silently pass all rows.
  // Reviewer-bot R1 NON-BLOCKING (PR #1046): permissive default could mask
  // future query changes (extra OR/IN/NOT, mismatched column names) by not
  // filtering at all in tests. If you hit this throw, update parseWhere to
  // handle the new shape or assert the test against the rendered SQL string.
  throw new Error(`parseWhere: unrecognized WHERE shape (no test coverage): ${clause}`);
}

/** Find the index of a top-level " and " (not nested inside parentheses). */
function findTopLevelAnd(clause: string): number {
  let depth = 0;
  for (let i = 0; i < clause.length - 4; i++) {
    const c = clause[i];
    if (!c) continue;
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && clause.slice(i, i + 5).toLowerCase() === " and ") {
      return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Fake DB builder
// ---------------------------------------------------------------------------

/**
 * Build a minimal fake Drizzle DB backed by the given `store`. Tests can
 * read/write `store` directly to verify INSERT/UPDATE behavior.
 *
 * Implements the query builder surface used by SubagentDispatchTracker:
 *   - select().from().where().groupBy().orderBy().limit() → Promise<rows>
 *   - insert().values() → Promise<void>
 *   - update().set().where() → Promise<void>
 */
/**
 * The two constraints of the real table that decide which row a write lands on: the primary
 * key, and the UNIQUE index on the launch pair. `ownId` is the row being updated, or null for
 * an INSERT.
 */
function constraintViolation(
  store: Map<string, FakeRow>,
  row: FakeRow,
  ownId: string | null
): Error | null {
  if (ownId === null && store.has(row.id)) {
    return new Error(`duplicate key value violates unique constraint (id ${row.id})`);
  }
  if (row.parentAgentSessionId == null || row.parentToolUseId == null) return null;
  for (const other of store.values()) {
    if (other.id === (ownId ?? row.id) && ownId !== null) continue;
    if (
      other.parentAgentSessionId === row.parentAgentSessionId &&
      other.parentToolUseId === row.parentToolUseId
    ) {
      return new Error(
        `duplicate key value violates unique constraint (launch pair ${row.parentToolUseId})`
      );
    }
  }
  return null;
}

export function makeFakeDb(store: Map<string, FakeRow>): PostgresJsDatabase {
  function rows(): FakeRow[] {
    return Array.from(store.values());
  }

  type QueryCtx = {
    selectedFields: Record<string, unknown>;
    wherePred: ((row: FakeRow) => boolean) | null;
    groupByFn: ((row: FakeRow) => string) | null;
    // mt#2831 R1 NB #4: `getInvocationChainForTask` orders ASC (bare column, no
    // `desc()` wrapper) while every pre-existing caller orders DESC — the fake must
    // distinguish direction, not always assume DESC. `null` = no orderBy called.
    orderDirection: "asc" | "desc" | null;
    limitVal: number | null;
    countField: string | null; // "total" or "cnt" — signals a count() aggregation
  };

  function makeSelectChain(ctx: QueryCtx): unknown {
    const chain = {
      from(_table: unknown) {
        return chain;
      },
      where(condition: unknown) {
        ctx.wherePred = buildPredicate(condition);
        return chain;
      },
      groupBy(_col: unknown) {
        ctx.groupByFn = buildGroupByFn(ctx.selectedFields);
        return chain;
      },
      orderBy(col: unknown) {
        // Identity check: every production callsite orders by either the bare
        // `subagentInvocationsTable.startedAt` column (ASC — drizzle's default
        // when a column is passed unwrapped) or `desc(subagentInvocationsTable.startedAt)`
        // (a distinct wrapper object). Bare-column reference is the ONLY case that
        // means ascending across this file's callers.
        ctx.orderDirection = col === subagentInvocationsTable.startedAt ? "asc" : "desc";
        return chain;
      },
      limit(n: number) {
        ctx.limitVal = n;
        return chain;
      },
      innerJoin(_t: unknown, _c: unknown) {
        return chain;
      },
      then(resolve: (v: unknown) => void, reject: (e: unknown) => void): Promise<unknown> {
        return executeSelect(ctx).then(resolve, reject);
      },
    };
    return chain;
  }

  function buildGroupByFn(
    selectedFields: Record<string, unknown>
  ): ((row: FakeRow) => string) | null {
    if ("outcome" in selectedFields) {
      return (row) => row.outcome;
    }
    if ("agentType" in selectedFields) {
      return (row) => row.agentType;
    }
    if ("model" in selectedFields) {
      return (row) => row.actualModel ?? "";
    }
    if ("hour" in selectedFields) {
      // Truncate to UTC hour
      return (row) => {
        const d = row.startedAt;
        return `${String(d.getUTCFullYear())}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}T${String(d.getUTCHours()).padStart(2, "0")}:00:00Z`;
      };
    }
    return null;
  }

  async function executeSelect(ctx: QueryCtx): Promise<unknown[]> {
    let rs = rows();

    // Apply WHERE filter
    if (ctx.wherePred) {
      rs = rs.filter(ctx.wherePred);
    }

    // Apply groupBy
    if (ctx.groupByFn) {
      const groups = new Map<string, FakeRow[]>();
      for (const row of rs) {
        const key = ctx.groupByFn(row);
        const bucket = groups.get(key) ?? [];
        bucket.push(row);
        groups.set(key, bucket);
      }

      const result: Array<Record<string, unknown>> = [];
      for (const [key, groupRows] of groups) {
        const firstRow = groupRows[0];
        const entry: Record<string, unknown> = { cnt: groupRows.length };
        if ("outcome" in ctx.selectedFields && firstRow) entry.outcome = firstRow.outcome;
        if ("agentType" in ctx.selectedFields && firstRow) entry.agentType = firstRow.agentType;
        if ("model" in ctx.selectedFields && firstRow) entry.model = firstRow.actualModel;
        if ("hour" in ctx.selectedFields) entry.hour = key;
        result.push(entry);
      }
      return result;
    }

    // Apply orderBy — startedAt, ASC or DESC per the identity check in orderBy() above.
    if (ctx.orderDirection === "desc") {
      rs = [...rs].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
    } else if (ctx.orderDirection === "asc") {
      rs = [...rs].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    }

    // Apply limit
    if (ctx.limitVal !== null) {
      rs = rs.slice(0, ctx.limitVal);
    }

    // count() aggregation: when selected fields contain "total" or "cnt"
    if (ctx.countField) {
      return [{ [ctx.countField]: rs.length }];
    }

    return rs;
  }

  const db = {
    select(fields: Record<string, unknown> = {}) {
      // Detect count() by checking for "total" or "cnt" keys
      const countField = "total" in fields ? "total" : "cnt" in fields ? "cnt" : null;

      const ctx: QueryCtx = {
        selectedFields: fields,
        wherePred: null,
        groupByFn: null,
        orderDirection: null,
        limitVal: null,
        countField,
      };

      return makeSelectChain(ctx);
    },

    insert(_table: unknown) {
      return {
        values(input: SubagentInvocationInput) {
          const row = inputToRow(input);
          const conflict = constraintViolation(store, row, null);
          if (!conflict) store.set(row.id, row);
          if (conflict) {
            // Rejects where Postgres would, at the await.
            return {
              onConflictDoUpdate: (_opts: unknown) => Promise.reject(conflict),
              returning: (_fields?: unknown) => Promise.reject(conflict),
              then: (_resolve: (v: void) => void, reject: (e: unknown) => void) =>
                Promise.reject(conflict).catch(reject),
            };
          }
          return {
            onConflictDoUpdate(_opts: unknown): Promise<void> {
              return Promise.resolve();
            },
            // mt#2831: recordDispatchRecoveryAttempt calls `.returning({ id: ... })`
            // after `.values(...)`. The fake ignores the requested field shape and
            // always returns the row's real id — sufficient for the tests that use it.
            returning(_fields?: unknown): Promise<Array<{ id: string }>> {
              return Promise.resolve([{ id: row.id }]);
            },
            then(resolve: (v: void) => void, _reject: (e: unknown) => void): Promise<void> {
              return Promise.resolve().then(resolve);
            },
          };
        },
      };
    },

    update(_table: unknown) {
      return {
        set(updates: Partial<SubagentInvocationInput>) {
          return {
            where(
              condition: unknown
            ): Promise<void> & { returning(_fields?: unknown): Promise<Array<{ id: string }>> } {
              // Parse the WHERE condition and update only matching rows.
              // PR #1046 R1 BLOCKING #3 fix: tracker now UPDATEs by primary
              // key (id) instead of subagentSessionId, so the fake must honor
              // the actual condition rather than the prior session-id hack.
              const pred = buildPredicate(condition);
              const updated: Array<{ id: string }> = [];
              for (const [id, row] of store) {
                if (pred(row)) {
                  const next = { ...row, ...(updates as Partial<FakeRow>) } as FakeRow;
                  const conflict = constraintViolation(store, next, id);
                  if (conflict) {
                    const failed = Promise.reject(conflict);
                    failed.catch(() => {});
                    return Object.assign(failed, {
                      returning: (_fields?: unknown) => Promise.reject(conflict),
                    });
                  }
                  store.set(id, next);
                  updated.push({ id });
                }
              }
              return Object.assign(Promise.resolve(), {
                returning: (_fields?: unknown) => Promise.resolve(updated),
              });
            },
          };
        },
      };
    },
  };

  // eslint-disable-next-line custom/no-excessive-as-unknown -- the fake implements only the builder calls the tracker makes, so it cannot be typed as the full database
  return db as unknown as PostgresJsDatabase;
}
