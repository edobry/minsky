#!/usr/bin/env bun
/**
 * Read-only audit for the project containing the current directory. Prints references and counts.
 * Run with --owner only after reading the cited task and confirming that it carries the answer.
 * --omit-task compares the same snapshot without that task. It changes nothing in the database.
 */
import "reflect-metadata";
import { parseArgs } from "node:util";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { TERMINAL_TASK_STATUS_VALUES } from "@minsky/domain/tasks/workflows";
import { shouldAutoMigrate } from "@minsky/domain/persistence/providers/postgres-provider";
import { resolveReadScope } from "@minsky/domain/project/read-scope";
import { asksTable as asks } from "@minsky/domain/storage/schemas/ask-schema";
import {
  tasksTable as tasks,
  taskSpecsTable as specs,
} from "@minsky/domain/storage/schemas/task-embeddings";
import { bootstrapPersistence } from "./lib/backfill-common";
import {
  buildFollowThroughReport,
  DECISION_KINDS,
  PREFIX_CHARS,
  isOpenStatus,
  sampleAcrossAges,
  type FollowThroughSnapshot,
  type ReviewedOwner,
} from "./lib/ask-follow-through";

const HELP =
  "bun scripts/asks-follow-through.ts [--sample 20] [--owner ask#N=mt#N] [--omit-task mt#N]\nSee docs/asks-follow-through.md for the review procedure.";
const MAX_ROWS = 10000;

export function parseAuditArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      owner: { type: "string", multiple: true },
      "omit-task": { type: "string", multiple: true },
      sample: { type: "string", default: "20" },
    },
  });
  const sample = Number(values.sample);
  if (!Number.isSafeInteger(sample) || sample < 1 || !/^[1-9]\d*$/.test(values.sample))
    throw new Error(HELP);
  const owners = (values.owner ?? []).map((pair): ReviewedOwner => {
    const match = /^(ask#[1-9]\d*)=(mt#[1-9]\d*)$/.exec(pair);
    if (!match?.[1] || !match[2]) throw new Error(HELP);
    return { ask: match[1], task: match[2] };
  });
  const omitTasks = values["omit-task"] ?? [];
  if (omitTasks.some((ref) => !/^mt#[1-9]\d*$/.test(ref))) throw new Error(HELP);
  return { owners, omitTasks, sample };
}

export function publicReport(
  snapshot: FollowThroughSnapshot,
  options: ReturnType<typeof parseAuditArgs>
) {
  const report = buildFollowThroughReport(snapshot, options);
  const { noOpenCitation, unresolvedParents } = report.asStored;
  return {
    ...report,
    unresolvedParents,
    sample: sampleAcrossAges(noOpenCitation, options.sample).map((row) => row.ref),
  };
}

/** Run within the caller's read-only project snapshot. */
export async function readAuditSnapshot(
  tx: Pick<PostgresJsDatabase, "select">,
  projectId: string
): Promise<FollowThroughSnapshot> {
  const rows = await tx
    .select({
      id: asks.id,
      shortId: asks.shortId,
      kind: asks.kind,
      state: asks.state,
      projectId: asks.projectId,
      parentTaskId: asks.parentTaskId,
      parentExists: sql<boolean>`${tasks.id} is not null`,
      parentStatus: sql<
        string | null
      >`case when ${tasks.projectId} = ${projectId} then ${tasks.status} end`,
      requestor: asks.requestor,
      title: asks.title,
      machineFiled: sql<boolean>`${asks.metadata}->>'commitMessage' is not null`,
      respondedAt: asks.respondedAt,
      options: asks.options,
      response: asks.response,
    })
    .from(asks)
    .leftJoin(tasks, eq(tasks.id, asks.parentTaskId))
    .where(
      and(
        eq(asks.projectId, projectId),
        inArray(asks.kind, [...DECISION_KINDS]),
        inArray(asks.state, ["responded", "closed"])
      )
    )
    .limit(MAX_ROWS + 1);
  if (rows.length > MAX_ROWS) throw new Error("Too many questions for a single snapshot");

  // The Ask itself supplies the parent id. Read only existence and the status of a
  // same-project parent. A different or absent project never yields task text or status.
  const parents = rows.flatMap((r) =>
    r.parentExists && r.parentTaskId
      ? [
          {
            id: r.parentTaskId,
            status: r.parentStatus,
            projectId: r.parentStatus === null ? null : projectId,
          },
        ]
      : []
  );
  const open = notInArray(tasks.status, [...TERMINAL_TASK_STATUS_VALUES]);
  const linked = await tx
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      spec: specs.content,
    })
    .from(tasks)
    .leftJoin(specs, and(eq(tasks.id, specs.taskId), open))
    .where(and(eq(tasks.projectId, projectId), open))
    .limit(MAX_ROWS + 1);
  if (linked.length > MAX_ROWS) throw new Error("Too many tasks for a single snapshot");

  // For each candidate, only ids with the same first eight characters can cause
  // ambiguity. Search those prefixes across every kind and state in the project.
  const prefixes = [...new Set(rows.map((row) => row.id.slice(0, PREFIX_CHARS)))];
  const related = await tx
    .select({ id: asks.id })
    .from(asks)
    .where(
      and(
        eq(asks.projectId, projectId),
        inArray(sql`substr(cast(${asks.id} as text), 1, ${PREFIX_CHARS})`, prefixes)
      )
    )
    .limit(MAX_ROWS + 1);
  if (related.length > MAX_ROWS) throw new Error("Too many identifiers for a single snapshot");
  return {
    projectId,
    asks: rows.map((r) => ({
      ...r,
      respondedAt: r.respondedAt?.toISOString() ?? null,
    })),
    parents,
    relatedAskIds: related.map((row) => row.id),
    openTasks: linked.filter((task) => isOpenStatus(task.status)),
  };
}

async function loadSnapshot(): Promise<FollowThroughSnapshot> {
  if (shouldAutoMigrate())
    throw new Error("Read-only audit requires automatic migrations to be off");
  const { connection, persistence } = await bootstrapPersistence("Ask follow-through");
  try {
    return await connection.transaction(
      async (tx) => {
        const scope = await resolveReadScope(
          { workspace: process.cwd() },
          tx,
          "Ask follow-through"
        );
        if (scope.kind !== "scoped") throw new Error("Unresolved project");
        return readAuditSnapshot(tx, scope.scope);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  } finally {
    await persistence.close();
  }
}

async function main(args: string[]) {
  if (args.includes("--help")) {
    console.log(HELP);
    return;
  }
  const options = parseAuditArgs(args);
  const snapshot = await loadSnapshot();
  const result = publicReport(snapshot, options);
  console.log(JSON.stringify(result));
  if (result.asStored.refusedOwners.length || result.omittedNotFound.length) process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // Database errors can include the query and parameters. Never print these alongside the report.
    console.error(
      "Audit unavailable.",
      error instanceof Error ? error.name : "Unknown error",
      HELP
    );
    process.exitCode = 1;
  });
}
