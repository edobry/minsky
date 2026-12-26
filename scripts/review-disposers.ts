#!/usr/bin/env bun
/**
 * The disposer panel `/calibration-review` reads (mt#5046 SC3).
 *
 * A registry nothing reads is the `work-completion.mdc §Invocation path` failure: the feature
 * exists, its tests pass, and it produces nothing. This is the consumer — it iterates
 * `DISPOSER_REGISTRY` and renders one panel per enrolled disposer, so a review pass gets the
 * citation distribution WITHOUT an agent writing a bespoke query. That "without a bespoke
 * query" clause is the point: the 2026-09-09 finding took thirty seconds to produce and nobody
 * produced it for two months, because producing it required someone to think of it.
 *
 * ## What it prints, and what it deliberately does not
 *
 * Counts and distributions only. Whether a citation actually GRANTS the action it was used to
 * authorize is a judgement, and it stays with the reviewer — the same split the evaluation-loop
 * RFC makes when it keeps early-phase metrics judgment-free. A word-level "grant vocabulary"
 * regex was tried against production and returns 111 of 1,724, every one a quote DISCUSSING
 * authorization rather than conferring it. Shipping that as a metric would hand the reviewer a
 * number that looks like a finding and is not one.
 *
 * ## Modes
 *
 *   bun scripts/review-disposers.ts [--sql-only]  # preview without connecting
 *   bun scripts/review-disposers.ts --execute     # read DATABASE_URL in a read-only transaction
 *
 * Exit codes: 0 success, 1 database or aggregate error, 2 invalid input or registry.
 */
import postgres from "postgres";
import { z } from "zod";
import {
  DISPOSER_REGISTRY,
  hasReviewTriple,
  type DisposerRegistration,
} from "../packages/domain/src/ask/disposer-registry";

const EXECUTE = "--execute";
const SQL_ONLY = "--sql-only";
const POPULATIONS = ["machine", "agent"] as const;
const count = z.string().regex(/^\d+$/);
const aggregates = z.array(
  z.strictObject({
    entry_no: z.number().int().nonnegative().lt(DISPOSER_REGISTRY.length),
    population: z.enum(POPULATIONS),
    records: count,
    distinct_citations: count.nullable(),
  })
);
type Aggregate = z.infer<typeof aggregates>[number];

/** A single statement over static registry SQL. No argument or URL enters the statement. */
export function panelSql(entries: readonly DisposerRegistration[]): string {
  return entries
    .map(
      ({ populationQuery }, index) =>
        `select ${index} as entry_no, q.* from (${populationQuery.sql}) q`
    )
    .join("\nunion all\n");
}

async function readPanel(url: string, statement: string): Promise<unknown> {
  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    return await client.begin("read only", (tx) => tx.unsafe(statement));
  } finally {
    await client.end({ timeout: 5 });
  }
}

function renderEntry(entry: DisposerRegistration, rows?: Aggregate[]): string {
  const lines: string[] = [];
  lines.push(`## ${entry.id}`);
  lines.push(`  site      : ${entry.file} → ${entry.symbol}`);
  if (entry.decidedIn) lines.push(`  decided in: ${entry.decidedIn}`);
  lines.push(`  disposes  : ${entry.disposes.join(", ")}`);
  lines.push(`  cadence   : ${entry.reviewCadence}`);

  if (entry.eventStream.eventType) {
    lines.push(`  events    : ${entry.eventStream.eventType}`);
    if (entry.eventStream.gap) lines.push(`  ⚠ coverage: ${entry.eventStream.gap}`);
  } else {
    // Not a formatting nicety: an unemitted stream is the finding, and a panel that rendered it
    // as a blank would reproduce the invisibility this registry exists to remove.
    lines.push(`  events    : NONE EMITTED`);
    lines.push(`  ⚠ gap     : ${entry.eventStream.gap ?? "(undeclared — registry is malformed)"}`);
  }

  lines.push(`  separates : ${entry.populationQuery.separates.join(" | ")}`);
  const query = entry.populationQuery;
  if (!query.isolable) {
    lines.push(`  not isolable: ${query.reason}`);
    lines.push(`  context only: ${query.context}`);
  }
  if (!rows) {
    lines.push(`  query     : ${query.sql};`);
  } else {
    for (const population of POPULATIONS) {
      const row = rows.find((r) => r.population === population);
      const citations = row?.distinct_citations;
      const detail = citations == null ? "" : `, distinct citations: ${citations}`;
      lines.push(`  ${population} rows: ${row?.records ?? "0"}${detail}`);
    }
  }
  return lines.join("\n");
}

function validAddress(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname, pathname } = new URL(url);
  return (
    ["postgres:", "postgresql:"].includes(protocol) && !!hostname && /^\/[^/]+$/.test(pathname)
  );
}

export async function runReview(
  args: readonly string[],
  databaseUrl: string | undefined,
  read: typeof readPanel
): Promise<{ code: number; report: string }> {
  if (args.length > 1 || (args.length === 1 && ![SQL_ONLY, EXECUTE].includes(args[0] ?? ""))) {
    return { code: 2, report: `Usage: bun scripts/review-disposers.ts [${SQL_ONLY} | ${EXECUTE}]` };
  }
  const malformed = DISPOSER_REGISTRY.filter((e) => !hasReviewTriple(e));
  if (malformed.length > 0 || DISPOSER_REGISTRY.length === 0) {
    return {
      code: 2,
      report: `Invalid disposer registry: ${malformed.map((e) => e.id).join(", ") || "empty"}`,
    };
  }

  let rows: Aggregate[] | undefined;
  if (args[0] === EXECUTE) {
    const url = databaseUrl?.trim();
    if (!url || !validAddress(url)) {
      return {
        code: 2,
        report: `${EXECUTE} requires a Postgres DATABASE_URL with host and database.`,
      };
    }
    try {
      rows = aggregates.parse(await read(url, panelSql(DISPOSER_REGISTRY)));
    } catch {
      // Do not print driver or validation errors. They can contain credentials or raw values.
      return { code: 1, report: "Disposer review failed to read or validate the database counts." };
    }
  }

  const panels = DISPOSER_REGISTRY.map((entry, index) =>
    renderEntry(
      entry,
      rows?.filter((row) => row.entry_no === index)
    )
  );
  const unemitted = DISPOSER_REGISTRY.filter((e) => e.eventStream.eventType === null);
  const summary =
    `# Summary: ${DISPOSER_REGISTRY.length} enrolled, ${unemitted.length} emitting NO event ` +
    `(${unemitted.map((e) => e.id).join(", ") || "none"})`;
  const mode = rows
    ? "Read-only review of stored asks"
    : `Preview only. To run against the review database, set DATABASE_URL and use ${EXECUTE}.`;
  return { code: 0, report: [`# Disposer panel — ${mode}`, ...panels, summary].join("\n\n") };
}

if (import.meta.main) {
  const { code, report } = await runReview(
    process.argv.slice(2),
    process.env.DATABASE_URL,
    readPanel
  );
  if (code === 0) console.log(report);
  else console.error(report);
  process.exitCode = code;
}
