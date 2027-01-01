/**
 * Bind a later correction note to an earlier BLOCKING finding in the same review (mt#7234).
 *
 * This is an audited pre-composition step, not an aggregator relabel.
 * `composeReviewBody` / `reconcileEventWithBlockingCount` still never downgrade a
 * BLOCKING finding. Callers run this pass first and then compose the corrected
 * list, so the posted body, provenance, check run and blocking count see the
 * same severities.
 *
 * Fail closed: a correction that cannot be bound exactly leaves the blocker in
 * place and is reported as unbound so composition can make the contradiction
 * visible.
 */

import type { ReviewToolCall, SubmitFindingArgs } from "./output-tools";

/** Site identity for pairing — lineEnd and side participate when present. */
export function findingSitesMatch(a: SubmitFindingArgs, b: SubmitFindingArgs): boolean {
  if (a.file !== b.file || a.line !== b.line) {
    return false;
  }
  const aEnd = a.lineEnd ?? a.line;
  const bEnd = b.lineEnd ?? b.line;
  if (aEnd !== bEnd) {
    return false;
  }
  const aSide = a.side ?? "RIGHT";
  const bSide = b.side ?? "RIGHT";
  return aSide === bSide;
}

/**
 * A correction must name the earlier finding. Bare phrases such as
 * "false positive" or "disregard" are not enough — they appear in ordinary
 * defect prose and quoted source.
 */
export const CORRECTION_OF_PRIOR_BLOCKER_PATTERN = new RegExp(
  [
    "\\b(?:the )?(?:earlier|prior|previous|original) (?:blocking )?(?:finding|blocker|objection|claim|assertion) (?:was|is) (?:incorrect|wrong|mistaken|invalid)\\b",
    "\\b(?:retract(?:ed|ing)?|withdraw(?:n|ing)?) (?:the )?(?:earlier|prior|previous|original) (?:blocking )?(?:finding|blocker|objection)\\b",
    "\\bdisregard the (?:earlier|prior|previous|original) (?:finding|objection|blocker)\\b",
    "\\b(?:the )?(?:earlier|prior|previous) (?:finding|objection) (?:was|is) a (?:false positive|misread|misinterpretation)\\b",
  ].join("|"),
  "i"
);

const NEGATED_CORRECTION_PATTERN =
  /\bnot (?:a )?(?:false positive|incorrect|wrong|mistaken|invalid)\b|\bdo not (?:disregard|retract|withdraw)\b/i;

/** Fail closed on refusal, modality or doubt in the same note as a retraction match. */
const UNCERTAIN_OR_REFUSED_CORRECTION_PATTERN =
  /\b(?:cannot|can't|can not|never|whether|unclear|might|if)\b|\b(?:will not|won't|do not|don't|does not|doesn't|did not|didn't)\b|\bn't\b/i;

function stripQuotedAndCode(text: string): string {
  return text
    .replace(/`[^`]*`/g, " ")
    .replace(/"[^"]*"/g, " ")
    .replace(/'[^']*'/g, " ");
}

export function isCorrectionOfPriorBlockerText(summary: string, details: string): boolean {
  const raw = `${summary}\n${details}`;
  const visible = stripQuotedAndCode(raw);
  if (
    NEGATED_CORRECTION_PATTERN.test(visible) ||
    UNCERTAIN_OR_REFUSED_CORRECTION_PATTERN.test(visible)
  ) {
    return false;
  }
  return CORRECTION_OF_PRIOR_BLOCKER_PATTERN.test(visible);
}

export interface FindingCorrectionBinding {
  blockerToolCallIndex: number;
  correctionToolCallIndex: number;
  file: string;
  line: number;
}

export interface UnboundFindingCorrection {
  correctionToolCallIndex: number;
  file: string;
  line: number;
  reason: string;
}

export interface FindingCorrectionContext {
  /** Last conclude_review event, if any. REQUEST_CHANGES blocks retraction. */
  concludeEvent?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  /** Number of conclude_review calls. Binding requires exactly one. */
  concludeCount?: number;
  /** True when the review ran in chunked mode. Binding refuses across chunks. */
  chunkedReview?: boolean;
}

const RETRACTION_MARKER = "[mt#7234: retracted by a later correction at the same site]";

function lastConclude(toolCalls: readonly ReviewToolCall[]): {
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | undefined;
  count: number;
} {
  let count = 0;
  let event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | undefined;
  for (const tc of toolCalls) {
    if (tc.name === "conclude_review") {
      count += 1;
      event = tc.args.event;
    }
  }
  return { event, count };
}

/**
 * Downgrade exactly-identified BLOCKING findings that a later correction retracts.
 */
export function bindSameReviewFindingCorrections(
  toolCalls: ReviewToolCall[],
  context?: FindingCorrectionContext
): {
  toolCalls: ReviewToolCall[];
  bindings: FindingCorrectionBinding[];
  unbound: UnboundFindingCorrection[];
} {
  const derived = lastConclude(toolCalls);
  const concludeEvent = context?.concludeEvent ?? derived.event;
  const concludeCount = context?.concludeCount ?? derived.count;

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
  const unbound: UnboundFindingCorrection[] = [];

  const refuseAll = (reason: string): void => {
    for (let fi = 0; fi < indexedFindings.length; fi++) {
      const correction = indexedFindings[fi];
      if (correction === undefined) {
        continue;
      }
      if (correction.args.severity !== "NON-BLOCKING") {
        continue;
      }
      if (!isCorrectionOfPriorBlockerText(correction.args.summary, correction.args.details)) {
        continue;
      }
      unbound.push({
        correctionToolCallIndex: correction.toolCallIndex,
        file: correction.args.file,
        line: correction.args.line,
        reason,
      });
    }
  };

  if (context?.chunkedReview === true || concludeCount > 1) {
    refuseAll("chunked review: a correction cannot retract a finding from another pass");
    return { toolCalls, bindings, unbound };
  }
  if (concludeCount !== 1 || concludeEvent === undefined) {
    refuseAll("missing conclude_review: a retraction needs one supporting conclusion");
    return { toolCalls, bindings, unbound };
  }
  if (concludeEvent === "REQUEST_CHANGES") {
    refuseAll(
      "conclusion still requests changes, so the retraction is not independently supported"
    );
    return { toolCalls, bindings, unbound };
  }

  for (let fi = 0; fi < indexedFindings.length; fi++) {
    const correction = indexedFindings[fi];
    if (correction === undefined) {
      continue;
    }
    if (correction.args.severity !== "NON-BLOCKING") {
      continue;
    }
    if (!isCorrectionOfPriorBlockerText(correction.args.summary, correction.args.details)) {
      continue;
    }

    const priorBlockers = indexedFindings.slice(0, fi).filter((entry) => {
      return (
        entry.args.severity === "BLOCKING" &&
        findingSitesMatch(entry.args, correction.args) &&
        !retractedToolCallIndices.has(entry.toolCallIndex)
      );
    });

    if (priorBlockers.length !== 1) {
      const remainingBlocker = indexedFindings.some((entry) => entry.args.severity === "BLOCKING");
      if (remainingBlocker) {
        unbound.push({
          correctionToolCallIndex: correction.toolCallIndex,
          file: correction.args.file,
          line: correction.args.line,
          reason:
            priorBlockers.length === 0
              ? "no sole earlier BLOCKING finding at the same file, line, range and side"
              : "multiple earlier BLOCKING findings share this site",
        });
      }
      continue;
    }

    const blocker = priorBlockers[0];
    if (blocker === undefined) {
      continue;
    }
    retractedToolCallIndices.add(blocker.toolCallIndex);
    bindings.push({
      blockerToolCallIndex: blocker.toolCallIndex,
      correctionToolCallIndex: correction.toolCallIndex,
      file: correction.args.file,
      line: correction.args.line,
    });
  }

  if (retractedToolCallIndices.size === 0) {
    return { toolCalls, bindings, unbound };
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

  return { toolCalls: corrected, bindings, unbound };
}
