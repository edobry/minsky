import { sql, type SQL } from "drizzle-orm";
import type { ReviewerDb } from "./db/client";
import { reviewEvidenceTable } from "./db/schemas/review-evidence-schema";
import { log } from "./logger";
import type { CallReviewerFn } from "./review-output-validation";

type Mode = "initial" | "verification";
type Scope = "full" | "incremental";
type Role = "primary" | "fallback" | "second";

/**
 * Count distinct prompt units acknowledged by a provider return, never
 * comprehension, validation or a posted verdict. The denominator is the
 * chunk plan for this pass's selected scope, or one single-pass diff.
 * Failed calls alone cannot establish delivery. A retry of the same unit
 * increments calls but cannot cover another unit. Nothing per-file persists.
 */
export class PassEvidence {
  private mode: Mode | null = null;
  private scope: Scope | null = null;
  private total: number | null = null;
  private unit: "chunks" | "diff" = "diff";
  private truncated: boolean | null = null;
  private calls = 0;
  private readonly attempted = new Set<number>();
  private readonly supplied = new Set<number>();
  private readonly providers = new Set<string>();
  private readonly models = new Set<string>();
  outcome: "returned" | "interrupted" | "skipped" = "interrupted";

  constructor(
    readonly index: number,
    readonly role: Role,
    readonly parentIndex: number | null
  ) {}

  plan(mode: Mode, scope: Scope, known: boolean, truncated: boolean) {
    this.mode = mode;
    this.scope = scope;
    this.total = known ? 1 : null;
    this.truncated = truncated;
  }

  chunks(count: number) {
    this.unit = "chunks";
    if (this.total !== null) this.total = count;
  }

  markTruncated() {
    this.truncated = true;
  }

  observe(call: CallReviewerFn, index = 0): CallReviewerFn {
    return async (...args) => {
      this.calls++;
      this.attempted.add(index);
      const output = await call(...args);
      this.supplied.add(index);
      this.providers.add(output.provider);
      this.models.add(output.model);
      return output;
    };
  }

  private coverage() {
    if (this.outcome === "skipped") return "skipped";
    if (!this.supplied.size) return "unknown";
    if (this.truncated) return "partial";
    if (this.total === null) return "unknown";
    return this.supplied.size === this.total ? "complete" : "partial";
  }

  snapshot() {
    const [model] = this.models;
    return {
      index: this.index,
      role: this.role,
      parentIndex: this.parentIndex,
      mode: this.mode,
      scope: this.scope,
      outcome: this.outcome,
      provider: this.providers.size === 1 ? ([...this.providers][0] ?? null) : null,
      model: this.models.size === 1 && model && /^[\w./:@-]{1,128}$/.test(model) ? model : null,
      calls: this.calls,
      retries: this.calls - this.attempted.size,
      unit: this.unit,
      supplied: this.supplied.size,
      total: this.total,
      truncated: this.truncated,
      coverage: this.coverage(),
    };
  }
}

export interface ReviewEvidence {
  runId: string;
  prOwner: string;
  prRepo: string;
  prNumber: number;
  headSha: string | null;
  iterationIndex: number | null;
  passes: ReturnType<PassEvidence["snapshot"]>[];
}

// A returned pass wins over an interrupted one. Compare its coverage before
// looking at any counts. The whole attempt wins or loses, never a union.
function progress(passes: SQL, other: SQL) {
  const last = sql`(${passes}-> -1)`;
  const previous = sql`(${passes}-> -2)`;
  const coverage = (pass: SQL) => sql`case (${pass}->>'coverage')
    when 'complete' then 2 when 'partial' then 1 else 0 end`;
  return sql`(
    case when (${last}->>'outcome') = 'returned' then 1 else 0 end,
    ${coverage(last)},
    ${coverage(previous)},
    case when cast(${passes}->0->>'calls' as integer) > 0 then 1 else 0 end,
    ${comparableCount(last, sql`(${other}-> -1)`)},
    ${comparableCount(sql`(${passes}->0)`, sql`(${other}->0)`)}
  )`;
}

// An unknown denominator or different plan gives both sides a tie here.
function comparableCount(pass: SQL, other: SQL) {
  return sql`case when
    (${pass}->>'unit') = (${other}->>'unit') and
    (${pass}->>'total') = (${other}->>'total') and
    (${pass}->>'scope') = (${other}->>'scope') and
    (${pass}->>'mode') = (${other}->>'mode') and
    (${pass}->>'role') = (${other}->>'role')
    then cast(${pass}->>'supplied' as integer) else 0 end`;
}

export class ReviewRunEvidence {
  readonly passes: [PassEvidence, ...PassEvidence[]] = [new PassEvidence(0, "primary", null)];
  headSha: string | null = null;
  iterationIndex: number | null = null;

  next(role: Role, parentIndex: number) {
    const pass = new PassEvidence(this.passes.length, role, parentIndex);
    this.passes.push(pass);
    return pass;
  }

  // One bounded insert after the review, even if a route or prompt throws.
  // A process killed before this point leaves unknown evidence, as on old builds.
  async save(
    prOwner: string,
    prRepo: string,
    prNumber: number,
    deliveryId: string,
    db?: ReviewerDb,
    record?: (row: ReviewEvidence) => Promise<void>,
    unavailable: (fields: Pick<ReviewEvidence, "prOwner" | "prRepo" | "prNumber">) => void = (
      fields
    ) => log.warn("reviewer.pass_evidence_unavailable", fields)
  ) {
    if (!record && !db) return;
    try {
      const delivery = !deliveryId || deliveryId === "unknown" ? crypto.randomUUID() : deliveryId;
      const runId = new Bun.CryptoHasher("sha256")
        .update(JSON.stringify([prOwner, prRepo, prNumber, this.headSha, delivery]))
        .digest("hex");
      const row = {
        runId,
        prOwner,
        prRepo,
        prNumber,
        headSha: this.headSha,
        iterationIndex: this.iterationIndex,
        passes: this.passes.map((pass) => pass.snapshot()),
      };
      if (record) return await record(row);
      if (!db) return;
      // A concurrent duplicate can skip and finish before the lease holder.
      // Prefer actual work over a skip and a returned final pass over an
      // interruption, including a fallback or second opinion. Keep ties.
      const incoming = sql`excluded.passes`;
      const stored = sql`${reviewEvidenceTable.passes}`;
      await db
        .insert(reviewEvidenceTable)
        .values(row)
        .onConflictDoUpdate({
          target: reviewEvidenceTable.runId,
          set: {
            passes: sql`excluded.passes`,
            headSha: row.headSha,
            iterationIndex: row.iterationIndex,
          },
          setWhere: sql`${progress(incoming, stored)} > ${progress(stored, incoming)}`,
        });
    } catch {
      // Database errors can contain the query and its parameters.
      try {
        await unavailable({ prOwner, prRepo, prNumber });
      } catch {
        // intentional-swallow: the diagnostic sink must not override a posted
        // verdict or mask the exception that interrupted a review.
      }
    }
  }
}
