import { z } from "zod";
import { sameRepoRef, type ChangesetRepoRef } from "@minsky/shared/changeset-id";
import type { QueryRowsFn } from "../widgets/reviewer-bot-status";
import { head, number, type Head, type QueuePull } from "./github";

// One statement and snapshot for the entire batch. Use only real PR triggers. A synthetic
// held request has different semantics. Neither payloads nor error text leave the database.
// The received_at index bounds the input independently of how long an old PR has been open.
// concurrent_inflight counts as traffic but cannot displace the attempt it overlapped.
// Look up indexed columns by exact spelling. Only the canonical row joins webhook
// events, which already compare case-insensitively within the bounded date range.
export const activityQuery = `WITH keys AS (
 SELECT k.*, coalesce(stored_owner, owner) AS lookup_owner,
   coalesce(stored_repo, repo) AS lookup_repo
 FROM jsonb_to_recordset($1::text::jsonb)
 AS k(owner text, repo text, pr integer, sha text, opened timestamptz,
   stored_owner text, stored_repo text)
), wanted AS (
 SELECT DISTINCT owner, repo, pr, sha, opened FROM keys
), attempts AS (
 SELECT k.owner, k.repo, k.pr, k.sha, w.id, w.received_at,
   coalesce(w.processed_at, w.received_at) AS delivery,
   CASE
     WHEN w.outcome = 'failed_at_reviewer' THEN
       CASE
         WHEN w.error_details->>'message' = 'concurrent_inflight' THEN 'duplicate'
         WHEN w.error_details->>'message' LIKE 'Tier 1 (human-authored). %'
           OR w.error_details->>'message' LIKE 'Tier 2 (co-authored). Tier-2 review is not enabled%'
           OR w.error_details->>'message' LIKE 'No tier hint found in PR body.%review skipped.'
           THEN 'skipped'
         WHEN w.error_details->>'stage' = 'reviewer' THEN 'failed'
         ELSE 'unknown'
       END
     WHEN w.outcome = 'failed_at_tier_resolve' THEN 'failed'
     ELSE w.outcome::text
   END AS outcome
 FROM reviewer_webhook_events w JOIN wanted k
 ON lower(w.body #>> '{repository,owner,login}') = lower(k.owner)
 AND lower(w.body #>> '{repository,name}') = lower(k.repo)
 AND w.body #>> '{pull_request,number}' = k.pr::text
 AND w.body #>> '{pull_request,head,sha}' = k.sha
 WHERE w.event_type = 'pull_request' AND w.outcome <> 'failed_at_signature'
 AND w.received_at >= $2::timestamptz AND w.received_at >= k.opened
 AND w.body->>'action' IN ('opened', 'synchronize', 'reopened', 'ready_for_review')
), events AS (
 SELECT owner, repo, pr, sha, delivery, outcome,
   count(*) OVER by_head AS deliveries,
   count(*) FILTER (WHERE outcome = 'duplicate') OVER by_head AS duplicates,
   max(delivery) OVER by_head AS latest_delivery,
   row_number() OVER (by_head ORDER BY (outcome = 'duplicate'), received_at DESC, id) AS position
 FROM attempts
 WINDOW by_head AS (PARTITION BY owner, repo, pr, sha)
), markers AS (
 -- One indexed probe per spelling. Two rows suffice to reject an ambiguous marker.
 SELECT k.owner, k.repo, k.pr, k.sha,
   max(i.acquired_at) AS acquired, max(i.expires_at) AS expires,
   max(f.last_failure_at) AS failure, max(f.consecutive_count) AS failures,
   bool_or(f.circuit_open) AS circuit
 FROM keys k
 LEFT JOIN LATERAL (
   SELECT owner, acquired_at, expires_at FROM reviewer_inflight_reviews
   WHERE owner = k.lookup_owner AND repo = k.lookup_repo
   AND pr_number = k.pr AND head_sha = k.sha LIMIT 2
 ) i ON true
 LEFT JOIN LATERAL (
   SELECT owner, last_failure_at, consecutive_count, circuit_open FROM reviewer_submission_failures
   WHERE owner = k.lookup_owner AND repo = k.lookup_repo
   AND pr_number = k.pr AND head_sha = k.sha LIMIT 2
 ) f ON true
 GROUP BY k.owner, k.repo, k.pr, k.sha
 HAVING count(i.owner) <= 1 AND count(f.owner) <= 1
), posts AS (
 SELECT k.owner, k.repo, k.pr, k.sha,
   min(m.pr_owner) AS stored_owner, min(m.pr_repo) AS stored_repo,
   CASE WHEN count(*) = 1 AND min(m.iteration_index) > 0 THEN min(m.iteration_index) END AS iteration
 FROM keys k JOIN reviewer_convergence_metrics m
 ON m.pr_owner = k.lookup_owner AND m.pr_repo = k.lookup_repo
 AND m.pr_number = k.pr AND m.head_sha = k.sha
 GROUP BY k.owner, k.repo, k.pr, k.sha
), findings AS (
 SELECT DISTINCT ON (p.owner, p.repo, p.pr, p.sha, f.natural_key)
   p.owner, p.repo, p.pr, p.sha, f.file, f.line, f.severity, f.disposition
 FROM posts p JOIN reviewer_findings f
 ON f.pr_owner = p.stored_owner AND f.pr_repo = p.stored_repo
 AND f.pr_number = p.pr AND f.head_sha = p.sha AND f.round = p.iteration
 ORDER BY p.owner, p.repo, p.pr, p.sha, f.natural_key, f.created_at DESC, f.id
), ranked AS (
 SELECT *, row_number() OVER (PARTITION BY owner, repo, pr, sha
 ORDER BY (severity = 'BLOCKING') DESC, file, line) AS position FROM findings
), locations AS (
 SELECT owner, repo, pr, sha,
 jsonb_agg(jsonb_build_object('file', file, 'line', line, 'severity', severity,
 'disposition', disposition) ORDER BY position) AS findings
 FROM ranked WHERE position <= 21 GROUP BY owner, repo, pr, sha
)
SELECT k.owner, k.repo, k.pr, k.sha, m.acquired, m.expires, m.failure, m.failures, m.circuit,
 e.delivery, e.outcome, e.deliveries::int AS deliveries,
 coalesce(e.duplicates, 0)::int AS duplicates, e.latest_delivery,
 CASE WHEN k.opened < $2::timestamptz THEN $2::timestamptz END AS since,
 p.iteration, coalesce(l.findings, '[]'::jsonb) AS findings
FROM wanted k
LEFT JOIN events e ON e.owner = k.owner AND e.repo = k.repo
 AND e.pr = k.pr AND e.sha = k.sha AND e.position = 1
JOIN markers m ON m.owner = k.owner AND m.repo = k.repo AND m.pr = k.pr AND m.sha = k.sha
LEFT JOIN posts p ON p.owner = k.owner AND p.repo = k.repo AND p.pr = k.pr AND p.sha = k.sha
LEFT JOIN locations l ON l.owner = k.owner AND l.repo = k.repo AND l.pr = k.pr AND l.sha = k.sha`;

const identity = z.object({
  owner: z.string(),
  repo: z.string(),
  pr: number,
  sha: head,
});
// Drizzle leaves PostgreSQL timestamptz values as text. Convert only its explicit
// numeric offsets (through ±15:59) and let the ISO schema check the calendar and clock.
const postgresTimestamp =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)([+-](?:0\d|1[0-5]))(:\d{2})?$/;
const timestampText = z
  .string()
  .transform((value) => {
    const match = postgresTimestamp.exec(value);
    if (!match) return value;
    const [, date, time, hours, minutes = ":00"] = match;
    return `${date}T${time}${hours}${minutes}`;
  })
  .pipe(z.string().datetime({ offset: true }))
  .pipe(z.coerce.date());
const timestamp = z
  .union([z.date(), timestampText])
  .transform((date) => date.toISOString())
  .nullable();
const finding = z.object({
  file: z.string(),
  line: z.number().int().nullable(),
  severity: z.string(),
  disposition: z.string().nullable(),
});
const evidence = identity.extend({
  acquired: timestamp,
  expires: timestamp,
  failure: timestamp,
  failures: z.number().int().nonnegative().nullable(),
  circuit: z.boolean().nullable(),
  delivery: timestamp,
  outcome: z
    .enum([
      "received",
      "tier_resolved",
      "reviewer_called",
      "review_submitted",
      "skipped",
      "duplicate",
      "failed",
      "unknown",
    ])
    .nullable(),
  deliveries: number.nullable(),
  duplicates: z.number().int().nonnegative(),
  latest_delivery: timestamp,
  since: timestamp,
  iteration: number.nullable(),
  findings: z.array(finding),
});

type Evidence = z.infer<typeof evidence>;

export function headKey(item: Head) {
  return `${item.owner.toLowerCase()}/${item.repo.toLowerCase()}#${item.pr}@${item.sha}`;
}

// Webhooks carry the canonical GitHub spelling. A manual retrigger may have used
// the project registration or a lowercase slug. Keep these bounded index probes
// distinct, and count matches across spellings before assigning any evidence.
function activityKeys(pull: QueuePull, repositories: readonly ChangesetRepoRef[]) {
  const { owner, repo, pr, sha, createdAt: opened } = pull;
  const canonical = { owner, repo, pr, sha, opened };
  const stored = repositories.find((value) => sameRepoRef(value, pull));
  const lowercase = { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
  const seen = new Set([`${owner}/${repo}`]);
  const aliases = [stored, lowercase].flatMap((ref) => {
    if (!ref) return [];
    const slug = `${ref.owner}/${ref.repo}`;
    if (seen.has(slug)) return [];
    seen.add(slug);
    return [{ ...canonical, stored_owner: ref.owner, stored_repo: ref.repo }];
  });
  return [canonical, ...aliases];
}

export async function activity(
  pulls: QueuePull[],
  load: () => Promise<QueryRowsFn>,
  since: string,
  repositories: readonly ChangesetRepoRef[]
) {
  const records = new Map<string, Evidence>();
  let unavailable = false;
  if (!pulls.length) return { records, unavailable };
  try {
    const query = await load();
    const wanted = pulls.flatMap((pull) => activityKeys(pull, repositories));
    const rows = await query(activityQuery, [JSON.stringify(wanted), since], () => {
      unavailable = true;
    });
    if (unavailable) return { records, unavailable };
    const duplicates = new Set<string>();
    for (const row of rows) {
      const parsed = evidence.safeParse(row);
      if (!parsed.success) continue;
      const key = headKey(parsed.data);
      if (records.has(key)) duplicates.add(key);
      records.set(key, parsed.data);
    }
    for (const key of duplicates) records.delete(key);
  } catch {
    // intentional-swallow: report a failed batch separately without exposing SQL diagnostics.
    records.clear();
    unavailable = true;
  }
  return { records, unavailable };
}

const count = z.number().int().nonnegative();
const pass = z.object({
  index: count,
  role: z.enum(["primary", "fallback", "second"]),
  parentIndex: count.nullable(),
  mode: z.enum(["initial", "verification"]).nullable(),
  scope: z.enum(["full", "incremental"]).nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  coverage: z.enum(["complete", "partial", "skipped", "unknown"]),
  supplied: count,
  total: count.nullable(),
  unit: z.enum(["chunks", "diff"]),
  truncated: z.boolean().nullable(),
  calls: count,
  retries: count.optional(),
  outcome: z.enum(["returned", "interrupted", "skipped"]),
});
const passIdentity = identity.extend({ iteration: number });
const passRow = passIdentity.extend({
  passes: z
    .array(pass)
    .nonempty()
    .refine(
      (items) =>
        new Set(items.map((item) => item.index)).size === items.length &&
        items.every((item) => item.total === null || item.supplied <= item.total)
    ),
});

export type PassKey = Head & { iteration: number };
export type OptionalRead = <T>(read: () => Promise<T>) => Promise<T>;
export type LoadPasses = (keys: PassKey[], optional?: OptionalRead) => Promise<readonly unknown[]>;
export type Pass = z.infer<typeof pass>;

export function passKey(item: PassKey) {
  return `${headKey(item)}/${item.iteration}`;
}

export async function passEvidence(
  keys: PassKey[],
  load?: LoadPasses,
  spelling: "github" | "recorded" = "github",
  optional?: OptionalRead
) {
  const records = new Map<string, Pass[] | null>();
  if (!load || keys.length === 0) return { records, unavailable: false };
  const wanted = new Map(keys.map((value) => [passKey(value), value]));
  let unavailable = false;
  try {
    for (const row of await load(keys, optional)) {
      // Check uniqueness before inspecting the payload. A malformed sibling is still
      // a second candidate for the same review, regardless of its position in the batch.
      const match = passIdentity.safeParse(row);
      if (!match.success) {
        unavailable = true;
        continue;
      }
      const key = passKey(match.data);
      const target = wanted.get(key);
      if (!target) continue;
      // History pairs a stored post and timing by exact spelling. A differently
      // cased sibling is ambiguous there, even if GitHub accepts either spelling.
      const ambiguous =
        spelling === "recorded" &&
        (target.owner !== match.data.owner || target.repo !== match.data.repo);
      const parsed = passRow.safeParse(row);
      if (records.has(key) || ambiguous || !parsed.success) {
        records.set(key, null);
        unavailable = true;
        continue;
      }
      records.set(key, parsed.data.passes);
    }
  } catch {
    // intentional-swallow: report a failed reader separately from no recorded passes.
    records.clear();
    unavailable = true;
  }
  return { records, unavailable };
}
