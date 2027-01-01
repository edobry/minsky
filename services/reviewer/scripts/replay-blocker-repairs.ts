/**
 * Offline replay scorer for a pre-review per-blocker fix/refutation check (mt#6847).
 *
 * Separates three concerns:
 * 1. `evaluatePreReviewChecklist`: binds each prior blocker to a revision-specific fix or
 *    evidence-backed refutation on the candidate head, independent of file churn and
 *    subsequent review verdicts.
 * 2. `evaluateFileOnlyBaseline`: flags prior blockers whose cited file is unchanged,
 *    counting missing diff or cited-file metadata separately.
 * 3. `replayBlockerRepairs`: scores both signals over adjacent reviewed revisions
 *    (CR->CR and CR->APPROVED alert-burden controls), accounts separately for repeated
 *    submitted reviews on the same revision, and credits a candidate round at most once
 *    only when every subsequent blocker is an adjudicated repeat catchable in advance.
 *
 * @example
 * ```ts
 * import { replayBlockerRepairs } from "./replay-blocker-repairs";
 *
 * const report = replayBlockerRepairs([{
 *   prId: "SYN-1", priorReviewId: "rev-1", priorVerdict: "CHANGES_REQUESTED",
 *   priorHeadSha: "sha-a", priorBlockers: [{ id: "B-1", file: "src/app.ts" }],
 *   subsequentReviewId: "rev-2", subsequentVerdict: "CHANGES_REQUESTED",
 *   repairOpportunity: true,
 *   candidateHeadSha: "sha-b", responses: [], changedFiles: ["src/app.ts"],
 *   subsequentBlockers: [{ id: "B-1r", origin: "continued", repeatsPriorBlockerId: "B-1" }],
 * }]);
 * ```
 */

const VERDICT_CR = "CHANGES_REQUESTED";
const VERDICT_APPROVED = "APPROVED";
const VERDICT_COMMENTED = "COMMENTED";
const VALID_VERDICTS = new Set<string>([VERDICT_CR, VERDICT_APPROVED, VERDICT_COMMENTED]);

const KIND_FIX = "fix";
const KIND_REFUTATION = "refutation";

const DISP_FIX = "supported_fix";
const DISP_REFUTATION = "supported_refutation";
const DISP_UNRESOLVED = "unresolved";

const ORIGIN_CONTINUED = "continued";
const ORIGIN_NEW = "new";
const ORIGIN_UNKNOWN = "unknown";
const VALID_ORIGINS = new Set<string>([ORIGIN_CONTINUED, ORIGIN_NEW, ORIGIN_UNKNOWN]);

export type ReviewVerdict = typeof VERDICT_CR | typeof VERDICT_APPROVED | typeof VERDICT_COMMENTED;
export type BlockerResponseKind = typeof KIND_FIX | typeof KIND_REFUTATION;
export type BlockerDisposition = typeof DISP_FIX | typeof DISP_REFUTATION | typeof DISP_UNRESOLVED;
export type SubsequentBlockerOrigin =
  | typeof ORIGIN_CONTINUED
  | typeof ORIGIN_NEW
  | typeof ORIGIN_UNKNOWN;

export type UnresolvedReason =
  | "absent"
  | "missing_candidate_head"
  | "missing_head"
  | "wrong_head"
  | "invalid_kind"
  | "missing_evidence"
  | "unverified_evidence"
  | "duplicate"
  | "contradictory"
  | "invalid_blocker_id";

export type ResponseAnomalyReason = "missing_identifier" | "unmatched_blocker_id";

export type FileBaselineSignal =
  | "cited_file_unchanged"
  | "cited_file_changed"
  | "missing_cited_file"
  | "missing_changed_files";

export type ExclusionReason =
  | "incomplete_identity"
  | "duplicate_review_identity"
  | "unsubmitted_review"
  | "after_first_approval"
  | "non_change_request_prior"
  | "no_prior_blockers"
  | "invalid_prior_blockers"
  | "same_revision_repeat_review"
  | "non_decisive_subsequent_verdict";

export type ReplayInputErrorCode =
  | "INVALID_INPUT_CONTAINER"
  | "INVALID_TRANSITION_ENTRY"
  | "INVALID_VERDICT"
  | "INVALID_SUBSEQUENT_ORIGIN";

export class ReplayInputError extends Error {
  readonly code: ReplayInputErrorCode;
  constructor(code: ReplayInputErrorCode, message: string) {
    super(message);
    this.name = "ReplayInputError";
    this.code = code;
  }
}

export interface PriorBlocker {
  readonly id: string;
  readonly file?: string | null;
}

export interface BlockerResponse {
  readonly blockerId?: string | null;
  readonly kind?: string | null;
  readonly headSha?: string | null;
  readonly evidence?: string | null;
  /** Supplied by a separate assessment with access to the candidate and the prior finding only. */
  readonly evidenceStatus?: "supported" | "unsupported" | "unknown";
}

export interface BlockerCheckItem {
  readonly blockerId: string;
  readonly file: string | null;
  readonly disposition: BlockerDisposition;
  readonly reason: "verified_fix" | "verified_refutation" | UnresolvedReason;
  readonly matchedResponseCount: number;
}

export interface ResponseAnomaly {
  readonly index: number;
  readonly reason: ResponseAnomalyReason;
  readonly blockerId: string | null;
}

export interface PreReviewChecklistInput {
  readonly candidateHeadSha: string;
  readonly priorBlockers: readonly PriorBlocker[];
  readonly responses: readonly BlockerResponse[];
}

export interface PreReviewChecklistResult {
  readonly candidateHeadSha: string | null;
  readonly totalPriorBlockers: number;
  readonly supportedFixCount: number;
  readonly supportedRefutationCount: number;
  readonly unresolvedCount: number;
  readonly wouldWarn: boolean;
  readonly items: readonly BlockerCheckItem[];
  readonly unresolvedByReason: Readonly<Record<UnresolvedReason, number>>;
  readonly anomalies: readonly ResponseAnomaly[];
}

export interface FileOnlyBaselineInput {
  readonly priorBlockers: readonly PriorBlocker[];
  readonly changedFiles?: readonly string[] | null;
}

export interface FileBaselineItem {
  readonly blockerId: string;
  readonly file: string | null;
  readonly signal: FileBaselineSignal;
}

export interface FileOnlyBaselineResult {
  readonly totalPriorBlockers: number;
  readonly unchangedCitedFileCount: number;
  readonly changedCitedFileCount: number;
  readonly missingCitedFileCount: number;
  readonly missingChangedFilesCount: number;
  readonly wouldWarn: boolean;
  readonly hasMissingData: boolean;
  readonly items: readonly FileBaselineItem[];
}

export interface SubsequentBlocker {
  readonly id: string;
  readonly origin: SubsequentBlockerOrigin;
  readonly repeatsPriorBlockerId?: string | null;
  readonly file?: string | null;
}

export interface ReviewTransitionInput {
  readonly prId: string;
  readonly priorReviewId: string;
  readonly priorVerdict: ReviewVerdict;
  readonly priorHeadSha: string;
  readonly priorBlockers: readonly PriorBlocker[];
  readonly subsequentReviewId: string;
  readonly subsequentVerdict: ReviewVerdict;
  readonly candidateHeadSha: string;
  readonly subsequentSubmitted?: boolean;
  readonly afterFirstApproval?: boolean;
  /** True only when this revision could have acted on the previous review before submission. */
  readonly repairOpportunity?: boolean;
  readonly responses: readonly BlockerResponse[];
  readonly changedFiles?: readonly string[] | null;
  readonly subsequentBlockers?: readonly SubsequentBlocker[] | null;
}

export interface StrategyScoreSummary {
  readonly warnedRounds: number;
  readonly actionableRepeatRounds: number;
  readonly unsupportedWarningsOnApproved: number;
  readonly unsupportedWarningsOnChangeRequest: number;
  readonly unknownWarningsOnChangeRequest: number;
  readonly potentialAvoidableRounds: number;
  readonly caughtRepeatBlockers: number;
  readonly missedRepeatBlockers: number;
  readonly unknownRepeatBlockers: number;
}

export interface RoundOverlapSummary {
  readonly bothWarned: number;
  readonly checklistOnlyWarned: number;
  readonly fileBaselineOnlyWarned: number;
  readonly neitherWarned: number;
  readonly fileChurnWithUnresolvedChecklistBlockers: number;
  readonly fileChurnMissedRepeatBlockers: number;
  readonly unchangedFileWithSupportedRefutationBlockers: number;
}

export interface EvaluatedTransitionResult {
  readonly prId: string;
  readonly priorReviewId: string;
  readonly subsequentReviewId: string;
  readonly subsequentVerdict: typeof VERDICT_APPROVED | typeof VERDICT_CR;
  readonly checklist: PreReviewChecklistResult;
  readonly fileBaseline: FileOnlyBaselineResult;
  readonly continuedRepeatBlockerIds: readonly string[];
  readonly newBlockerCount: number;
  readonly unknownSubsequentBlockerCount: number;
  readonly hasMissingSubsequentBlockers: boolean;
  readonly checklistCreditableAvoidable: boolean;
  readonly fileBaselineCreditableAvoidable: boolean;
}

export interface ReplayBlockerRepairsReport {
  readonly denominators: {
    readonly totalInputRecords: number;
    readonly evaluatedAdjacentTransitions: number;
    readonly changeRequestToApprovalCount: number;
    readonly changeRequestToChangeRequestCount: number;
    readonly sameRevisionRepeatCount: number;
    readonly excludedCount: number;
    readonly totalPriorBlockersEvaluated: number;
    readonly totalContinuedRepeatBlockers: number;
    readonly totalNewBlockers: number;
    readonly totalUnknownSubsequentBlockers: number;
  };
  readonly exclusionsByReason: Readonly<Record<ExclusionReason, number>>;
  readonly checklist: StrategyScoreSummary;
  readonly fileBaseline: StrategyScoreSummary;
  readonly overlap: RoundOverlapSummary;
  readonly qualityLimits: {
    readonly transitionsWithMissingChangedFiles: number;
    readonly blockersWithMissingCitedFile: number;
    readonly changeRequestTransitionsWithMissingBlockers: number;
    readonly unknownSubsequentBlockers: number;
    readonly unconfirmedRepairOpportunities: number;
    readonly missingIdentifierResponses: number;
    readonly unmatchedBlockerIdResponses: number;
    readonly notes: readonly string[];
  };
  readonly transitions: readonly EvaluatedTransitionResult[];
}

const METHODOLOGY_LIMIT_NOTES: readonly string[] = [
  "Potential avoidable rounds are reported separately from observed outcomes; offline replay cannot prove technical repair validity.",
  "Only a verified opportunity to repair, a nonempty patch and known repeats all flagged by that strategy qualify for whole-round credit.",
  "Final independent review and genuinely new blockers are always preserved; approvals are alert-burden controls and never counted as avoided rounds.",
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
};

const normPath = (v: unknown): string | null => {
  const t = nonEmpty(v);
  if (t === null) return null;
  const path = t.replace(/^(?:\.\/|\/)+/, "");
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return nonEmpty(path);
};

function ambiguousIds(items: readonly { readonly id: string }[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const id = nonEmpty(item?.id);
    if (id === null) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

const emptyScore = (): { -readonly [K in keyof StrategyScoreSummary]: number } => ({
  warnedRounds: 0,
  actionableRepeatRounds: 0,
  unsupportedWarningsOnApproved: 0,
  unsupportedWarningsOnChangeRequest: 0,
  unknownWarningsOnChangeRequest: 0,
  potentialAvoidableRounds: 0,
  caughtRepeatBlockers: 0,
  missedRepeatBlockers: 0,
  unknownRepeatBlockers: 0,
});

function responsesContradict(list: readonly BlockerResponse[]): boolean {
  const first = list[0];
  if (!first) return false;
  const k0 = nonEmpty(first.kind);
  const h0 = nonEmpty(first.headSha);
  const e0 = nonEmpty(first.evidence);
  return list
    .slice(1)
    .some(
      (r) =>
        nonEmpty(r.kind) !== k0 ||
        nonEmpty(r.headSha) !== h0 ||
        nonEmpty(r.evidence) !== e0 ||
        r.evidenceStatus !== first.evidenceStatus
    );
}

/** Evaluate per-blocker fix/refutation binding on a candidate head, independent of verdicts or file churn. */
export function evaluatePreReviewChecklist(
  input: PreReviewChecklistInput
): PreReviewChecklistResult {
  if (!isRecord(input) || !Array.isArray(input.priorBlockers) || !Array.isArray(input.responses)) {
    throw new ReplayInputError(
      "INVALID_INPUT_CONTAINER",
      "evaluatePreReviewChecklist requires priorBlockers and responses arrays"
    );
  }

  const head = nonEmpty(input.candidateHeadSha);
  const knownIds = new Set(
    input.priorBlockers.map((b) => nonEmpty(b?.id)).filter((x): x is string => x !== null)
  );
  const duplicates = ambiguousIds(input.priorBlockers);
  const byId = new Map<string, BlockerResponse[]>();
  const anomalies: ResponseAnomaly[] = [];

  input.responses.forEach((resp, index) => {
    const id = nonEmpty(resp?.blockerId);
    if (id === null) {
      anomalies.push({ index, reason: "missing_identifier", blockerId: null });
    } else if (!knownIds.has(id)) {
      anomalies.push({ index, reason: "unmatched_blocker_id", blockerId: id });
    } else {
      const bucket = byId.get(id);
      if (bucket) bucket.push(resp);
      else byId.set(id, [resp]);
    }
  });

  const unresolvedByReason: Record<UnresolvedReason, number> = {
    absent: 0,
    missing_candidate_head: 0,
    missing_head: 0,
    wrong_head: 0,
    invalid_kind: 0,
    missing_evidence: 0,
    unverified_evidence: 0,
    duplicate: 0,
    contradictory: 0,
    invalid_blocker_id: 0,
  };
  const items: BlockerCheckItem[] = [];
  let supportedFixCount = 0;
  let supportedRefutationCount = 0;
  let unresolvedCount = 0;

  const pushUnresolved = (
    blockerId: string,
    file: string | null,
    reason: UnresolvedReason,
    count: number
  ): void => {
    unresolvedCount += 1;
    unresolvedByReason[reason] += 1;
    items.push({
      blockerId,
      file,
      disposition: DISP_UNRESOLVED,
      reason,
      matchedResponseCount: count,
    });
  };

  for (const blocker of input.priorBlockers) {
    const id = nonEmpty(blocker?.id);
    const file = normPath(blocker?.file);
    if (id === null || duplicates.has(id)) {
      pushUnresolved(id ?? "", file, "invalid_blocker_id", 0);
      continue;
    }

    const matched = byId.get(id) ?? [];
    if (matched.length === 0) {
      pushUnresolved(id, file, "absent", 0);
      continue;
    }
    if (matched.length > 1) {
      pushUnresolved(
        id,
        file,
        responsesContradict(matched) ? "contradictory" : "duplicate",
        matched.length
      );
      continue;
    }

    const r = matched[0] as BlockerResponse;
    const rHead = nonEmpty(r.headSha);
    const rKind = nonEmpty(r.kind);
    const rEvidence = nonEmpty(r.evidence);
    const fail: UnresolvedReason | null =
      head === null
        ? "missing_candidate_head"
        : rHead === null
          ? "missing_head"
          : rHead !== head
            ? "wrong_head"
            : rKind !== KIND_FIX && rKind !== KIND_REFUTATION
              ? "invalid_kind"
              : rEvidence === null
                ? "missing_evidence"
                : r.evidenceStatus !== "supported"
                  ? "unverified_evidence"
                  : null;

    if (fail !== null) {
      pushUnresolved(id, file, fail, 1);
      continue;
    }
    if (rKind === KIND_FIX) {
      supportedFixCount += 1;
      items.push({
        blockerId: id,
        file,
        disposition: DISP_FIX,
        reason: "verified_fix",
        matchedResponseCount: 1,
      });
    } else {
      supportedRefutationCount += 1;
      items.push({
        blockerId: id,
        file,
        disposition: DISP_REFUTATION,
        reason: "verified_refutation",
        matchedResponseCount: 1,
      });
    }
  }

  return {
    candidateHeadSha: head,
    totalPriorBlockers: input.priorBlockers.length,
    supportedFixCount,
    supportedRefutationCount,
    unresolvedCount,
    wouldWarn: unresolvedCount > 0,
    items,
    unresolvedByReason,
    anomalies,
  };
}

/** Evaluate the separate file-only baseline, counting missing data separately from unchanged code. */
export function evaluateFileOnlyBaseline(input: FileOnlyBaselineInput): FileOnlyBaselineResult {
  if (!isRecord(input) || !Array.isArray(input.priorBlockers)) {
    throw new ReplayInputError(
      "INVALID_INPUT_CONTAINER",
      "evaluateFileOnlyBaseline requires a priorBlockers array"
    );
  }
  if (
    input.changedFiles !== undefined &&
    input.changedFiles !== null &&
    !Array.isArray(input.changedFiles)
  ) {
    throw new ReplayInputError(
      "INVALID_INPUT_CONTAINER",
      "evaluateFileOnlyBaseline changedFiles must be an array, null, or undefined"
    );
  }

  // Array.from visits sparse entries too. A partial list cannot prove a path was untouched.
  const paths = input.changedFiles == null ? null : Array.from(input.changedFiles, normPath);
  const hasDiff = paths !== null && !paths.includes(null);
  const changed = new Set(paths);
  let unchangedCitedFileCount = 0;
  let changedCitedFileCount = 0;
  let missingCitedFileCount = 0;
  let missingChangedFilesCount = 0;

  const items: FileBaselineItem[] = input.priorBlockers.map((blocker) => {
    const blockerId = nonEmpty(blocker?.id) ?? "";
    const file = normPath(blocker?.file);
    let signal: FileBaselineSignal;
    if (file === null) missingCitedFileCount += 1;
    if (!hasDiff) {
      signal = "missing_changed_files";
      missingChangedFilesCount += 1;
    } else if (file === null) {
      signal = "missing_cited_file";
    } else if (changed.has(file)) {
      signal = "cited_file_changed";
      changedCitedFileCount += 1;
    } else {
      signal = "cited_file_unchanged";
      unchangedCitedFileCount += 1;
    }
    return { blockerId, file, signal };
  });

  return {
    totalPriorBlockers: input.priorBlockers.length,
    unchangedCitedFileCount,
    changedCitedFileCount,
    missingCitedFileCount,
    missingChangedFilesCount,
    wouldWarn: unchangedCitedFileCount > 0,
    hasMissingData: missingCitedFileCount > 0 || missingChangedFilesCount > 0,
    items,
  };
}

function validateEntry(entry: unknown, idx: number): ReviewTransitionInput {
  if (!isRecord(entry) || !Array.isArray(entry.priorBlockers) || !Array.isArray(entry.responses)) {
    throw new ReplayInputError(
      "INVALID_TRANSITION_ENTRY",
      `Transition[${idx}] requires object with priorBlockers and responses arrays`
    );
  }
  const priorVerdict = String(entry.priorVerdict);
  const subsequentVerdict = String(entry.subsequentVerdict);
  if (!VALID_VERDICTS.has(priorVerdict) || !VALID_VERDICTS.has(subsequentVerdict)) {
    throw new ReplayInputError("INVALID_VERDICT", `Transition[${idx}] has invalid review verdict`);
  }
  if (entry.subsequentBlockers !== undefined && entry.subsequentBlockers !== null) {
    if (!Array.isArray(entry.subsequentBlockers)) {
      throw new ReplayInputError(
        "INVALID_TRANSITION_ENTRY",
        `Transition[${idx}] subsequentBlockers must be an array, null, or undefined`
      );
    }
    for (let j = 0; j < entry.subsequentBlockers.length; j += 1) {
      const sb = entry.subsequentBlockers[j];
      if (!isRecord(sb) || !VALID_ORIGINS.has(String(sb.origin))) {
        throw new ReplayInputError(
          "INVALID_SUBSEQUENT_ORIGIN",
          `Transition[${idx}].subsequentBlockers[${j}] has invalid origin`
        );
      }
    }
  }
  return {
    prId: typeof entry.prId === "string" ? entry.prId : "",
    priorReviewId: typeof entry.priorReviewId === "string" ? entry.priorReviewId : "",
    priorVerdict: priorVerdict as ReviewVerdict,
    priorHeadSha: typeof entry.priorHeadSha === "string" ? entry.priorHeadSha : "",
    priorBlockers: entry.priorBlockers,
    subsequentReviewId:
      typeof entry.subsequentReviewId === "string" ? entry.subsequentReviewId : "",
    subsequentVerdict: subsequentVerdict as ReviewVerdict,
    candidateHeadSha: typeof entry.candidateHeadSha === "string" ? entry.candidateHeadSha : "",
    subsequentSubmitted:
      typeof entry.subsequentSubmitted === "boolean" ? entry.subsequentSubmitted : undefined,
    afterFirstApproval:
      typeof entry.afterFirstApproval === "boolean" ? entry.afterFirstApproval : undefined,
    repairOpportunity: entry.repairOpportunity === true,
    responses: entry.responses,
    changedFiles:
      entry.changedFiles === undefined || entry.changedFiles === null
        ? entry.changedFiles
        : Array.isArray(entry.changedFiles)
          ? entry.changedFiles
          : undefined,
    subsequentBlockers: entry.subsequentBlockers as ReviewTransitionInput["subsequentBlockers"],
  };
}

/** Replay the per-blocker checklist and file-only baseline across adjacent reviewed revisions. */
export function replayBlockerRepairs(
  transitions: readonly ReviewTransitionInput[]
): ReplayBlockerRepairsReport {
  if (!Array.isArray(transitions)) {
    throw new ReplayInputError(
      "INVALID_INPUT_CONTAINER",
      "replayBlockerRepairs requires an array of review transitions"
    );
  }

  const exclusions: Record<ExclusionReason, number> = {
    incomplete_identity: 0,
    duplicate_review_identity: 0,
    unsubmitted_review: 0,
    after_first_approval: 0,
    non_change_request_prior: 0,
    no_prior_blockers: 0,
    invalid_prior_blockers: 0,
    same_revision_repeat_review: 0,
    non_decisive_subsequent_verdict: 0,
  };
  const seenReviews = new Set<string>();
  const checklistScore = emptyScore();
  const fileScore = emptyScore();
  const evaluated: EvaluatedTransitionResult[] = [];

  let crToApproval = 0;
  let crToCr = 0;
  let totalPrior = 0;
  let totalContinued = 0;
  let totalNew = 0;
  let totalUnknown = 0;
  let bothWarned = 0;
  let checklistOnlyWarned = 0;
  let fileBaselineOnlyWarned = 0;
  let neitherWarned = 0;
  let fileChurnUnresolved = 0;
  let fileChurnMissedRepeat = 0;
  let unchangedSupportedRefutation = 0;
  let missingDiffRounds = 0;
  let missingFileBlockers = 0;
  let missingCrBlockers = 0;
  let unconfirmedRepairOpportunities = 0;
  let missingIdResps = 0;
  let unmatchedIdResps = 0;

  for (let i = 0; i < transitions.length; i += 1) {
    const e = validateEntry(transitions[i], i);
    const prId = nonEmpty(e.prId);
    const priorReviewId = nonEmpty(e.priorReviewId);
    const subsequentReviewId = nonEmpty(e.subsequentReviewId);
    const priorHead = nonEmpty(e.priorHeadSha);
    const candidateHead = nonEmpty(e.candidateHeadSha);

    if (
      !prId ||
      !priorReviewId ||
      !subsequentReviewId ||
      priorReviewId === subsequentReviewId ||
      !priorHead ||
      !candidateHead
    ) {
      exclusions.incomplete_identity += 1;
      continue;
    }
    if (e.subsequentSubmitted === false) {
      exclusions.unsubmitted_review += 1;
      continue;
    }
    if (e.afterFirstApproval === true) {
      exclusions.after_first_approval += 1;
      continue;
    }
    if (e.priorVerdict !== VERDICT_CR) {
      exclusions.non_change_request_prior += 1;
      continue;
    }
    if (e.priorBlockers.length === 0) {
      exclusions.no_prior_blockers += 1;
      continue;
    }
    const priorIds = new Set(
      e.priorBlockers.map((b) => nonEmpty(b?.id)).filter((x): x is string => x !== null)
    );
    if (priorIds.size !== e.priorBlockers.length) {
      exclusions.invalid_prior_blockers += 1;
      continue;
    }
    if (priorHead === candidateHead) {
      exclusions.same_revision_repeat_review += 1;
      continue;
    }
    if (e.subsequentVerdict !== VERDICT_APPROVED && e.subsequentVerdict !== VERDICT_CR) {
      exclusions.non_decisive_subsequent_verdict += 1;
      continue;
    }

    // Only eligible records compete for a submitted review. Escaped tuple keys keep opaque
    // identifiers distinct even when a PR id and review id contain the same delimiter.
    const idKey = JSON.stringify([prId, subsequentReviewId]);
    if (seenReviews.has(idKey)) {
      exclusions.duplicate_review_identity += 1;
      continue;
    }
    seenReviews.add(idKey);

    const checklist = evaluatePreReviewChecklist({
      candidateHeadSha: candidateHead,
      priorBlockers: e.priorBlockers,
      responses: e.responses,
    });
    const fileBaseline = evaluateFileOnlyBaseline({
      priorBlockers: e.priorBlockers,
      changedFiles: e.changedFiles,
    });
    totalPrior += checklist.totalPriorBlockers;
    if (fileBaseline.missingChangedFilesCount > 0) missingDiffRounds += 1;
    missingFileBlockers += fileBaseline.missingCitedFileCount;
    for (const a of checklist.anomalies) {
      if (a.reason === "missing_identifier") missingIdResps += 1;
      else unmatchedIdResps += 1;
    }

    if (checklist.wouldWarn) checklistScore.warnedRounds += 1;
    if (fileBaseline.wouldWarn) fileScore.warnedRounds += 1;
    if (checklist.wouldWarn && fileBaseline.wouldWarn) bothWarned += 1;
    else if (checklist.wouldWarn) checklistOnlyWarned += 1;
    else if (fileBaseline.wouldWarn) fileBaselineOnlyWarned += 1;
    else neitherWarned += 1;

    const checkById = new Map(checklist.items.map((x) => [x.blockerId, x]));
    const fileById = new Map(fileBaseline.items.map((x) => [x.blockerId, x.signal]));
    for (const item of checklist.items) {
      const sig = fileById.get(item.blockerId);
      if (sig === "cited_file_changed" && item.disposition === DISP_UNRESOLVED)
        fileChurnUnresolved += 1;
      if (sig === "cited_file_unchanged" && item.disposition === DISP_REFUTATION)
        unchangedSupportedRefutation += 1;
    }

    if (e.subsequentVerdict === VERDICT_APPROVED) {
      crToApproval += 1;
      if (checklist.wouldWarn) checklistScore.unsupportedWarningsOnApproved += 1;
      if (fileBaseline.wouldWarn) fileScore.unsupportedWarningsOnApproved += 1;
      evaluated.push({
        prId,
        priorReviewId,
        subsequentReviewId,
        subsequentVerdict: VERDICT_APPROVED,
        checklist,
        fileBaseline,
        continuedRepeatBlockerIds: [],
        newBlockerCount: 0,
        unknownSubsequentBlockerCount: 0,
        hasMissingSubsequentBlockers: false,
        checklistCreditableAvoidable: false,
        fileBaselineCreditableAvoidable: false,
      });
      continue;
    }

    crToCr += 1;
    const subs = e.subsequentBlockers ?? null;
    const missingSubs = subs === null || subs.length === 0;
    if (missingSubs) missingCrBlockers += 1;

    const ambiguousLaterIds = ambiguousIds(subs ?? []);
    const continuedSet = new Set<string>();
    let newCount = 0;
    let unknownCount = 0;
    for (const sb of subs ?? []) {
      const id = nonEmpty(sb.id);
      if (id === null || ambiguousLaterIds.has(id)) unknownCount += 1;
      else if (sb.origin === ORIGIN_NEW) newCount += 1;
      else if (sb.origin === ORIGIN_CONTINUED) {
        const pid = nonEmpty(sb.repeatsPriorBlockerId);
        if (pid !== null && checkById.has(pid)) continuedSet.add(pid);
        else unknownCount += 1;
      } else unknownCount += 1;
    }

    const continuedIds = Array.from(continuedSet);
    totalContinued += continuedIds.length;
    totalNew += newCount;
    totalUnknown += unknownCount;

    let checkCaught = 0;
    let fileCaught = 0;
    for (const pid of continuedIds) {
      if (checkById.get(pid)?.disposition === DISP_UNRESOLVED) checkCaught += 1;
      const sig = fileById.get(pid);
      if (sig === "cited_file_unchanged") fileCaught += 1;
      else if (sig === "cited_file_changed") {
        fileScore.missedRepeatBlockers += 1;
        fileChurnMissedRepeat += 1;
      } else fileScore.unknownRepeatBlockers += 1;
    }

    checklistScore.caughtRepeatBlockers += checkCaught;
    checklistScore.missedRepeatBlockers += continuedIds.length - checkCaught;
    fileScore.caughtRepeatBlockers += fileCaught;

    const indeterminate = missingSubs || unknownCount > 0;
    for (const [score, warned, caught] of [
      [checklistScore, checklist.wouldWarn, checkCaught],
      [fileScore, fileBaseline.wouldWarn, fileCaught],
    ] as const) {
      if (caught > 0) score.actionableRepeatRounds += 1;
      else if (warned && indeterminate) score.unknownWarningsOnChangeRequest += 1;
      else if (warned) score.unsupportedWarningsOnChangeRequest += 1;
    }

    const couldRepair =
      e.repairOpportunity === true &&
      fileBaseline.missingChangedFilesCount === 0 &&
      (e.changedFiles?.length ?? 0) > 0;
    if (!couldRepair) unconfirmedRepairOpportunities += 1;
    const allAdjudicatedRepeats =
      couldRepair && !indeterminate && newCount === 0 && continuedIds.length > 0;
    const checklistCreditableAvoidable =
      allAdjudicatedRepeats && checkCaught === continuedIds.length;
    const fileBaselineCreditableAvoidable =
      allAdjudicatedRepeats && fileCaught === continuedIds.length;
    if (checklistCreditableAvoidable) checklistScore.potentialAvoidableRounds += 1;
    if (fileBaselineCreditableAvoidable) fileScore.potentialAvoidableRounds += 1;

    evaluated.push({
      prId,
      priorReviewId,
      subsequentReviewId,
      subsequentVerdict: VERDICT_CR,
      checklist,
      fileBaseline,
      continuedRepeatBlockerIds: continuedIds,
      newBlockerCount: newCount,
      unknownSubsequentBlockerCount: unknownCount,
      hasMissingSubsequentBlockers: missingSubs,
      checklistCreditableAvoidable,
      fileBaselineCreditableAvoidable,
    });
  }

  const excludedCount = Object.values(exclusions).reduce((acc, n) => acc + n, 0);
  return {
    denominators: {
      totalInputRecords: transitions.length,
      evaluatedAdjacentTransitions: evaluated.length,
      changeRequestToApprovalCount: crToApproval,
      changeRequestToChangeRequestCount: crToCr,
      sameRevisionRepeatCount: exclusions.same_revision_repeat_review,
      excludedCount,
      totalPriorBlockersEvaluated: totalPrior,
      totalContinuedRepeatBlockers: totalContinued,
      totalNewBlockers: totalNew,
      totalUnknownSubsequentBlockers: totalUnknown,
    },
    exclusionsByReason: exclusions,
    checklist: checklistScore,
    fileBaseline: fileScore,
    overlap: {
      bothWarned,
      checklistOnlyWarned,
      fileBaselineOnlyWarned,
      neitherWarned,
      fileChurnWithUnresolvedChecklistBlockers: fileChurnUnresolved,
      fileChurnMissedRepeatBlockers: fileChurnMissedRepeat,
      unchangedFileWithSupportedRefutationBlockers: unchangedSupportedRefutation,
    },
    qualityLimits: {
      transitionsWithMissingChangedFiles: missingDiffRounds,
      blockersWithMissingCitedFile: missingFileBlockers,
      changeRequestTransitionsWithMissingBlockers: missingCrBlockers,
      unknownSubsequentBlockers: totalUnknown,
      unconfirmedRepairOpportunities,
      missingIdentifierResponses: missingIdResps,
      unmatchedBlockerIdResponses: unmatchedIdResps,
      notes: METHODOLOGY_LIMIT_NOTES,
    },
    transitions: evaluated,
  };
}
