#!/usr/bin/env bun
/**
 * Read only. Before asking, check the current task and its immediate links.
 * --details is for private inspection. Never paste that output into a public artifact.
 * Historical measurements use today's links and exclude later answers.
 */
import "reflect-metadata";
import { parseArgs } from "node:util";
import { and, desc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { shouldAutoMigrate } from "@minsky/domain/persistence/providers/postgres-provider";
import { resolveReadScope } from "@minsky/domain/project/read-scope";
import { asksTable as asks, type AskRecord } from "@minsky/domain/storage/schemas/ask-schema";
import {
  tasksTable as tasks,
  taskSpecsTable as specs,
} from "@minsky/domain/storage/schemas/task-embeddings";
import {
  taskRelationshipsTable as edges,
  PARENT_RELATIONSHIP_TYPE,
} from "@minsky/domain/storage/schemas/task-relationships";
import { bootstrapPersistence } from "./lib/backfill-common";
import {
  findPriorDecisions,
  linkedIds,
  measureFanOut,
  renderPriorDecisions,
  snapshotSource,
  type LinkedTask,
  type PriorDecisionReport,
  type Question,
} from "./lib/ask-prior-decisions";

const HELP =
  "bun scripts/asks-prior-decisions.ts --task mt#N [--exclude-ask ask#N] [--details] | --measure N --until <UTC timestamp>";
const MAX_ROWS = 10000;
const MAX_SAMPLE = 100;

export function parseLookupArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      task: { type: "string" },
      "exclude-ask": { type: "string" },
      details: { type: "boolean" },
      measure: { type: "string" },
      until: { type: "string" },
    },
  });
  const { task, details, measure, until } = values;
  const excludeAsk = values["exclude-ask"];
  if (task !== undefined) {
    if (
      !/^mt#[1-9]\d*$/.test(task) ||
      measure !== undefined ||
      until !== undefined ||
      (excludeAsk !== undefined && !/^ask#[1-9]\d*$/.test(excludeAsk))
    ) {
      throw new Error(HELP);
    }
    return { taskId: task, excludeAsk, details: details ?? false };
  }
  if (
    !measure ||
    !/^[1-9]\d*$/.test(measure) ||
    Number(measure) > MAX_SAMPLE ||
    !until ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(until) ||
    !Number.isFinite(Date.parse(until)) ||
    new Date(until).toISOString().slice(0, 19) !== until.slice(0, 19) ||
    excludeAsk !== undefined ||
    details !== undefined
  )
    throw new Error(HELP);
  return { size: Number(measure), until: new Date(until) };
}

interface Readers {
  roots(ids: string[]): Promise<LinkedTask[]>;
  links(ids: string[]): Promise<LinkedTask[]>;
  questions(ids: string[], refs: string[]): Promise<Question[]>;
}

/** Batch the whole sample. Nothing inside the later graph walk can call the database. */
export async function lookupBatch(ids: string[], readers: Readers) {
  const keys = [...new Set(ids)];
  if (!keys.length) return snapshotSource([], []);
  const roots = await readers.roots(keys);
  const read = new Set(roots.map((t) => t.id));
  const next = linkedIds(roots, "task").filter((id) => !read.has(id));
  const linked = next.length ? await readers.links(next) : [];
  const all = [...roots, ...linked];
  const records = await readers.questions(
    all.map((t) => t.id),
    linkedIds(all, "ask")
  );
  return snapshotSource(all, records);
}

export function displayLookup(report: PriorDecisionReport, details: boolean) {
  if (details) return renderPriorDecisions(report);
  const { taskId, complete, tasksRead, gaps, decisions, leftOut } = report;
  return JSON.stringify({
    taskId,
    complete,
    tasksRead,
    gaps,
    decisions: decisions.map(
      ({ ref, status, kind, createdAt, answeredAt, foundThrough, warnings }) => ({
        ref,
        status,
        kind,
        createdAt,
        answeredAt,
        foundThrough,
        warnings,
      })
    ),
    leftOut,
  });
}

const fields = {
  id: asks.id,
  shortId: asks.shortId,
  kind: asks.kind,
  state: asks.state,
  projectId: asks.projectId,
  parentTaskId: asks.parentTaskId,
  routingTarget: asks.routingTarget,
  requestor: asks.requestor,
  title: asks.title,
  question: asks.question,
  createdAt: asks.createdAt,
  respondedAt: asks.respondedAt,
  closedAt: asks.closedAt,
  response: asks.response,
  options: asks.options,
  metadata: asks.metadata,
};

function limited<T>(rows: T[]): T[] {
  if (rows.length > MAX_ROWS) throw new Error("Too many linked records");
  return rows;
}

// Keep the original response object. Its sibling note can narrow the selected option.
function asQuestion(row: Pick<AskRecord, keyof Question>): Question {
  return {
    ...row,
    kind: row.kind as Question["kind"],
    state: row.state as Question["state"],
    shortId: row.shortId ?? undefined,
    projectId: row.projectId ?? undefined,
    parentTaskId: row.parentTaskId ?? undefined,
    routingTarget: row.routingTarget ?? undefined,
    options: row.options ?? undefined,
    createdAt: row.createdAt.toISOString(),
    respondedAt: row.respondedAt?.toISOString(),
    closedAt: row.closedAt?.toISOString(),
    response: (row.response ?? undefined) as Question["response"],
  };
}

async function run(options: ReturnType<typeof parseLookupArgs>) {
  if (shouldAutoMigrate())
    throw new Error("Automatic migration is incompatible with read-only lookup");
  const { connection, persistence } = await bootstrapPersistence("Ask prior decisions");
  try {
    return await connection.transaction(
      async (tx) => {
        const scope = await resolveReadScope(
          { workspace: process.cwd() },
          tx,
          "Ask prior decisions"
        );
        if (scope.kind !== "scoped") throw new Error("Unresolved project");
        const project = scope.scope;
        const parent = eq(edges.type, PARENT_RELATIONSHIP_TYPE);
        const readTasks = async (ids: string[], includeParents: boolean) => {
          const parents = tx
            .select({ id: edges.toTaskId })
            .from(edges)
            .where(and(parent, inArray(edges.fromTaskId, ids)));
          const match = inArray(tasks.id, ids);
          return limited(
            await tx
              .select({
                id: tasks.id,
                projectId: tasks.projectId,
                parentId: edges.toTaskId,
                spec: specs.content,
              })
              .from(tasks)
              .leftJoin(edges, and(eq(tasks.id, edges.fromTaskId), parent))
              .leftJoin(specs, eq(tasks.id, specs.taskId))
              .where(
                and(
                  eq(tasks.projectId, project),
                  includeParents ? or(match, inArray(tasks.id, parents)) : match
                )
              )
              .limit(MAX_ROWS + 1)
          );
        };
        const readers: Readers = {
          roots: (ids) => readTasks(ids, true),
          links: (ids) => readTasks(ids, false),
          async questions(ids, refs) {
            const short = refs.filter((ref) => ref.startsWith("ask#"));
            const uuids = refs.filter((ref) => !ref.startsWith("ask#"));
            const rows = await tx
              .select(fields)
              .from(asks)
              .where(
                and(
                  eq(asks.projectId, project),
                  or(
                    inArray(asks.parentTaskId, ids),
                    inArray(asks.shortId, short),
                    inArray(asks.id, uuids)
                  )
                )
              )
              .limit(MAX_ROWS + 1);
            return limited(rows).map(asQuestion);
          },
        };
        if (options.taskId !== undefined) {
          const source = await lookupBatch([options.taskId], readers);
          const report = await findPriorDecisions(options.taskId, source, {
            excludeAsk: options.excludeAsk,
          });
          return { text: displayLookup(report, options.details), incomplete: !report.complete };
        }
        const filings = (
          await tx
            .select(fields)
            .from(asks)
            .where(
              and(
                eq(asks.projectId, project),
                lt(asks.createdAt, options.until),
                eq(asks.routingTarget, "operator"),
                isNotNull(asks.parentTaskId),
                inArray(asks.kind, ["direction.decide", "authorization.approve"]),
                inArray(asks.state, ["routed", "suspended", "closed", "responded"]),
                sql`${asks.metadata}->>'commitMessage' is null`,
                sql`${asks.title} !~* '(^[[:space:]]*\\[[^]]*probe|live probe|test only|test by.*please ignore)'`,
                sql`${asks.requestor} !~* 'live-(probe|verification)'`
              )
            )
            .orderBy(desc(asks.createdAt), desc(asks.id))
            .limit(options.size)
        ).map(asQuestion);
        const source = await lookupBatch(
          filings.flatMap((f) => (f.parentTaskId ? [f.parentTaskId] : [])),
          readers
        );
        const counts = await measureFanOut(filings, source);
        return {
          text: JSON.stringify({ ...counts, requested: options.size, until: options.until }),
          incomplete: false,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  } finally {
    await persistence.close();
  }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(HELP);
    return;
  }
  const result = await run(parseLookupArgs(args));
  console.log(result.text);
  if (result.incomplete) process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // A database error may include the query and its parameters. Keep the failure explicit.
    console.error(
      "Lookup incomplete.",
      error instanceof Error ? error.name : "Unknown error",
      HELP
    );
    process.exitCode = 1;
  });
}
