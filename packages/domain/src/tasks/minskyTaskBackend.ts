import { eq, not, and, like, inArray, isNull, sql, gte, or, type SQL } from "drizzle-orm";
import { isValidTaskStatus, TaskStatus } from "./taskConstants";
import type { TaskOwnershipConfig } from "./task-conversation-identity";
import { readTasksWithOwners, writeTaskStatusWithOwner } from "./task-ownership-store";
import { TaskOwnershipError } from "./task-ownership-write";
import { canCreateWithoutOwner } from "./conversation-ownership";
import { DEFAULT_HIDDEN_STATUSES, isKnownKind } from "./workflows";
// Remove configuration import - dependencies should be injected
import {
  tasksTable,
  taskSpecsTable,
  tasksEmbeddingsTable,
  deletedTaskIdsTable,
} from "../storage/schemas/task-embeddings";
import { first } from "@minsky/shared/array-safety";
import type {
  Task,
  TaskBackend,
  TaskBackendConfig,
  TaskListOptions,
  CreateTaskOptions,
  DeleteTaskOptions,
  BackendCapabilities,
  TaskMetadata,
  StatusWriteOutcome,
  TaskStatusSnapshot,
} from "./types";
import type { TaskSpecContentResult } from "./taskService";
import type { TaskOrigin } from "../provenance/types";
import { isAllProjects } from "../project/scope";
import { log } from "@minsky/shared/logger";
import {
  POSTGRES_UNSAFE_SOURCE_CHAR,
  sanitizeForPostgresDeep,
} from "../storage/postgres-text-safety";

/**
 * Make spec content storable in `task_specs.content` (mt#3278).
 *
 * `content` is a `text` column, and Postgres cannot hold U+0000 in one — a spec
 * carrying it fails the write with a raw `22021 invalid byte sequence for
 * encoding "UTF8": 0x00`, which tells the author nothing about what to fix.
 * This is not hypothetical for authored prose: mt#3278's own spec failed to
 * save this way twice while trying to WRITE ABOUT the escape, and the incident
 * recurred three more times during the investigation and fix. Any spec that
 * quotes the defect accurately reproduces it.
 *
 * Replaces rather than rejects, matching the transcript ingest path, and warns
 * so the substitution is never silent — the author sees that something in what
 * they wrote could not be stored verbatim.
 */
function specSafeForStorage(taskId: string, spec: string): string {
  const { value: safe, replaced } = sanitizeForPostgresDeep(spec);
  if (replaced > 0) {
    // Report the count and where the first substitution landed. A bare "we
    // changed something" warning gives the author nothing to act on; the line
    // number and a short excerpt point them straight at the passage that could
    // not be stored verbatim (PR #2373 R1).
    // Counting newlines rather than slicing a prefix: slicing an arbitrary
    // string index can split a UTF-16 surrogate pair
    // (`custom/no-unsafe-string-truncation`), and a line number needs no
    // substring anyway.
    let line = 1;
    for (let i = spec.indexOf(POSTGRES_UNSAFE_SOURCE_CHAR); i > 0; i--) {
      if (spec[i - 1] === "\n") line++;
    }
    log.warn(
      `Task ${taskId}: replaced ${replaced} Postgres-unrepresentable codepoint(s) in spec content before storing (first at line ${line})`,
      { taskId, replaced, line }
    );
  }
  return safe;
}

/**
 * Narrow interface covering only the Drizzle DB methods used by MinskyTaskBackend.
 * Using `any` return types lets test fakes satisfy this interface without
 * needing `as unknown as` casts, while the real PostgresJsDatabase satisfies
 * it structurally.
 */

export interface MinskyBackendDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  select(fields?: any): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  insert(table: any): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  update(table: any): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete(table: any): any;
  // Atomic multi-statement work. The callback receives a transaction-scoped
  // handle that structurally satisfies this same interface. Drizzle's
  // PostgresJsDatabase.transaction matches; test fakes implement it by
  // invoking the callback with themselves.
  transaction<T>(fn: (tx: MinskyBackendDb) => Promise<T>): Promise<T>;
}

export interface MinskyTaskBackendConfig extends TaskBackendConfig {
  db: MinskyBackendDb;
  ownership?: TaskOwnershipConfig;
  /**
   * Project uuid for new task rows (ADR-021, mt#2416).
   * Set to the resolved project id when the backend is created in a
   * CLI/stdio context; undefined when project identity is unavailable
   * (hosted server, unidentified → rows are inserted without a project_id).
   */
  currentProjectId?: string;
}

/**
 * Compute the next monotonic "mt#" task id (mt#2205).
 *
 * The next id is `mt#<max + 1>` where the max is taken over BOTH the live
 * task ids AND the deleted-task-id tombstones. Including tombstones is what
 * makes allocation monotonic: deleting the highest-numbered task no longer
 * lowers the max, so a freed id is never re-handed-out to a new task. This
 * preserves the invariant that a task id is a stable permanent reference.
 *
 * Non-"mt#" ids and unparseable ids are ignored (only the numeric suffix of
 * `mt#<n>` participates in the max). With no parseable ids on either side the
 * result is `mt#1`.
 *
 * Pure function — the IO (two SELECTs) lives in the caller so this logic is
 * directly unit-testable without a database.
 */
export function computeNextTaskId(liveIds: string[], tombstoneIds: string[]): string {
  const maxId = [...liveIds, ...tombstoneIds].reduce((acc: number, id: string) => {
    if (typeof id !== "string" || !id.startsWith("mt#")) {
      return acc;
    }
    const num = parseInt(id.slice("mt#".length), 10);
    return !isNaN(num) && num > acc ? num : acc;
  }, 0);

  return `mt#${maxId + 1}`;
}

export class MinskyTaskBackend implements TaskBackend {
  name = "minsky";
  prefix?: string;
  private readonly db: MinskyBackendDb;
  private readonly ownership?: TaskOwnershipConfig;
  readonly conversationOwnershipEnabled: boolean;
  private readonly workspacePath: string;
  /** Project uuid stamped onto new task rows (undefined = no project scoping). */
  private readonly currentProjectId: string | undefined;

  constructor(config: MinskyTaskBackendConfig) {
    this.workspacePath = config.workspacePath;
    this.db = config.db; // Database connection injected as dependency
    this.currentProjectId = config.currentProjectId;
    this.ownership = config.ownership;
    this.conversationOwnershipEnabled = config.ownership !== undefined;
  }

  // Database connection is now injected - no need for createDbConnection method

  // ---- User-Facing Operations ----

  async listTasks(options?: TaskListOptions): Promise<Task[]> {
    const conditions: SQL[] = [];
    if (options?.updatedSince) {
      const updated = tasksTable.updatedAt;
      const recent = or(gte(updated, options.updatedSince), isNull(updated));
      if (!recent) throw new Error("Could not build task update cutoff");
      conditions.push(recent);
    }

    if (options?.exactTitles) {
      if (!options.exactTitles.length) return [];
      conditions.push(
        inArray(
          sql`lower(${tasksTable.title})`,
          options.exactTitles.map((title) => title.toLowerCase())
        )
      );
    }

    if (options?.status && options.status !== "all") {
      conditions.push(eq(tasksTable.status, options.status));
    } else if (!options?.all) {
      // Default: exclude the registry's hidden-by-default statuses unless
      // --all is specified (mt#3010 — single-authority consolidation;
      // DEFAULT_HIDDEN_STATUSES lives in workflows.ts, was previously
      // hardcoded here as two literal `not(eq(...))` conditions).
      conditions.push(not(inArray(tasksTable.status, [...DEFAULT_HIDDEN_STATUSES])));
    }

    // NOTE: Filter by backend to only show Minsky-native tasks (backend="minsky")
    conditions.push(eq(tasksTable.backend, "minsky"));

    // Filter by tags if specified
    if (options?.tags && options.tags.length > 0) {
      for (const tag of options.tags) {
        conditions.push(like(tasksTable.tags, `%"${tag}"%`));
      }
    }

    // Filter by workflow kind if specified (mt#2762). Validated against the
    // workflow registry by the caller (assertKnownKind) before it reaches here.
    if (options?.kind) {
      conditions.push(eq(tasksTable.kind, options.kind));
    }

    // Project scope filter (ADR-021, mt#2416)
    if (options?.projectScope && !isAllProjects(options.projectScope)) {
      conditions.push(eq(tasksTable.projectId, options.projectScope));
    }

    if (this.ownership) {
      return readTasksWithOwners(this.db, and(...conditions), (row) => this.mapDbRowToTask(row));
    }
    const query = this.db.select().from(tasksTable);
    const rows = conditions.length > 0 ? await query.where(and(...conditions)) : await query;
    return rows.map((row: (typeof rows)[number]) => this.mapDbRowToTask(row));
  }
  async getTask(id: string): Promise<Task | null> {
    if (this.ownership) {
      const [task] = await readTasksWithOwners(this.db, eq(tasksTable.id, id), (row) =>
        this.mapDbRowToTask(row)
      );
      return task ?? null;
    }
    const rows = await this.db.select().from(tasksTable).where(eq(tasksTable.id, id)).limit(1);

    if (rows.length === 0 || !rows[0]) {
      return null;
    }

    return this.mapDbRowToTask(rows[0]);
  }

  async getTasks(ids: string[]): Promise<Task[]> {
    if (ids.length === 0) return [];
    if (this.ownership) {
      return readTasksWithOwners(this.db, inArray(tasksTable.id, ids), (row) =>
        this.mapDbRowToTask(row)
      );
    }
    const rows = await this.db.select().from(tasksTable).where(inArray(tasksTable.id, ids));
    return rows.map((row: (typeof rows)[number]) => this.mapDbRowToTask(row));
  }

  async getTaskStatus(id: string): Promise<string | undefined> {
    const task = await this.getTask(id);
    return task?.status;
  }

  /**
   * mt#4457: `.returning()` is load-bearing, not decoration. Without it this method
   * discarded the update result entirely and declared `Promise<void>`, so an UPDATE
   * matching zero rows — which Postgres reports without raising — was indistinguishable
   * from one that changed the row. Returning the affected ids lets the caller refuse
   * to report success for a write that did not land.
   *
   * `.returning()` is used rather than a driver rowcount because the count's shape is
   * postgres-js-specific; a returned id list means the same thing under any drizzle
   * driver, so this does not silently change meaning if the driver is swapped.
   */
  async setTaskStatus(id: string, status: string): Promise<StatusWriteOutcome> {
    if (this.ownership) {
      if (!isValidTaskStatus(status)) throw new TaskOwnershipError(id, "invalid-transition");
      return writeTaskStatusWithOwner(this.db, this.ownership, id, status);
    }
    const updated = await this.db
      .update(tasksTable)
      .set({
        status: status as (typeof TaskStatus)[keyof typeof TaskStatus],
        updatedAt: new Date(),
      })
      .where(eq(tasksTable.id, id))
      .returning({ id: tasksTable.id });
    return { recordsAffected: updated.length };
  }

  async getTaskStatusSnapshot(taskId: string): Promise<TaskStatusSnapshot | null> {
    // Ordinary getTask() displays a legacy NULL as TODO. Only the stored value
    // distinguishes that row from an intervening, explicit change to TODO.
    const [row] = await this.db
      .select({ status: tasksTable.status, kind: tasksTable.kind, projectId: tasksTable.projectId })
      .from(tasksTable)
      .where(eq(tasksTable.id, taskId))
      .limit(1);
    if (!row) return null;
    const { status, kind, projectId } = row;
    if ((status !== null && !isValidTaskStatus(status)) || !isKnownKind(kind)) {
      throw new Error(`Task ${taskId} has an invalid stored status or kind`);
    }
    return { status, kind, projectId };
  }

  /**
   * A second reader can win even after our caller's last check. Make the observed
   * status, kind and project part of the write itself. The backend owns the write
   * timestamp, which has no bearing on whether this transition is allowed.
   */
  async setTaskStatusIfUnchanged(
    taskId: string,
    expected: TaskStatusSnapshot,
    status: TaskStatus,
    now?: Date
  ): Promise<StatusWriteOutcome> {
    if (this.ownership) {
      return writeTaskStatusWithOwner(this.db, this.ownership, taskId, status, expected, now);
    }
    const updated = await this.db
      .update(tasksTable)
      .set({ status, updatedAt: now ?? new Date() })
      .where(
        and(
          eq(tasksTable.id, taskId),
          expected.status === null
            ? isNull(tasksTable.status)
            : eq(tasksTable.status, expected.status),
          eq(tasksTable.kind, expected.kind),
          expected.projectId === null
            ? isNull(tasksTable.projectId)
            : eq(tasksTable.projectId, expected.projectId),
          expected.planningWorkspace?.predicate(taskId, expected.projectId)
        )
      )
      .returning({ id: tasksTable.id });
    return { recordsAffected: updated.length };
  }

  async createTaskFromTitleAndSpec(
    title: string,
    spec: string,
    options?: CreateTaskOptions
  ): Promise<Task> {
    if (this.ownership && options?.status && !canCreateWithoutOwner(options.status)) {
      throw new TaskOwnershipError(options.id ?? "new task", "invalid-transition");
    }
    // If an explicit id is provided, use it directly (no retry needed).
    if (options?.id) {
      return this.insertTaskWithId(options.id, title, spec, options);
    }

    // Retry loop to handle the TOCTOU race between generateTaskId and INSERT.
    // generateTaskId reads max(id) and proposes maxId+1, but another concurrent
    // writer may have claimed that id between the SELECT and our INSERT.
    // onConflictDoNothing makes the INSERT a no-op on collision so we can detect
    // it and try the next id rather than silently clobbering existing data.
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const id = await this.generateTaskId(title);
      const insertedAt = await this.tryInsertTask(id, title, spec, options);
      if (insertedAt) {
        const tags = options?.tags || [];
        const kind = options?.kind || "implementation";
        return {
          id,
          title,
          status: "TODO",
          kind,
          backend: this.name,
          tags,
          projectId: this.projectOfNewTask(options),
          origin: options?.origin ?? null,
          createdAt: insertedAt,
          updatedAt: insertedAt,
        };
      }
      // id collision — another writer took this id; loop and re-generate
    }

    throw new Error(
      `Failed to generate a unique task id after ${MAX_RETRIES} attempts. ` +
        "This indicates extremely high concurrent task creation — please retry."
    );
  }

  /**
   * Attempt to insert a task row. Returns true if the row was inserted,
   * false if the id already exists (conflict).
   *
   * The task-row + spec-row writes run in a single transaction so a task can
   * never be left without its spec on a partial failure (mt#2205). The spec
   * write upserts (onConflictDoUpdate) rather than no-ops: if a stale orphaned
   * spec row pre-dates migration 0043 (a delete before tombstones existed) and
   * its freed id is re-proposed, the new task's spec MUST win — a no-op here is
   * exactly the title/spec desync mt#2205 fixes.
   */
  private async tryInsertTask(
    id: string,
    title: string,
    spec: string,
    options?: CreateTaskOptions
  ): Promise<Date | null> {
    const tags = options?.tags || [];
    // Single timestamp shared by the written row and the returned Task so the
    // freshly-created object's createdAt/updatedAt exactly match what a later
    // read surfaces (mt#2259 — avoid post-create vs read shape drift).
    const now = new Date();

    return this.db.transaction(async (tx) => {
      // Insert task metadata row; do nothing on id conflict
      const inserted = await tx
        .insert(tasksTable)
        .values({
          id,
          sourceTaskId: id.split("#")[1], // Extract the numeric part
          backend: "minsky" as const,
          status: (options?.status || "TODO") as (typeof TaskStatus)[keyof typeof TaskStatus],
          title,
          tags: JSON.stringify(tags),
          kind: options?.kind || "implementation",
          createdAt: now,
          updatedAt: now,
          // Project scoping (ADR-021, mt#2416): stamp project uuid when available.
          // mt#4808: a PER-CALL `options.projectId` wins over the
          // construction-time value. The constructed one comes from whatever
          // context the service was built in — correct for the ordinary
          // same-project case, and uncorrectable on the MCP path, which injects
          // a boot singleton. Without this seam a task whose subject belongs to
          // another project could only ever be stamped with the server's.
          projectId: this.projectOfNewTask(options),
          // Creation channel (mt#5136): whatever the filing code path stamped;
          // an omission lands as NULL ("unknown"), never as a guessed value.
          origin: options?.origin ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: tasksTable.id });

      if (inserted.length === 0) {
        // Conflict — the id was already taken
        return null;
      }

      // Upsert spec content so the new task's spec always wins over any stale
      // orphaned row for this id (defends against pre-0043 historical orphans).
      await tx
        .insert(taskSpecsTable)
        .values({
          taskId: id,
          content: specSafeForStorage(id, spec),
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: taskSpecsTable.taskId,
          set: { content: specSafeForStorage(id, spec), updatedAt: now },
        });

      await options?.onMinskyInsert?.(tx, id);
      return now;
    });
  }

  /**
   * Insert a task with a caller-supplied id (used when options.id is set).
   * Uses onConflictDoNothing on the task row to avoid clobbering and throws
   * if the id is already taken.
   */
  private async insertTaskWithId(
    id: string,
    title: string,
    spec: string,
    options?: CreateTaskOptions
  ): Promise<Task> {
    const tags = options?.tags || [];
    // Single timestamp shared by the written row and the returned Task (mt#2259).
    const now = new Date();

    await this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(tasksTable)
        .values({
          id,
          sourceTaskId: id.split("#")[1],
          backend: "minsky" as const,
          status: (options?.status || "TODO") as (typeof TaskStatus)[keyof typeof TaskStatus],
          title,
          tags: JSON.stringify(tags),
          kind: options?.kind || "implementation",
          createdAt: now,
          updatedAt: now,
          // Project scoping (ADR-021, mt#2416): stamp project uuid when available.
          // mt#4808: a PER-CALL `options.projectId` wins over the
          // construction-time value. The constructed one comes from whatever
          // context the service was built in — correct for the ordinary
          // same-project case, and uncorrectable on the MCP path, which injects
          // a boot singleton. Without this seam a task whose subject belongs to
          // another project could only ever be stamped with the server's.
          projectId: this.projectOfNewTask(options),
          // Creation channel (mt#5136): whatever the filing code path stamped;
          // an omission lands as NULL ("unknown"), never as a guessed value.
          origin: options?.origin ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: tasksTable.id });

      if (inserted.length === 0) {
        // Throwing rolls the transaction back.
        throw new Error(
          `Task id "${id}" already exists. Use a different id or omit it to auto-generate.`
        );
      }

      // Upsert spec content so it always wins over any stale orphaned row
      // for this id (see tryInsertTask for the mt#2205 rationale).
      await tx
        .insert(taskSpecsTable)
        .values({
          taskId: id,
          content: specSafeForStorage(id, spec),
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: taskSpecsTable.taskId,
          set: { content: specSafeForStorage(id, spec), updatedAt: now },
        });
      await options?.onMinskyInsert?.(tx, id);
    });

    const kind = options?.kind || "implementation";
    return {
      id,
      title,
      status: "TODO",
      kind,
      backend: this.name,
      tags,
      projectId: this.projectOfNewTask(options),
      origin: options?.origin ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * The project a new row is stamped with. The task that create returns reports the same
   * one, so that a caller need not read the row back to learn it.
   */
  private projectOfNewTask(options?: CreateTaskOptions): string | null {
    return options?.projectId ?? this.currentProjectId ?? null;
  }

  async deleteTask(id: string, options?: DeleteTaskOptions): Promise<boolean> {
    // The purge + tombstone runs atomically: either the task row, its
    // dependent rows, and the tombstone all commit, or none do. A partial
    // failure here would leave the data-integrity-inconsistent states this
    // fix exists to prevent — task gone but spec/embedding orphaned, or
    // dependents deleted but no tombstone recorded (mt#2205).
    return this.db.transaction(async (tx) => {
      // Hard-delete the task metadata row.
      const deleted = await tx
        .delete(tasksTable)
        .where(eq(tasksTable.id, id))
        .returning({ id: tasksTable.id });

      // Purge dependent rows. Migration 0011 dropped the ON DELETE CASCADE FKs
      // that previously cleaned these automatically (mt#2205); without this,
      // the spec and embedding rows are orphaned. Always run these even when
      // the task row was already absent, so a partially-orphaned state
      // self-heals on re-delete.
      await tx.delete(taskSpecsTable).where(eq(taskSpecsTable.taskId, id));
      await tx.delete(tasksEmbeddingsTable).where(eq(tasksEmbeddingsTable.id, id));

      // Record a tombstone so generateTaskId's high-water mark never recedes:
      // a deleted ID is retired forever and never re-handed-out to a new task.
      await tx
        .insert(deletedTaskIdsTable)
        .values({ id, deletedAt: new Date() })
        .onConflictDoNothing();

      return deleted.length > 0;
    });
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  getCapabilities(): BackendCapabilities {
    return {
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canList: true,
      supportsMetadata: true,
      supportsSearch: true,
      supportsTags: true,
    };
  }

  // ---- Optional Metadata Methods ----

  async getTaskMetadata(id: string): Promise<TaskMetadata | null> {
    const task = await this.getTask(id);
    if (!task) {
      return null;
    }

    // Get spec content
    const specRows = (await this.db
      .select()
      .from(taskSpecsTable)
      .where(eq(taskSpecsTable.taskId, id))
      .limit(1)) as Array<{ content: string }>;

    const spec = specRows.length > 0 ? first(specRows, "task spec query").content : "";

    return {
      id: task.id,
      title: task.title,
      spec,
      status: task.status,
      backend: task.backend || this.name,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }

  async updateTags(id: string, tags: string[]): Promise<void> {
    await this.db
      .update(tasksTable)
      .set({
        tags: JSON.stringify(tags),
        updatedAt: new Date(),
      })
      .where(eq(tasksTable.id, id));
  }

  async setTaskKind(id: string, kind: string): Promise<void> {
    await this.db
      .update(tasksTable)
      .set({
        kind,
        updatedAt: new Date(),
      })
      .where(eq(tasksTable.id, id));
  }

  async setTaskMetadata(id: string, metadata: TaskMetadata): Promise<void> {
    if (this.ownership && metadata.status !== undefined) {
      throw new TaskOwnershipError(id, "invalid-transition");
    }
    // Update task metadata
    await this.db
      .update(tasksTable)
      .set({
        title: metadata.title,
        ...(this.ownership ? {} : { status: metadata.status as TaskStatus }),
        updatedAt: new Date(),
      })
      .where(eq(tasksTable.id, id));

    // Update spec content if provided
    if (metadata.spec) {
      await this.db
        .update(taskSpecsTable)
        .set({
          content: specSafeForStorage(id, metadata.spec),
          updatedAt: new Date(),
        })
        .where(eq(taskSpecsTable.taskId, id));
    }
  }

  /**
   * Replace the text only if it still is `expected`: one UPDATE whose WHERE
   * names the old content. `.returning()` says whether a row was written, so
   * the caller (`spec-write-gate.ts`) can tell "written" from "somebody else
   * changed it first" and compare again with the text that is really there.
   */
  async replaceTaskSpec(
    id: string,
    expected: string,
    next: string
  ): Promise<{ replaced: boolean }> {
    const updated = await this.db
      .update(taskSpecsTable)
      .set({ content: specSafeForStorage(id, next), updatedAt: new Date() })
      .where(and(eq(taskSpecsTable.taskId, id), eq(taskSpecsTable.content, expected)))
      .returning({ taskId: taskSpecsTable.taskId });
    if (updated.length === 0) return { replaced: false };
    // As setTaskMetadata does: a changed text also marks the task as changed.
    await this.db.update(tasksTable).set({ updatedAt: new Date() }).where(eq(tasksTable.id, id));
    return { replaced: true };
  }

  async getTaskSpecContent(taskId: string, section?: string): Promise<TaskSpecContentResult> {
    // Get the task first
    const task = await this.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    // Get spec content from database.
    //
    // The `select()` already fetches every column, and `task_specs.updated_at`
    // is set explicitly by all three write paths (`tryInsertTask`,
    // `tryInsertTaskWithId`, `updateTaskMetadata`). Until mt#4415 the row was
    // cast to `{ content }` and the timestamp was dropped right here — so the
    // one caller that needed a spec-CONTENT baseline had to fall back to the
    // tasks-table row timestamp, which any status transition bumps. Widening
    // the cast is the whole fix: no extra query, no migration.
    //
    // mt#4420 widens it once more, for `created_at`. The three write paths
    // above set `createdAt` only on INSERT — both upserts carry it in their
    // `.values()` and omit it from `.onConflictDoUpdate`'s `set`, and
    // `updateTaskMetadata` is a bare UPDATE of `content` + `updatedAt` — so it
    // is the one spec-side timestamp an incidental edit cannot move. Same
    // widening, same absence of a query or a migration.
    const specRows = (await this.db
      .select()
      .from(taskSpecsTable)
      .where(eq(taskSpecsTable.taskId, taskId))
      .limit(1)) as Array<{ content: string; updatedAt: Date | null; createdAt: Date | null }>;

    const specRow = specRows.length > 0 ? first(specRows, "task spec content query") : undefined;

    return {
      task,
      specPath: "", // Minsky backend doesn't use file paths
      content: specRow?.content ?? "",
      // Spec-CONTENT timestamp. `null` (column default never re-set) and "no
      // row at all" both mean "no baseline available" and normalize to
      // undefined, which consumers must not read as a clean pass.
      specUpdatedAt: specRow?.updatedAt ?? undefined,
      // Spec AUTHORING timestamp — the drift floor (mt#4420). Normalizes the
      // same way and for the same reason.
      specCreatedAt: specRow?.createdAt ?? undefined,
      section,
    };
  }

  /** The texts of several tasks in one query. An id without a text is absent. */
  async getTaskSpecTexts(ids: string[]): Promise<Record<string, string>> {
    if (ids.length === 0) return {};
    const rows = (await this.db
      .select({ taskId: taskSpecsTable.taskId, content: taskSpecsTable.content })
      .from(taskSpecsTable)
      .where(inArray(taskSpecsTable.taskId, ids))) as Array<{ taskId: string; content: string }>;
    return Object.fromEntries(rows.map((row) => [row.taskId, row.content ?? ""]));
  }

  // ---- Private Helper Methods ----

  private mapDbRowToTask(row: {
    id: string;
    title: string | null;
    status: string | null;
    tags?: string | null;
    kind?: string | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
    projectId?: string | null;
    origin?: TaskOrigin | null;
  }): Task {
    let tags: string[] = [];
    if (row.tags) {
      try {
        tags = JSON.parse(row.tags);
      } catch {
        tags = [];
      }
    }
    return {
      id: row.id,
      title: row.title ?? "",
      status: row.status ?? "TODO",
      kind: row.kind ?? "implementation",
      backend: this.name,
      tags,
      projectId: row.projectId ?? null,
      origin: row.origin ?? null,
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    };
  }

  private async generateTaskId(_title: string): Promise<string> {
    // Fetch all mt# task ids and compute max numerically.
    // We cannot use a DB-level SERIAL here because ids are stored as strings
    // (e.g. "mt#123"), so we perform a lightweight SELECT of ids only and
    // derive the next number in application code.
    //
    // Monotonic allocation (mt#2205): the max is computed over LIVE task rows
    // UNION the deleted-task-id tombstones. Without the tombstones, deleting
    // the highest-numbered task would lower the max and the next create would
    // re-hand-out the freed id (the observed mt#2195 reuse). Including
    // tombstones means a deleted id is retired forever — preserving the
    // invariant that a task id is a stable permanent reference.
    //
    // Race safety: the caller (createTaskFromTitleAndSpec) uses onConflictDoNothing
    // + a retry loop so a concurrent writer claiming this id is detected and
    // handled without silently clobbering existing data.
    const liveRows = await this.db
      .select({ id: tasksTable.id })
      .from(tasksTable)
      .where(like(tasksTable.id, "mt#%"));

    const tombstoneRows = await this.db
      .select({ id: deletedTaskIdsTable.id })
      .from(deletedTaskIdsTable)
      .where(like(deletedTaskIdsTable.id, "mt#%"));

    return computeNextTaskId(
      liveRows.map((r: { id: string }) => r.id),
      tombstoneRows.map((r: { id: string }) => r.id)
    );
  }
}

// Factory function - now requires database connection
export function createMinskyTaskBackend(config: MinskyTaskBackendConfig): MinskyTaskBackend {
  return new MinskyTaskBackend(config);
}
