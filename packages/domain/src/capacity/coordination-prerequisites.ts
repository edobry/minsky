import type { WorkQueue, WorkRequirement } from "./work-reservations";

interface Prerequisite {
  readonly id: string;
  readonly revision: string;
}

/** The host declares the dependency independently of observations and of the
 * incumbent's answer. The reservation retains the declaration, so changing
 * or removing it cannot validate an earlier offer. */
export interface ComparisonQueue extends WorkQueue {
  readonly requirements: readonly (WorkRequirement & { readonly prerequisite?: Prerequisite })[];
}

export interface PrerequisiteEvidence extends Prerequisite {
  readonly jobId: string;
  readonly owner: string;
  readonly tenure: string;
  readonly scope?: string;
  readonly evidenceId: string;
  readonly observedAt: number;
  readonly validUntil: number;
  readonly state: "pending" | "satisfied";
}

function named(value: string) {
  return typeof value === "string" && value.trim() === value && value.length > 0;
}

// Match the owner and tenure used by admission's requirementFor before a
// pending fact can earn credit, even when admission never offers the job.
function matchesOperation(row: WorkRequirement, job: WorkQueue["input"]["jobs"][number]) {
  if (
    !named(row.owner) ||
    !named(row.tenure) ||
    !row.slots.every(named) ||
    new Set(row.slots).size !== row.slots.length
  )
    return false;
  const { work } = job;
  if (!work) return row.scope === undefined;
  const tenure =
    work.binding.kind === "holder" ? String(work.binding.tenure) : work.binding.reference;
  return (
    named(work.scope) &&
    work.scope === row.scope &&
    work.conversation === row.owner &&
    tenure === row.tenure
  );
}

export type PrerequisiteState = "held" | "missing" | "satisfied";

/** Only a known delay can count as an agreement with a hold. Both a delay
 * and uncertainty make this particular job unavailable for admission. */
export function checkPrerequisites(
  queue: ComparisonQueue,
  observations: readonly PrerequisiteEvidence[] = []
) {
  const dispositions = new Map<string, PrerequisiteState>();
  const now = queue.input.assessedAt;
  const jobs = queue.input.jobs.map((job) => {
    const rows = queue.requirements.filter((r) => r.jobId === job.jobId);
    if (!rows.some((r) => r.prerequisite !== undefined)) return job;
    const facts = observations.filter((f) => f.jobId === job.jobId);
    const row = rows[0];
    const required = row?.prerequisite;
    const fact = facts[0];
    const verified =
      rows.length === 1 &&
      row &&
      required &&
      facts.length === 1 &&
      fact &&
      queue.input.jobs.filter((entry) => entry.jobId === job.jobId).length === 1 &&
      matchesOperation(row, job) &&
      named(required.id) &&
      named(required.revision) &&
      named(queue.evidenceId) &&
      fact.owner === row.owner &&
      fact.tenure === row.tenure &&
      fact.scope === row.scope &&
      fact.id === required.id &&
      fact.revision === required.revision &&
      fact.evidenceId === queue.evidenceId &&
      Number.isSafeInteger(fact.observedAt) &&
      Number.isSafeInteger(fact.validUntil) &&
      fact.observedAt >= 0 &&
      fact.observedAt <= now &&
      now < fact.validUntil;
    if (verified && fact.state === "satisfied") {
      dispositions.set(job.jobId, "satisfied");
      return job;
    }
    dispositions.set(job.jobId, verified && fact.state === "pending" ? "held" : "missing");
    return { ...job, ready: false };
  });
  return {
    dispositions,
    queue: dispositions.size ? { ...queue, input: { ...queue.input, jobs } } : queue,
  };
}
