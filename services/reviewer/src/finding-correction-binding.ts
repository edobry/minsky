/**
 * Bind a later correction note to an earlier BLOCKING finding in the same review (mt#7234).
 *
 * When the model emits a BLOCKING finding and later a separate NON-BLOCKING note at the
 * same file/line that explicitly retracts that objection, composition must not count the
 * retracted blocker toward reconcileEventWithBlockingCount.
 */

import type { ReviewToolCall, SubmitFindingArgs } from "./output-tools";

/** Site identity for pairing — lineEnd participates when present on both sides. */
export function findingSitesMatch(a: SubmitFindingArgs, b: SubmitFindingArgs): boolean {
  if (a.file !== b.file || a.line !== b.line) {
    return false;
  }
  const aEnd = a.lineEnd ?? a.line;
  const bEnd = b.lineEnd ?? b.line;
  return aEnd === bEnd;
}

/**
 * Text of a separate correction note that withdraws an earlier blocker at the same site.
 * Tight phrases only — ambiguous approval language must not retract a blocker.
 */
export const CORRECTION_OF_PRIOR_BLOCKER_PATTERN = new RegExp(
  [
    "\\bdisregard\\b",
    "\\bfalse positive\\b",
    "\\b(?:this|the) (?:finding|blocker|objection|claim) (?:was|is) (?:incorrect|wrong|mistaken|invalid)\\b",
    "\\b(?:incorrect|wrong) (?:finding|blocker|claim|assertion)\\b",
    "\\b(?:retract(?:ed|ing)?|withdraw(?:n|ing)?) (?:this|the) (?:finding|blocker|objection)\\b",
    "\\bno longer (?:applies|a blocker|blocking)\\b",
    "\\bwas a (?:misread|misinterpretation)\\b",
  ]
    .map((alt) => `(?:${alt})`)
    .join("|"),
  "i"
);

export function isCorrectionOfPriorBlockerText(summary: string, details: string): boolean {
  return CORRECTION_OF_PRIOR_BLOCKER_PATTERN.test(`${summary}\n${details}`);
}

export interface FindingCorrectionBinding {
  /** Index in the original `toolCalls` array of the retracted BLOCKING finding. */
  blockerToolCallIndex: number;
  /** Index of the later correction note. */
  correctionToolCallIndex: number;
  file: string;
  line: number;
}

const RETRACTION_MARKER = "[mt#7234: retracted by a later correction at the same site]";

/**
 * Downgrade exactly-identified BLOCKING findings that a later correction retracts.
 * Fails closed: multiple blockers at the same site are not auto-retracted.
 */
export function bindSameReviewFindingCorrections(toolCalls: ReviewToolCall[]): {
  toolCalls: ReviewToolCall[];
  bindings: FindingCorrectionBinding[];
} {
  const indexedFindings: Array<{
    toolCallIndex: number;
    args: SubmitFindingArgs;
  }> = [];

  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    if (tc?.name === "submit_finding") {
      indexedFindings.push({ toolCallIndex: i, args: tc.args });
    }
  }

  const retractedToolCallIndices = new Set<number>();
  const bindings: FindingCorrectionBinding[] = [];

  for (let fi = 0; fi < indexedFindings.length; fi++) {
    const correction = indexedFindings[fi];
    if (correction.args.severity !== "NON-BLOCKING") {
      continue;
    }
    if (!isCorrectionOfPriorBlockerText(correction.args.summary, correction.args.details)) {
      continue;
    }

    const priorBlockers = indexedFindings
      .slice(0, fi)
      .filter(
        (entry) =>
          entry.args.severity === "BLOCKING" &&
          findingSitesMatch(entry.args, correction.args) &&
          !retractedToolCallIndices.has(entry.toolCallIndex)
      );

    if (priorBlockers.length !== 1) {
      continue;
    }

    const blocker = priorBlockers[0];
    retractedToolCallIndices.add(blocker.toolCallIndex);
    bindings.push({
      blockerToolCallIndex: blocker.toolCallIndex,
      correctionToolCallIndex: correction.toolCallIndex,
      file: correction.args.file,
      line: correction.args.line,
    });
  }

  if (retractedToolCallIndices.size === 0) {
    return { toolCalls, bindings };
  }

  const corrected = toolCalls.map((tc, index) => {
    if (!retractedToolCallIndices.has(index) || tc.name !== "submit_finding") {
      return tc;
    }
    const details = tc.args.details.startsWith(RETRACTION_MARKER)
      ? tc.args.details
      : `${RETRACTION_MARKER}\n${tc.args.details}`;
    return {
      name: "submit_finding" as const,
      args: {
        ...tc.args,
        severity: "NON-BLOCKING" as const,
        details,
      },
    };
  });

  return { toolCalls: corrected, bindings };
}
