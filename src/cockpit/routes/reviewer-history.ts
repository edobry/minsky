import type express from "express";
import { z } from "zod";
import { isAllProjects } from "@minsky/domain/project/scope";
import { ALL_PROJECTS_PARAM } from "../project-scope";
import { buildQueryRows, type QueryRowsFn } from "../widgets/reviewer-bot-status";
import { loadEvidence } from "../reviewer-history/queries";
import { historyRows, summarize, type HistoryRow } from "../reviewer-history/rows";

const repository = z
  .string()
  .max(256)
  .regex(/^[\w.-]+\/[\w.-]+$/);
const label = z.string().min(1).max(256);
const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
const filters = z.object({
  project: z.union([z.literal(ALL_PROJECTS_PARAM), repository]).optional(),
  repository: repository.optional(),
  pr: integer.pipe(z.number().positive().max(2147483647)).optional(),
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  period: z.enum(["24h", "7d", "30d"]).default("7d"),
  until: z.iso.datetime().optional(),
  offset: integer.default(0),
  limit: integer.pipe(z.number().positive().max(100)).default(50),
  provider: label.optional(),
  model: label.optional(),
  outcome: z
    .enum(["approve", "request_changes", "comment", "unknown", "skipped", "failure"])
    .optional(),
});
const hour = 3600000;
const day = 24 * hour;
const periods = { "24h": day, "7d": 7 * day, "30d": 30 * day };

export async function readReviewerHistory(input: unknown, query: QueryRowsFn, nowMs = Date.now()) {
  const f = filters.parse(input);
  const end = f.until ? Math.min(Date.parse(f.until), nowMs) : nowMs;
  const start = end - periods[f.period];
  const until = new Date(end).toISOString();
  const from = new Date(start).toISOString();
  const project = f.project === ALL_PROJECTS_PARAM ? undefined : f.project;
  const evidence = await loadEvidence(query, [
    from,
    until,
    project ?? null,
    f.repository ?? null,
    f.pr ?? null,
    f.sha ?? null,
  ]);
  const unavailable = Object.entries(evidence)
    .filter(([, value]) => value === null)
    .map(([name]) => name);
  if (!evidence.attempts) {
    return {
      status: "unavailable" as const,
      from,
      until,
      unavailable,
      rows: [] as HistoryRow[],
      total: null,
      totals: null,
      buckets: [],
    };
  }
  const rows = historyRows(evidence.attempts, evidence.findings ?? [], evidence.failures ?? [])
    .filter(
      (r) =>
        r.at >= from &&
        r.at < until &&
        (!project || r.repository === project) &&
        (!f.repository || r.repository === f.repository) &&
        (!f.pr || r.pr === f.pr) &&
        (!f.sha || r.sha === f.sha) &&
        (!f.model || r.model === f.model) &&
        (!f.provider || r.provider === f.provider) &&
        (!f.outcome || r.outcome === f.outcome)
    )
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  const width = f.period === "24h" ? hour : day;
  const groups = Array.from({ length: (end - start) / width }, (): HistoryRow[] => []);
  for (const r of rows) groups[Math.floor((Date.parse(r.at) - start) / width)]?.push(r);
  const known =
    evidence.failures !== null &&
    !f.model &&
    !f.provider &&
    (!f.outcome || f.outcome === "failure");
  const buckets = groups.map((group, i) => ({
    from: new Date(start + i * width).toISOString(),
    ...summarize(group, known),
  }));
  return {
    status: unavailable.length ? ("partial" as const) : ("available" as const),
    from,
    until,
    unavailable,
    total: rows.length,
    rows: rows.slice(f.offset, f.offset + f.limit),
    totals: summarize(rows, known),
    buckets,
  };
}
export type ReviewerHistory = Awaited<ReturnType<typeof readReviewerHistory>>;

export function mountReviewerHistoryRoutes(
  app: express.Express,
  load: () => Promise<QueryRowsFn> = buildQueryRows,
  clock: () => number = Date.now
) {
  app.get("/api/reviewer/history", async (req, res) => {
    const parsed = filters.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid reviewer history filters" });
      return;
    }
    const { project } = parsed.data;
    // The shared middleware falls back to all projects on lookup failure.
    if (
      project &&
      project !== ALL_PROJECTS_PARAM &&
      (!req.projectScope || isAllProjects(req.projectScope))
    ) {
      res.status(503).json({ error: "Reviewer project unavailable" });
      return;
    }
    try {
      // Use the production clock for the upper bound unless paging with an earlier until.
      res.json(await readReviewerHistory(req.query, await load(), clock()));
    } catch {
      // intentional-swallow: never forward provider or database details to the browser.
      res.status(503).json({ error: "Reviewer history unavailable" });
    }
  });
}
