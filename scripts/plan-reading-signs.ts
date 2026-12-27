#!/usr/bin/env bun
/**
 * Does this plan get a second reading by another model? (/plan-task Step 4, the second reading)
 *
 *   bun scripts/plan-reading-signs.ts mt#123        signs for one task, and `read: yes|no`
 *   bun scripts/plan-reading-signs.ts --week        how many plans of the last 7 days have a sign
 *   bun scripts/plan-reading-signs.ts --week --days 14 --show
 *
 * `--week` counts implementation tasks created in the window that carry a spec with a
 * `## Success Criteria` section, which is what a planning pass works on. `--show` lists the ids
 * that have a sign. The count also prints candidate signs that were measured and NOT adopted, so
 * the choice of signs can be checked again later against a new week.
 *
 * Reads task rows from the project's own database through the configured persistence provider
 * and writes to stdout and stderr. It writes no file, changes no row, starts no process and
 * sends nothing anywhere else.
 *
 * Exit 0 = answered. Exit 1 = bad argument, or the task or the corpus could not be read.
 */

import "reflect-metadata";

import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";

import { getLoggableErrorSummary } from "@minsky/domain/errors";
import {
  PLAN_READING_SIGNS,
  inScopeText,
  planReadingSigns,
  specWithoutPlanningOutput,
} from "./lib/plan-reading-signs";

interface SpecRow {
  id: string;
  content: string;
}

/** Measured over the same weeks and left out; see the counts `--week` prints. */
const NOT_ADOPTED: Record<string, (spec: string) => boolean> = {
  "new-mechanism-word": (spec) =>
    /\bnew (?:\w+ )?(?:hook|guard|gate|detector|sweeper|daemon|watcher|poller|table|service|subsystem|mechanism|command|tool|endpoint|queue)\b/i.test(
      specWithoutPlanningOutput(spec)
    ),
  "hook-or-skill-in-scope": (spec) =>
    /\.minsky\/(?:hooks|skills)\//.test(inScopeText(specWithoutPlanningOutput(spec))),
  "eight-or-more-criteria": (spec) => {
    const section = /^##\s+Success Criteria\s*$([\s\S]*?)(?=^##\s)/im.exec(spec)?.[1] ?? "";
    return (section.match(/^\s*- \[[ x]\]/gim) ?? []).length >= 8;
  },
};

function fail(message: string): never {
  process.stderr.write(`plan-reading-signs: ${message}\n`);
  process.exit(1);
}

function isSpecRow(value: unknown): value is SpecRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row["id"] === "string" && typeof row["content"] === "string";
}

async function connect() {
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  const { createCliContainer } = await import("../src/composition/cli");
  const { PersistenceProvider } = await import("@minsky/domain/persistence/types");
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const container = await createCliContainer();
  await container.initialize();
  const persistence = container.has("persistence") ? container.get("persistence") : undefined;
  if (
    !persistence ||
    !(persistence instanceof PersistenceProvider) ||
    !persistence.capabilities.sql ||
    typeof persistence.getDatabaseConnection !== "function"
  ) {
    fail("this needs a SQL-capable persistence provider (Postgres)");
  }
  const db = await (persistence as SqlCapablePersistenceProvider).getDatabaseConnection();
  if (!db) fail("no database connection");
  return db;
}

async function fetchRows(where: { taskId: string } | { days: number }): Promise<SpecRow[]> {
  const { sql } = await import("drizzle-orm");
  const db = await connect();
  const rows =
    "taskId" in where
      ? await db.execute(sql`
          select t.id as id, s.content as content
          from tasks t join task_specs s on s.task_id = t.id
          where t.id = ${where.taskId}
        `)
      : await db.execute(sql`
          select t.id as id, s.content as content
          from tasks t join task_specs s on s.task_id = t.id
          where t.kind = 'implementation'
            and t.created_at >= now() - make_interval(days => ${where.days})
            and s.content ~* '(^|\\n)##\\s+Success Criteria'
        `);
  const candidates: unknown[] = Array.isArray(rows) ? rows : [];
  return candidates.filter(isSpecRow);
}

function reportOne(row: SpecRow): void {
  const verdict = planReadingSigns(row.content);
  process.stdout.write(
    `${row.id}\nsigns: ${verdict.signs.join(", ") || "none"}\nread: ${verdict.read ? "yes" : "no"}\n`
  );
}

function reportWeek(rows: SpecRow[], days: number, show: boolean): void {
  const verdicts = rows.map((row) => ({ id: row.id, ...planReadingSigns(row.content) }));
  const read = verdicts.filter((verdict) => verdict.read);
  const lines = [`plans in the last ${days} days: ${rows.length}`];
  for (const sign of PLAN_READING_SIGNS) {
    lines.push(`  ${sign}: ${verdicts.filter((verdict) => verdict.signs.includes(sign)).length}`);
  }
  lines.push(`with at least one sign (would be read): ${read.length}`);
  lines.push("measured and not adopted:");
  for (const [name, holds] of Object.entries(NOT_ADOPTED)) {
    lines.push(`  ${name}: ${rows.filter((row) => holds(row.content)).length}`);
  }
  if (show) {
    for (const verdict of read) lines.push(`${verdict.id}  ${verdict.signs.join(", ")}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const week = args.includes("--week");
  const show = args.includes("--show");
  const daysAt = args.indexOf("--days");
  const days = daysAt >= 0 ? Number(args[daysAt + 1]) : 7;
  if (!Number.isInteger(days) || days < 1) fail("--days takes a whole number of days");
  const taskId = args.find((arg) => /^[a-z]+#\d+$/.test(arg));

  if (week) {
    const rows = await fetchRows({ days });
    // No plan at all in a whole window means the query is wrong, not that the week was quiet.
    if (rows.length === 0) fail(`no plans found in the last ${days} days: check the query`);
    reportWeek(rows, days, show);
  } else if (taskId) {
    const [row] = await fetchRows({ taskId });
    if (!row) fail(`no spec found for ${taskId}`);
    reportOne(row);
  } else {
    fail("give a task id (mt#123) or --week");
  }
  process.exit(0);
}

main().catch((error: unknown) => {
  fail(getLoggableErrorSummary(error));
});
