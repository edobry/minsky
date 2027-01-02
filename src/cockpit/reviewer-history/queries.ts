import type { QueryRowsFn } from "../widgets/reviewer-bot-status";

// One extra row detects overflow. Do not publish totals over a clipped population.
export const maxRows = 10_000;
const bound = `LIMIT ${maxRows + 1}`;
const scope = `($3::text IS NULL OR owner || '/' || repo = $3)
 AND ($4::text IS NULL OR owner || '/' || repo = $4)
 AND ($5::integer IS NULL OR pr_number = $5)
 AND ($6::text IS NULL OR head_sha = $6)`;
const reviewScope = scope.replaceAll("owner || '/' || repo", "pr_owner || '/' || pr_repo");
const range = "created_at >= $1::timestamptz AND created_at < $2::timestamptz";
const key = "pr_owner, pr_repo, pr_number, head_sha, iteration_index";
const identity = "pr_owner AS owner, pr_repo AS repo, pr_number AS pr, head_sha AS sha";

// Include sibling records outside the window for attribution only. Filtering by model or
// date before checking multiplicity can turn a retry into a false one-to-one match.
const records = `WITH candidates AS (
 SELECT ${key} FROM review_timing WHERE ${range} AND ${reviewScope}
 UNION
 SELECT ${key} FROM reviewer_convergence_metrics WHERE ${range} AND ${reviewScope}
)
SELECT ${identity}, iteration_index AS iteration, id, created_at AS at,
 'timing' AS source, total_wall_clock_ms AS ms, provider, model, input_tokens AS input,
 output_tokens AS output, cached_tokens AS cached, reasoning_tokens AS reasoning,
 cost_usd AS cost, NULL::text AS verdict, NULL::text AS branch
FROM review_timing JOIN candidates USING (${key})
UNION ALL
SELECT ${identity}, iteration_index AS iteration, id, created_at AS at,
 'post', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, verdict, head_ref
FROM reviewer_convergence_metrics JOIN candidates USING (${key})
${bound}`;

// Group before matching. Missing evidence may also mean the best-effort writer failed.
const findings = `WITH posts AS (
 SELECT DISTINCT ${key} FROM reviewer_convergence_metrics WHERE ${range} AND ${reviewScope}
)
SELECT ${identity}, round AS iteration, count(*)::int AS count
FROM reviewer_findings JOIN posts USING (pr_owner, pr_repo, pr_number, head_sha)
WHERE round = iteration_index
GROUP BY pr_owner, pr_repo, pr_number, head_sha, round
${bound}`;

// A mutable circuit-breaker row has no iteration. Only its latest failure has a
// timestamp we can place without spreading the consecutive count across buckets.
const failures = `SELECT owner, repo, pr_number AS pr, head_sha AS sha, id, last_failure_at AS at
 FROM reviewer_submission_failures
 WHERE last_failure_at >= $1::timestamptz AND last_failure_at < $2::timestamptz AND ${scope}
 ${bound}`;

export async function loadEvidence(query: QueryRowsFn, params: unknown[]) {
  async function read(statement: string) {
    let failed = false;
    try {
      const rows = await query(statement, params, () => {
        failed = true;
      });
      return failed || rows.length > maxRows ? null : rows;
    } catch {
      // intentional-swallow: expose only source availability, never driver diagnostics.
      return null;
    }
  }
  const [attempts, counts, retained] = await Promise.all([
    read(records),
    read(findings),
    read(failures),
  ]);
  return { attempts, findings: counts, failures: retained };
}
