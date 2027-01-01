import type { Pass } from "../reviewer-queue/activity";
import { listPriceUsd } from "./list-price";

type Raw = Record<string, unknown>;
type Join = "matched" | "ambiguous" | "unmatched" | "head-only";
type Verdict = "approve" | "request_changes" | "comment";
type Outcome = Verdict | "failure" | "skipped" | "unknown";
function verdict(value: unknown): Outcome {
  return value === "approve" || value === "request_changes" || value === "comment"
    ? value
    : "unknown";
}
function key(r: Raw) {
  return JSON.stringify([r.owner, r.repo, r.pr, r.sha, r.iteration]);
}
function optional(value: unknown) {
  return value == null ? null : Number(value);
}
function timestamp(raw: Raw) {
  return (raw.at instanceof Date ? raw.at : new Date(String(raw.at))).toISOString();
}
function row(r: Raw, join: Join, outcome: Outcome, timing?: Raw, findings?: number) {
  const model = typeof timing?.model === "string" ? timing.model : null;
  const input = optional(timing?.input);
  const output = optional(timing?.output);
  const cached = optional(timing?.cached);
  return {
    id: String(r.id),
    repository: `${r.owner}/${r.repo}`,
    branch: r.source === "post" && typeof r.branch === "string" && r.branch ? r.branch : null,
    pr: Number(r.pr),
    sha: String(r.sha),
    iteration: join === "head-only" ? null : optional(r.iteration),
    at: timestamp(r),
    timingAt: timing ? timestamp(timing) : null,
    join,
    outcome,
    source: join === "head-only" ? "failure" : r.source === "post" ? "post" : "timing",
    provider: typeof timing?.provider === "string" ? timing.provider : null,
    model,
    executionMs: outcome === "skipped" ? null : optional(timing?.ms),
    findings: findings ?? null,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
    reasoningTokens: optional(timing?.reasoning),
    // The Reviewer stores no cost for a review that ran on a subscription plan.
    estimatedUsd: optional(timing?.cost) ?? listPriceUsd({ model, input, cached, output }),
  };
}
export type HistoryRow = Omit<ReturnType<typeof row>, "branch"> & {
  branch?: string | null;
  passes?: Pass[] | null;
};

// Keep the two streams separate when the same iteration has multiple candidates.
// Rows are evidence records, not a count of distinct runs.
export function historyRows(
  records: Raw[],
  counts: Raw[],
  failures: Raw[],
  from: string,
  until: string
): HistoryRow[] {
  const groups = new Map<string, { posts: Raw[]; timings: Raw[] }>();
  for (const r of records) {
    const id = key(r);
    const group = groups.get(id) ?? { posts: [], timings: [] };
    if (r.source === "post") group.posts.push(r);
    else group.timings.push(r);
    groups.set(id, group);
  }
  const findings = new Map(counts.map((r) => [key(r), Number(r.count)]));
  const rows = failures.map((r) => row(r, "head-only", "failure"));
  for (const [id, { posts, timings }] of groups) {
    const matched = posts.length === 1 && timings.length === 1 && Number(posts[0]?.iteration) > 0;
    const ambiguous = posts.length > 1 || timings.length > 1;
    for (const post of posts) {
      const timing = matched ? timings[0] : undefined;
      const postAt = timestamp(post);
      if (timing && (postAt < from || postAt >= until)) {
        rows.push(row(timing, "matched", verdict(post.verdict), timing));
        continue;
      }
      const timingAt = timing ? timestamp(timing) : null;
      const included = timingAt !== null && timingAt >= from && timingAt < until;
      rows.push(
        row(
          post,
          matched ? "matched" : ambiguous ? "ambiguous" : "unmatched",
          verdict(post.verdict),
          included ? timing : undefined,
          posts.length === 1 ? findings.get(id) : undefined
        )
      );
    }
    if (!matched) {
      for (const timing of timings) {
        const skipped = timing.iteration === 0;
        rows.push(
          row(
            timing,
            ambiguous && !skipped ? "ambiguous" : "unmatched",
            skipped ? "skipped" : "unknown",
            timing
          )
        );
      }
    }
  }
  return rows;
}

function sum(values: (number | null)[]) {
  const known = values.filter((v) => v !== null);
  return { samples: known.length, total: known.length ? known.reduce((a, b) => a + b, 0) : null };
}

function execution(rows: HistoryRow[]) {
  const values = rows
    .map((r) => r.executionMs)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  function percentile(p: number) {
    if (!values.length) return null;
    const index = (values.length - 1) * p;
    const lo = values[Math.floor(index)];
    const hi = values[Math.ceil(index)];
    if (lo === undefined || hi === undefined) return null;
    return lo + (hi - lo) * (index - Math.floor(index));
  }
  return { samples: values.length, median: percentile(0.5), p95: percentile(0.95) };
}

export function summarize(rows: HistoryRow[], failuresAvailable: boolean, timings: HistoryRow[]) {
  const count = (outcome: Outcome) =>
    rows.filter(
      (r) =>
        r.outcome === outcome &&
        (r.source === "post" ||
          outcome === "failure" ||
          outcome === "skipped" ||
          outcome === "unknown")
    ).length;
  const approve = count("approve"),
    requestChanges = count("request_changes"),
    comment = count("comment");
  const models = new Map<
    string,
    { provider: string | null; model: string | null; samples: number }
  >();
  for (const { provider, model } of timings) {
    if (!model && !provider) continue;
    const id = JSON.stringify([provider, model]);
    models.set(id, { provider, model, samples: (models.get(id)?.samples ?? 0) + 1 });
  }
  return {
    posted: approve + requestChanges + comment,
    approve,
    requestChanges,
    comment,
    unknown: count("unknown"),
    skipped: count("skipped"),
    retainedFailures: failuresAvailable ? count("failure") : null,
    historicalFailures: null,
    executionMs: execution(timings),
    requestToPostMs: null,
    findings: sum(rows.map((r) => r.findings)),
    models: [...models.values()],
    inputTokens: sum(timings.map((r) => r.inputTokens)),
    outputTokens: sum(timings.map((r) => r.outputTokens)),
    cachedTokens: sum(timings.map((r) => r.cachedTokens)),
    reasoningTokens: sum(timings.map((r) => r.reasoningTokens)),
    estimatedUsd: sum(timings.map((r) => r.estimatedUsd)),
    billedUsd: null,
  };
}
