import type { QueryRowsFn } from "../widgets/reviewer-bot-status";
import {
  passEvidence,
  passKey,
  type LoadPasses,
  type OptionalRead,
  type PassKey,
} from "../reviewer-queue/activity";
import { maxRows } from "./queries";
import type { HistoryRow } from "./rows";

const probe = "SELECT to_regclass('public.reviewer_pass_evidence') IS NOT NULL AS available";
// Never join a replay without a positive iteration or select an arbitrary latest row.
// Look up the whole scoped population before applying any pass filter or pagination.
const batch = `WITH wanted AS (
  SELECT DISTINCT lower(owner) AS owner, lower(repo) AS repo, pr, sha, iteration
  FROM jsonb_to_recordset($1::text::jsonb)
    AS k(owner text, repo text, pr integer, sha text, iteration integer)
  WHERE iteration > 0
)
SELECT e.pr_owner AS owner, e.pr_repo AS repo, k.pr, k.sha, k.iteration, e.passes
FROM wanted k JOIN public.reviewer_pass_evidence e
 ON k.owner = lower(e.pr_owner) AND k.repo = lower(e.pr_repo)
 AND k.pr = e.pr_number AND k.sha = e.head_sha AND k.iteration = e.iteration_index
LIMIT ${maxRows + 1}`;

type Status = "available" | "missing" | "error" | "overflow" | "invalid";

const immediate: OptionalRead = (read) => read();

async function readBatch(query: QueryRowsFn, keys: PassKey[], optional = immediate) {
  let failed = false;
  function markFailure() {
    failed = true;
  }
  try {
    const check = await optional(() => query(probe, [], markFailure));
    if (failed || typeof check[0]?.available !== "boolean") return "error";
    if (!check[0].available) return "missing";
    if (!keys.length) return [];
    const rows = await optional(() => query(batch, [JSON.stringify(keys)], markFailure));
    if (failed) return "error";
    if (rows.length > maxRows) return "overflow";
    // The Drizzle connection can return JSONB as text. Decode before validation.
    return rows.map((row) => {
      if (typeof row.passes !== "string") return row;
      const passes: unknown = JSON.parse(row.passes);
      return { ...row, passes };
    });
  } catch {
    // intentional-swallow: expose availability without leaking database or JSON diagnostics.
    return "error";
  }
}

export function createPassLoader(load: () => Promise<QueryRowsFn>): LoadPasses {
  return async (keys, optional = immediate) => {
    const result = await readBatch(await optional(load), keys, optional);
    if (typeof result === "string") throw new Error("Pass evidence unavailable");
    return result;
  };
}

function keyOf(row: HistoryRow): PassKey | undefined {
  // An ambiguous or unpaired post does not identify a particular timed attempt.
  if (row.join !== "matched" || row.iteration === null || row.iteration <= 0) return;
  const [owner, repo, extra] = row.repository.split("/");
  if (!owner || !repo || extra !== undefined) return;
  return { owner, repo, pr: row.pr, sha: row.sha, iteration: row.iteration };
}

export async function attachPasses(
  rows: HistoryRow[],
  query: QueryRowsFn,
  optional?: OptionalRead
): Promise<Status> {
  const candidates = new Map<string, PassKey | null>();
  for (const row of rows) {
    row.passes = null;
    const value = keyOf(row);
    if (value) {
      const id = passKey(value);
      candidates.set(id, candidates.has(id) ? null : value);
    }
  }
  const keys = [...candidates.values()].filter((v) => v !== null);
  const result = await readBatch(query, keys, optional);
  if (typeof result === "string") return result;
  const evidence = await passEvidence(keys, async () => result, "recorded");
  for (const row of rows) {
    const key = keyOf(row);
    if (key) row.passes = evidence.records.get(passKey(key)) ?? null;
  }
  return evidence.unavailable || candidates.size !== keys.length ? "invalid" : "available";
}
