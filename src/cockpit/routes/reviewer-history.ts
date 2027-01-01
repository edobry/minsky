import type express from "express";
import { z } from "zod";
import { isAllProjects } from "@minsky/domain/project/scope";
import { ALL_PROJECTS_PARAM } from "../project-scope";
import { buildQueryRows, type QueryRowsFn } from "../widgets/reviewer-bot-status";
import { attachPasses } from "../reviewer-history/passes";
import type { OptionalRead } from "../reviewer-queue/activity";
import { loadEvidence } from "../reviewer-history/queries";
import { historyRows, summarize, type HistoryRow } from "../reviewer-history/rows";

const repository = z
  .string()
  .max(256)
  .regex(/^[\w.-]+\/[\w.-]+$/);
const label = z.string().min(1).max(256);
const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
const filters = z
  .object({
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
    snapshot: z.string().length(64).optional(),
    limit: integer.pipe(z.number().positive().max(100)).default(50),
    provider: label.optional(),
    model: label.optional(),
    passes: z.literal("1").optional(),
    branch: label.optional(),
    lens: z.enum(["initial", "verification"]).optional(),
    observedProvider: label.optional(),
    observedModel: label.optional(),
    postedFrom: z.iso.datetime().optional(),
    overview: z.string().length(64).optional(),
    outcome: z
      .enum(["approve", "request_changes", "comment", "unknown", "skipped", "failure"])
      .optional(),
  })
  .refine((f) => !f.offset || Boolean(f.until && f.snapshot), "Paging requires until and snapshot");
const hour = 3600000;
const day = 24 * hour;
const periods = { "24h": day, "7d": 7 * day, "30d": 30 * day };

// A missing label is uncertain only if the rest of that same pass could match.
// One confirmed match resolves the record even if another pass is unknown.
function matchesObservedPass(row: HistoryRow, f: z.infer<typeof filters>): boolean | null {
  if (!row.passes) return null;
  let unknown = false;
  for (const pass of row.passes) {
    if (pass.outcome === "skipped" || !pass.calls) continue;
    const labels = [
      [f.lens, pass.mode],
      [f.observedProvider, pass.provider],
      [f.observedModel, pass.model],
    ];
    if (labels.some(([wanted, actual]) => wanted && actual && wanted !== actual)) continue;
    if (labels.some(([wanted, actual]) => wanted && !actual)) unknown = true;
    else return true;
  }
  return unknown ? null : false;
}

export async function readReviewerHistory(
  input: unknown,
  query: QueryRowsFn,
  nowMs = Date.now(),
  optional?: OptionalRead
) {
  const f = filters.parse(input);
  const end = f.until ? Math.min(Date.parse(f.until), nowMs) : nowMs;
  const start = end - periods[f.period];
  const width = f.period === "24h" ? hour : day;
  const selected = f.postedFrom ? Date.parse(f.postedFrom) : null;
  if (
    selected !== null &&
    (selected < start || selected >= end || (selected - start) % width !== 0)
  ) {
    throw new InvalidIntervalError("Invalid posting interval");
  }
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
  type Coverage = Awaited<ReturnType<typeof attachPasses>>;
  const noData = (passes?: Coverage) => ({
    enrichment: passes ? { passes, titles: false as const } : undefined,
    snapshot: null,
    status: "unavailable" as const,
    from,
    until,
    unavailable,
    rows: [] as HistoryRow[],
    total: null,
    totals: null,
    buckets: [],
  });
  if (!evidence.attempts) return noData();
  const population = historyRows(
    evidence.attempts,
    evidence.findings ?? [],
    evidence.failures ?? [],
    from,
    until
  ).filter(
    (r) =>
      r.at >= from &&
      r.at < until &&
      (!project || r.repository === project) &&
      (!f.repository || r.repository === f.repository) &&
      (!f.pr || r.pr === f.pr) &&
      (!f.sha || r.sha === f.sha)
  );
  const byPass = Boolean(f.lens || f.observedModel || f.observedProvider);
  const passes = f.passes || byPass ? await attachPasses(population, query, optional) : undefined;
  if (passes && passes !== "available") {
    unavailable.push("passes");
    if (byPass) return noData(passes);
  }
  const inBar = (r: HistoryRow) =>
    selected === null ||
    (r.source === "post" &&
      r.outcome !== "unknown" &&
      Date.parse(r.at) >= selected &&
      Date.parse(r.at) < selected + width);
  const uncertain: HistoryRow[] = [];
  const rows = population
    .filter(
      (r) =>
        (!f.branch || r.branch?.toLowerCase().includes(f.branch.toLowerCase())) &&
        (!f.model || r.model === f.model) &&
        (!f.provider || r.provider === f.provider) &&
        (!f.outcome || r.outcome === f.outcome)
    )
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    .filter((row) => {
      if (!byPass) return true;
      const match = matchesObservedPass(row, f);
      if (match === null) uncertain.push(row);
      return match === true;
    });
  const unclassified = uncertain.filter(inBar).length;
  // Totals and buckets span the entire period even when the list is narrowed to one bar.
  const periodUnclassified = uncertain.length;
  if (periodUnclassified) unavailable.push("observed identity");
  const overview = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        from,
        until,
        project,
        f.repository,
        f.pr,
        f.sha,
        f.model,
        f.provider,
        f.outcome,
        f.branch,
        f.lens,
        f.observedProvider,
        f.observedModel,
        passes,
        unavailable,
        uncertain,
        rows,
      ])
    )
    .digest("hex");
  const snapshot = f.postedFrom
    ? new Bun.CryptoHasher("sha256").update(JSON.stringify([overview, f.postedFrom])).digest("hex")
    : overview;
  if ((f.overview && f.overview !== overview) || (f.snapshot && f.snapshot !== snapshot)) {
    throw new HistoryChangedError("History changed");
  }
  // Keep the full overview when drilling into a bar. A bar counts posted verdicts
  // only. The list uses that very population, including across page boundaries.
  const visible = rows.filter(inBar);
  const groups = Array.from({ length: (end - start) / width }, () => ({
    events: [] as HistoryRow[],
    timings: [] as HistoryRow[],
  }));
  const timings = rows.filter((r) => r.timingAt !== null);
  for (const r of rows) {
    groups[Math.floor((Date.parse(r.at) - start) / width)]?.events.push(r);
    if (r.timingAt) groups[Math.floor((Date.parse(r.timingAt) - start) / width)]?.timings.push(r);
  }
  const known =
    evidence.failures !== null &&
    !f.model &&
    !f.provider &&
    !byPass &&
    !f.branch &&
    (!f.outcome || f.outcome === "failure");
  const buckets = groups.map((group, i) => ({
    from: new Date(start + i * width).toISOString(),
    ...summarize(group.events, known, group.timings),
  }));
  return {
    status: unavailable.length ? ("partial" as const) : ("available" as const),
    from,
    until,
    unavailable,
    enrichment: passes
      ? {
          passes,
          titles: false as const,
          ...(unclassified ? { unclassified } : {}),
          ...(periodUnclassified ? { periodUnclassified } : {}),
        }
      : undefined,
    total: visible.length,
    rows: visible.slice(f.offset, f.offset + f.limit),
    snapshot,
    totals: summarize(rows, known, timings),
    buckets,
  };
}
type Result = Awaited<ReturnType<typeof readReviewerHistory>>;
// Older servers and cached pages predate the opt-in pass source.
type WithOptionalEvidence<T> = T extends Result
  ? Omit<T, "enrichment"> & { enrichment?: T["enrichment"] }
  : never;
export type ReviewerHistory = WithOptionalEvidence<Result>;

class InvalidIntervalError extends Error {}

class HistoryChangedError extends Error {}

// Match the status widget's DB deadline. The pass probe and lookup follow the
// three base reads, leaving room for the other widgets in the 15-connection pool.
const readDeadlineMs = 15_000;

export function deadline(ms: number) {
  const elapsed = Promise.withResolvers<void>();
  const timer = setTimeout(() => elapsed.resolve(), ms);
  return { elapsed: elapsed.promise, clear: () => clearTimeout(timer) };
}

// Queue snapshots expire after one read window, including transport time.
// Reserve the second half for delivery and display without shortening the base read.
export function createQueueListGate(start = deadline) {
  return createHistoryGate(start, readDeadlineMs / 2);
}

export function createHistoryGate(start = deadline, optionalBudgetMs?: number) {
  let busy = false;
  return async function run<T>(read: (optional: OptionalRead) => Promise<T>) {
    if (busy) return null;
    busy = true;
    const timer = start(readDeadlineMs);
    const early = optionalBudgetMs === undefined ? undefined : start(optionalBudgetMs);
    let expired = false;
    const deadlineReached = timer.elapsed.then(() => null);
    const cutoff = early ? Promise.race([early.elapsed, timer.elapsed]) : timer.elapsed;
    const optionalDone = cutoff.then(() => {
      expired = true;
    });
    // Optional operations are sequential. Never start another one after expiry.
    let pending: Promise<unknown> | undefined;
    const optional: OptionalRead = async (operation) => {
      if (!expired) {
        const current = operation();
        pending = current;
        await Promise.race([current, optionalDone]);
        if (!expired) return current;
      }
      throw new Error("Pass evidence timed out");
    };
    const release = () => {
      busy = false;
    };
    const work = Promise.resolve()
      .then(() => read(optional))
      .finally(() => {
        // A timeout releases the caller, not the running SQL. A late result
        // never reaches the row assembler or mutates the response.
        if (pending) void pending.then(release, release);
        else release();
      });
    try {
      // Once the base is ready, let the optional query report its own
      // timeout through the ordinary unavailable-source path.
      return await Promise.race([work, deadlineReached.then(() => (pending ? work : null))]);
    } finally {
      timer.clear();
      early?.clear();
    }
  };
}
const runHistory = createHistoryGate();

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
      const result = await runHistory(async (optional) =>
        readReviewerHistory(req.query, await load(), clock(), optional)
      );
      if (!result) {
        res.status(503).json({ error: "Reviewer history busy or timed out" });
        return;
      }
      res.json(result);
    } catch (err) {
      if (err instanceof InvalidIntervalError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof HistoryChangedError) {
        res.status(409).json({
          code: "history_changed",
          error: "History changed. Restart from the first page.",
        });
        return;
      }
      // intentional-swallow: never forward provider or database details to the browser.
      res.status(503).json({ error: "Reviewer history unavailable" });
    }
  });
}
