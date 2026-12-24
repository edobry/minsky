#!/usr/bin/env bun
/**
 * Scores one run of `replay-missed-faults.ts`, or compares two row by row. Calls no model
 * and changes nothing.
 *
 *   bun services/reviewer/scripts/compare-missed-faults.ts <label>
 *   bun services/reviewer/scripts/compare-missed-faults.ts <label> <other label>
 */

import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { MissedFaultRow } from "../src/missed-faults-corpus";
import {
  compareReplays,
  formatComparison,
  formatScore,
  readReviewResults,
  readRunInfo,
  runDifferences,
  scoreReplay,
  type ReplayStore,
} from "../src/missed-faults-scoring";
import { readCorpus, runStore } from "./replay-missed-faults";

/** The text for one or two runs. Refuses a run that was made with another corpus. */
export function describeRuns(
  runs: readonly { label: string; store: ReplayStore }[],
  corpus: { rows: readonly MissedFaultRow[]; hash: string }
): string {
  const scored = runs.map(({ label, store }) => {
    const info = readRunInfo(store);
    if (info === null) throw new Error(`There is no run with the label "${label}"`);
    if (info.corpusHash !== corpus.hash) {
      throw new Error(`The run "${label}" was made with another version of the corpus`);
    }
    const results = readReviewResults(store);
    return {
      label,
      info,
      results,
      heading: `${label}: ${info.provider} ${info.model}, effort ${info.effort}`,
      score: scoreReplay(corpus.rows, results),
    };
  });
  const [first, second] = scored;
  if (first === undefined) throw new Error("No run given");
  if (second === undefined) return `${first.heading}\n${formatScore(first.score)}`;
  const differences = runDifferences(first, second);
  return [
    first.heading,
    second.heading,
    `The runs differ in: ${differences.join(", ") || "nothing"}`,
    formatComparison(compareReplays(first.score, second.score), {
      first: first.label,
      second: second.label,
    }),
  ].join("\n");
}

function main(labels: readonly string[]): void {
  if (labels.length < 1 || labels.length > 2) {
    throw new Error("usage: compare-missed-faults.ts <label> [<other label>]");
  }
  const runs = labels.map((label) => ({ label, store: runStore(label) }));
  console.log(describeRuns(runs, readCorpus()));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err: unknown) {
    console.error(getLoggableErrorSummary(err));
    process.exit(1);
  }
}
