/**
 * Which findings in a combination are the combination's own.
 *
 * The base branch may be broken already. Then the pull request in hand is not the cause, and
 * refusing it would refuse every merge, the repair included. So what fails is looked at again on
 * the base alone, and only what is new counts. A test that fails once and passes when it runs again
 * by itself is a random failure and does not count either.
 */
import type { Finding, Outcome } from "./install";

const keyOf = ({ check, file }: Finding): string => `${check} ${file}`;

export interface Comparison {
  /** Only in the combination. With the details that are new, where some are not. */
  own: Finding[];
  /** The base has them too. */
  inherited: Finding[];
}

export function compareWithBase(combination: Finding[], base: Finding[]): Comparison {
  const known = new Map(base.map((finding) => [keyOf(finding), finding.details]));
  const own: Finding[] = [];
  const inherited: Finding[] = [];
  for (const finding of combination) {
    const before = new Set((known.get(keyOf(finding)) ?? []).map(({ id }) => id));
    const added = finding.details.filter(({ id }) => !before.has(id));
    if (added.length > 0) own.push({ ...finding, details: added });
    else inherited.push(finding);
  }
  return { own, inherited };
}

export function joinOutcomes(outcomes: Outcome[]): { findings: Finding[]; problems: string[] } {
  // Two type check projects can both read a file and report the same fault in it.
  const findings = new Map<string, Finding>();
  for (const finding of outcomes.flatMap((outcome) => outcome.findings)) {
    const details = new Map(
      [...(findings.get(keyOf(finding))?.details ?? []), ...finding.details].map((detail) => [
        detail.text,
        detail,
      ])
    );
    findings.set(keyOf(finding), { ...finding, details: [...details.values()] });
  }
  return {
    findings: [...findings.values()],
    problems: outcomes.flatMap(({ problem }) => problem ?? []),
  };
}

/** Runs the jobs, at most `most` at once. Results come back in the order of the jobs. */
export async function runJobs<T>(jobs: (() => Promise<T>)[], most: number): Promise<T[]> {
  const results: T[] = [];
  const waiting = [...jobs.entries()].values();
  const worker = async (): Promise<void> => {
    for (const [index, job] of waiting) results[index] = await job();
  };
  await Promise.all(Array.from({ length: most }, worker));
  return results;
}
