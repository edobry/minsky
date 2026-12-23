/**
 * Which findings in a combination are the combination's own.
 *
 * The base branch may be broken already. Then the pull request in hand is not the cause, and
 * refusing it would refuse every merge, the repair included. So what fails is looked at again on
 * the base alone, and only what is new counts. A test that fails once and passes when it runs again
 * by itself is a random failure and does not count either.
 */
import type { Detail, Finding, Outcome } from "./install";

const keyOf = ({ check, file }: Finding): string => `${check} ${file}`;

export interface Comparison {
  /** Only in the combination. With the details that are new, where some are not. */
  own: Finding[];
  /** The base has them too. */
  inherited: Finding[];
}

function countIds(details: Detail[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { id } of details) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

export function compareWithBase(combination: Finding[], base: Finding[]): Comparison {
  const known = new Map(base.map((finding) => [keyOf(finding), finding.details]));
  const own: Finding[] = [];
  const inherited: Finding[] = [];
  for (const finding of combination) {
    // Counted, because an id does not say which line: a second fault like the first is a new one.
    const before = countIds(known.get(keyOf(finding)) ?? []);
    const added = finding.details.filter(({ id }) => {
      const left = before.get(id) ?? 0;
      before.set(id, left - 1);
      return left <= 0;
    });
    if (added.length > 0) own.push({ ...finding, details: added });
    else inherited.push(finding);
  }
  return { own, inherited };
}

export function joinOutcomes(outcomes: Outcome[]): { findings: Finding[]; problems: string[] } {
  const findings = new Map<string, Finding>();
  for (const finding of outcomes.flatMap((outcome) => outcome.findings)) {
    const known = findings.get(keyOf(finding))?.details ?? [];
    // Two type check projects can both read a file and report the same fault in it. Within one
    // report, the same text twice is two faults.
    const texts = new Set(known.map(({ text }) => text));
    const details = [...known, ...finding.details.filter(({ text }) => !texts.has(text))];
    findings.set(keyOf(finding), { ...finding, details });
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
