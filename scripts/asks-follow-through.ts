#!/usr/bin/env bun
/**
 * Read-only audit for the project containing the current directory. Prints references and counts.
 * Run with --owner only after reading the cited task and confirming that it carries the answer.
 * --omit-task compares the same snapshot without that task. It changes nothing in the database.
 */
import "reflect-metadata";
import { parseArgs } from "node:util";
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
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
  isOpenStatus,
  sampleAcrossAges,
  type FollowThroughSnapshot,
  type ReviewedOwner,
} from "./lib/ask-follow-through";

const HELP =
  "bun scripts/asks-follow-through.ts [--sample 20] [--owner ask#N=mt#N] [--omit-task mt#N]";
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
  const { noOpenCitation, citedOnly } = report.asStored;
  return {
    ...report,
    unresolvedParents: [...noOpenCitation, ...citedOnly]
      .filter((r) => r.parentState === "unknown")
      .map((r) => r.ref),
    sample: sampleAcrossAges(
      noOpenCitation.filter((r) => r.parentState !== "unknown"),
      options.sample
    ).map((row) => row.ref),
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
        const projectId = scope.scope;
        const rows = await tx
          .select({
            id: asks.id,
            shortId: asks.shortId,
            kind: asks.kind,
            state: asks.state,
            projectId: asks.projectId,
            parentTaskId: asks.parentTaskId,
            requestor: asks.requestor,
            title: asks.title,
            machineFiled: sql<boolean>`${asks.metadata}->>'commitMessage' is not null`,
            respondedAt: asks.respondedAt,
            options: asks.options,
            response: asks.response,
          })
          .from(asks)
          .where(
            and(
              eq(asks.projectId, projectId),
              inArray(asks.kind, [...DECISION_KINDS]),
              inArray(asks.state, ["responded", "closed"])
            )
          )
          .limit(MAX_ROWS + 1);
        if (rows.length > MAX_ROWS) throw new Error("Too many questions for a single snapshot");

        const parents = [
          ...new Set(rows.flatMap((row) => (row.parentTaskId ? [row.parentTaskId] : []))),
        ];
        const open = notInArray(tasks.status, ["DONE", "CLOSED"]);
        const linked = await tx
          .select({
            id: tasks.id,
            title: tasks.title,
            status: tasks.status,
            projectId: tasks.projectId,
            spec: specs.content,
          })
          .from(tasks)
          .leftJoin(specs, and(eq(tasks.id, specs.taskId), open))
          .where(
            and(
              eq(tasks.projectId, projectId),
              or(open, isNull(tasks.status), inArray(tasks.id, parents))
            )
          )
          .limit(MAX_ROWS + 1);
        if (linked.length > MAX_ROWS) throw new Error("Too many tasks for a single snapshot");
        return {
          projectId,
          asks: rows.map((r) => ({ ...r, respondedAt: r.respondedAt?.toISOString() ?? null })),
          parents: linked,
          openTasks: linked.filter((task) => isOpenStatus(task.status)),
        };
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
