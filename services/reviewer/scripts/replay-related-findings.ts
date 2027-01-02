/**
 * Pure offline analysis for mt#6846: evaluates whether first-round defects point
 * to additional valid blockers on the initial change via same-mechanism,
 * different-site cues versus broad path-only diagnostics.
 *
 * Candidate generation (`generateRelatedCheckCandidates`) accepts only initial
 * cues and label-free target descriptors so matching is structurally independent
 * of later validation labels.
 *
 * @example
 * ```ts
 * const report = analyzeRelatedFindings([
 *   {
 *     caseId: "synthetic-pr-1",
 *     initialFindings: [
 *       { findingId: "r1-1", siteId: "src/billing/invoice.ts#applyDiscount", path: "src/billing/invoice.ts", mechanism: "missing-null-guard" },
 *     ],
 *     firstHeadSites: [
 *       { candidateId: "check-tax", siteId: "src/billing/invoice.ts#applyTax", path: "src/billing/invoice.ts", mechanism: "missing-null-guard" },
 *     ],
 *     laterRounds: [
 *       {
 *         roundId: "r2",
 *         roundNumber: 2,
 *         findings: [
 *           {
 *             findingId: "r2-1",
 *             siteId: "src/billing/invoice.ts#applyTax",
 *             path: "src/billing/invoice.ts",
 *             mechanism: "missing-null-guard",
 *             blocking: true,
 *             origin: "present-at-first-review",
 *             evidence: "supported",
 *           },
 *         ],
 *       },
 *     ],
 *   },
 * ]);
 * ```
 */

export type LaterFindingOrigin = "present-at-first-review" | "introduced-later" | "unknown";
export type EvidenceStatus = "supported" | "unsupported" | "missing" | "mixed";
export type FindingClassification =
  | "eligible"
  | "uncovered"
  | "unsupported"
  | "missing"
  | "repeated"
  | "newly-introduced"
  | "mixed";
export type LaterRoundStatus = "fully-covered" | "mixed" | "not-covered" | "no-blocking-findings";
export type ReplayValidationErrorCode =
  | "INVALID_INPUT"
  | "EMPTY_STRING"
  | "DUPLICATE_ID"
  | "INVALID_ROUND_NUMBER"
  | "INVALID_ENUM_VALUE";

export class ReplayRelatedFindingsValidationError extends Error {
  readonly code: ReplayValidationErrorCode;
  readonly field: string;

  constructor(code: ReplayValidationErrorCode, field: string, message: string) {
    super(message);
    this.name = "ReplayRelatedFindingsValidationError";
    this.code = code;
    this.field = field;
  }
}

/** Within a case, use the same first-revision site id, path and obligation across revisions. */
interface SiteObligation {
  readonly siteId: string;
  readonly path: string;
  readonly mechanism: string;
}

export interface InitialFindingCue extends SiteObligation {
  readonly findingId: string;
}

export interface CandidateTargetSite extends SiteObligation {
  readonly candidateId: string;
}

export interface LaterFinding extends InitialFindingCue {
  /** Actual review citation when the obligation is tracked at a different site. */
  readonly citedPath?: string;
  readonly blocking: boolean;
  readonly origin: LaterFindingOrigin;
  readonly evidence: EvidenceStatus;
  readonly isRepeatOfInitial?: boolean;
}

export interface LaterReviewRound {
  readonly roundId: string;
  readonly roundNumber: number;
  readonly findings: readonly LaterFinding[];
}

export interface RelatedFindingsCase {
  readonly caseId: string;
  readonly initialFindings: readonly InitialFindingCue[];
  /** Enumerate before reading later reviews. Include inspections with no eventual match. */
  readonly firstHeadSites: readonly CandidateTargetSite[];
  readonly laterRounds: readonly LaterReviewRound[];
}

export interface CandidateMatch extends CandidateTargetSite {
  readonly isOriginalSite: boolean;
  readonly strictMatched: boolean;
  readonly matchedInitialFindingIds: readonly string[];
  readonly pathDiagnosticMatched: boolean;
  readonly pathDiagnosticInitialFindingIds: readonly string[];
  readonly pathOnlyWithoutMechanism: boolean;
}

export interface EvaluatedLaterFinding {
  /** Retrospective comparison of citations, independent of first-head selection or credit. */
  readonly citedPath: string;
  readonly sameFileInitialFindingIds: readonly string[];
  readonly findingId: string;
  readonly siteId: string;
  readonly path: string;
  readonly mechanism: string;
  readonly blocking: boolean;
  readonly origin: LaterFindingOrigin;
  readonly evidence: EvidenceStatus;
  /** Null when the exact obligation was outside the first-head inventory. */
  readonly candidateMatch: CandidateMatch | null;
  readonly classification: FindingClassification;
  readonly countsTowardCoverage: boolean;
}

export interface RoundAnalysis {
  readonly roundId: string;
  readonly roundNumber: number;
  readonly status: LaterRoundStatus;
  readonly potentiallyAvoidable: boolean;
  readonly blockingFindingCount: number;
  readonly eligibleBlockingFindingCount: number;
  readonly findings: readonly EvaluatedLaterFinding[];
}

export interface FindingCounts {
  readonly total: number;
  readonly eligible: number;
  readonly uncovered: number;
  readonly unsupported: number;
  readonly missing: number;
  readonly repeated: number;
  readonly newlyIntroduced: number;
  readonly mixed: number;
}

export interface InspectionCostSummary {
  readonly evaluatedTargetSites: number;
  readonly strictCandidateSites: number;
  readonly pathDiagnosticSites: number;
  readonly pathOnlyControlSites: number;
  readonly strictCheckMatches: number;
  readonly pathDiagnosticCheckMatches: number;
  readonly totalCueTargetComparisons: number;
}

export interface CaseAnalysis {
  readonly caseId: string;
  readonly initialFindingCount: number;
  readonly submittedLaterRounds: number;
  readonly potentiallyAvoidableRounds: number;
  readonly rounds: readonly RoundAnalysis[];
  readonly counts: FindingCounts;
  readonly inspectionCost: InspectionCostSummary;
}

export interface ReportSummary {
  readonly totalCases: number;
  readonly totalInitialFindings: number;
  readonly totalSubmittedLaterRounds: number;
  readonly totalBlockingLaterRounds: number;
  readonly potentiallyAvoidableRounds: number;
  readonly mixedRounds: number;
  readonly notCoveredRounds: number;
  readonly noBlockingFindingRounds: number;
  readonly findingCounts: FindingCounts;
  readonly blockingFindingCounts: FindingCounts;
  readonly inspectionCost: InspectionCostSummary;
}

export interface RelatedFindingsReport {
  readonly cases: readonly CaseAnalysis[];
  readonly summary: ReportSummary;
}

const VALID_ORIGINS: ReadonlySet<string> = new Set<LaterFindingOrigin>([
  "present-at-first-review",
  "introduced-later",
  "unknown",
]);
const VALID_EVIDENCE: ReadonlySet<string> = new Set<EvidenceStatus>([
  "supported",
  "unsupported",
  "missing",
  "mixed",
]);

function fail(code: ReplayValidationErrorCode, field: string, message: string): never {
  throw new ReplayRelatedFindingsValidationError(code, field, message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireArray(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) fail("INVALID_INPUT", field, `${field} must be an array`);
  // Array methods skip holes. An unknown blocker could otherwise disappear from every tally.
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      const position = `${field}[${index}]`;
      fail("INVALID_INPUT", position, `${position} is missing`);
    }
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string") fail("INVALID_INPUT", field, `${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) fail("EMPTY_STRING", field, `${field} must not be empty`);
  return trimmed;
}

function assertUnique<T>(seen: Set<T>, value: T, field: string, label: string): void {
  if (seen.has(value)) fail("DUPLICATE_ID", field, `Duplicate ${label}: ${String(value)}`);
  seen.add(value);
}

function normalizePath(rawPath: unknown, field: string): string {
  const normalized = requireNonEmptyString(rawPath, field)
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "");
  if (normalized.length === 0) fail("EMPTY_STRING", field, `${field} must contain a valid path`);
  return normalized;
}

function siteObligation(row: Record<string, unknown>, field: string): SiteObligation {
  return {
    siteId: requireNonEmptyString(row.siteId, `${field}.siteId`),
    path: normalizePath(row.path, `${field}.path`),
    mechanism: requireNonEmptyString(row.mechanism, `${field}.mechanism`),
  };
}

function obligationKey(site: SiteObligation): string {
  return JSON.stringify([site.siteId, site.path, site.mechanism]);
}

function normalizeCue(cue: unknown, field: string): InitialFindingCue {
  if (!isPlainRecord(cue)) fail("INVALID_INPUT", field, `${field} must be an object`);
  return {
    findingId: requireNonEmptyString(cue.findingId, `${field}.findingId`),
    ...siteObligation(cue, field),
  };
}

function normalizeTargets(input: unknown, field: string): CandidateTargetSite[] {
  const ids = new Set<string>();
  const obligations = new Set<string>();
  return requireArray(input, field).map((row, index) => {
    const prefix = `${field}[${index}]`;
    if (!isPlainRecord(row)) fail("INVALID_INPUT", prefix, `${prefix} must be an object`);
    const candidateId = requireNonEmptyString(row.candidateId, `${prefix}.candidateId`);
    const site = siteObligation(row, prefix);
    assertUnique(ids, candidateId, `${prefix}.candidateId`, "candidateId");
    assertUnique(obligations, obligationKey(site), prefix, "site obligation");
    return { candidateId, ...site };
  });
}

function validateLaterFinding(finding: unknown, fieldPrefix: string): LaterFinding {
  const base = normalizeCue(finding, fieldPrefix);
  const raw = finding as Record<string, unknown>;
  if (typeof raw.blocking !== "boolean") {
    fail("INVALID_INPUT", `${fieldPrefix}.blocking`, `${fieldPrefix}.blocking must be a boolean`);
  }
  if (typeof raw.origin !== "string" || !VALID_ORIGINS.has(raw.origin)) {
    fail("INVALID_ENUM_VALUE", `${fieldPrefix}.origin`, `${fieldPrefix}.origin is invalid`);
  }
  if (typeof raw.evidence !== "string" || !VALID_EVIDENCE.has(raw.evidence)) {
    fail("INVALID_ENUM_VALUE", `${fieldPrefix}.evidence`, `${fieldPrefix}.evidence is invalid`);
  }
  if (raw.isRepeatOfInitial !== undefined && typeof raw.isRepeatOfInitial !== "boolean") {
    fail(
      "INVALID_INPUT",
      `${fieldPrefix}.isRepeatOfInitial`,
      `${fieldPrefix}.isRepeatOfInitial must be a boolean`
    );
  }
  return {
    ...base,
    citedPath:
      raw.citedPath === undefined
        ? base.path
        : normalizePath(raw.citedPath, `${fieldPrefix}.citedPath`),
    blocking: raw.blocking,
    origin: raw.origin as LaterFindingOrigin,
    evidence: raw.evidence as EvidenceStatus,
    ...(raw.isRepeatOfInitial !== undefined ? { isRepeatOfInitial: raw.isRepeatOfInitial } : {}),
  };
}

/**
 * Generates strict mechanism+distinct-site candidates alongside broad path-only
 * diagnostic matches. Sees only initial cues and label-free target descriptors.
 */
export function generateRelatedCheckCandidates(
  initialCues: readonly InitialFindingCue[],
  targetSites: readonly CandidateTargetSite[]
): readonly CandidateMatch[] {
  const normalizedCues = requireArray(initialCues, "initialCues").map((cue, index) =>
    normalizeCue(cue, `initialCues[${index}]`)
  );
  return matchCandidates(normalizedCues, normalizeTargets(targetSites, "targetSites"));
}

function matchCandidates(
  normalizedCues: readonly InitialFindingCue[],
  normalizedTargets: readonly CandidateTargetSite[]
): CandidateMatch[] {
  const initialSiteIds = new Set(normalizedCues.map((cue) => cue.siteId));

  return normalizedTargets.map((target) => {
    if (initialSiteIds.has(target.siteId)) {
      return {
        ...target,
        isOriginalSite: true,
        strictMatched: false,
        matchedInitialFindingIds: [],
        pathDiagnosticMatched: false,
        pathDiagnosticInitialFindingIds: [],
        pathOnlyWithoutMechanism: false,
      };
    }

    const matchedInitialFindingIds: string[] = [];
    const pathDiagnosticInitialFindingIds: string[] = [];
    for (const cue of normalizedCues) {
      if (cue.mechanism === target.mechanism) matchedInitialFindingIds.push(cue.findingId);
      if (cue.path === target.path) pathDiagnosticInitialFindingIds.push(cue.findingId);
    }

    const strictMatched = matchedInitialFindingIds.length > 0;
    const pathDiagnosticMatched = pathDiagnosticInitialFindingIds.length > 0;
    return {
      ...target,
      isOriginalSite: false,
      strictMatched,
      matchedInitialFindingIds,
      pathDiagnosticMatched,
      pathDiagnosticInitialFindingIds,
      pathOnlyWithoutMechanism: pathDiagnosticMatched && !strictMatched,
    };
  });
}

function classifyLaterFinding(
  finding: LaterFinding,
  candidateMatch: CandidateMatch | null,
  repeated: boolean
): FindingClassification {
  if (repeated || finding.isRepeatOfInitial === true) return "repeated";
  if (finding.origin === "introduced-later") return "newly-introduced";
  if (finding.evidence === "unsupported") return "unsupported";
  if (finding.evidence === "mixed") return "mixed";
  if (finding.evidence === "missing" || finding.origin === "unknown") return "missing";
  return candidateMatch?.strictMatched ? "eligible" : "uncovered";
}

function tallyFindingCounts(classifications: readonly FindingClassification[]): FindingCounts {
  const counts = {
    total: classifications.length,
    eligible: 0,
    uncovered: 0,
    unsupported: 0,
    missing: 0,
    repeated: 0,
    newlyIntroduced: 0,
    mixed: 0,
  };
  for (const item of classifications) {
    if (item === "newly-introduced") counts.newlyIntroduced += 1;
    else counts[item] += 1;
  }
  return counts;
}

function addFindingCounts(a: FindingCounts, b: FindingCounts): FindingCounts {
  return {
    total: a.total + b.total,
    eligible: a.eligible + b.eligible,
    uncovered: a.uncovered + b.uncovered,
    unsupported: a.unsupported + b.unsupported,
    missing: a.missing + b.missing,
    repeated: a.repeated + b.repeated,
    newlyIntroduced: a.newlyIntroduced + b.newlyIntroduced,
    mixed: a.mixed + b.mixed,
  };
}

function addInspectionCost(
  a: InspectionCostSummary,
  b: InspectionCostSummary
): InspectionCostSummary {
  return {
    evaluatedTargetSites: a.evaluatedTargetSites + b.evaluatedTargetSites,
    strictCandidateSites: a.strictCandidateSites + b.strictCandidateSites,
    pathDiagnosticSites: a.pathDiagnosticSites + b.pathDiagnosticSites,
    pathOnlyControlSites: a.pathOnlyControlSites + b.pathOnlyControlSites,
    strictCheckMatches: a.strictCheckMatches + b.strictCheckMatches,
    pathDiagnosticCheckMatches: a.pathDiagnosticCheckMatches + b.pathDiagnosticCheckMatches,
    totalCueTargetComparisons: a.totalCueTargetComparisons + b.totalCueTargetComparisons,
  };
}

function analyzeCase(
  rawCase: unknown,
  caseIndex: number,
  seenCaseIds: Set<string>
): { analysis: CaseAnalysis; blockingCounts: FindingCounts } {
  const casePrefix = `cases[${caseIndex}]`;
  if (!isPlainRecord(rawCase)) fail("INVALID_INPUT", casePrefix, `${casePrefix} must be an object`);

  const caseId = requireNonEmptyString(rawCase.caseId, `${casePrefix}.caseId`);
  assertUnique(seenCaseIds, caseId, `${casePrefix}.caseId`, "caseId");

  const seenFindingIds = new Set<string>();
  const initialFindings = requireArray(
    rawCase.initialFindings,
    `${casePrefix}.initialFindings`
  ).map((item, idx) => {
    const normalized = normalizeCue(item, `${casePrefix}.initialFindings[${idx}]`);
    assertUnique(
      seenFindingIds,
      normalized.findingId,
      `${casePrefix}.initialFindings[${idx}].findingId`,
      "findingId"
    );
    return normalized;
  });

  // Freeze costs and available checks before any outcome is read. A later finding id
  // can never add to this inventory, even if the finding shares an initial mechanism.
  const targets = normalizeTargets(rawCase.firstHeadSites, `${casePrefix}.firstHeadSites`);
  const candidateMatches = matchCandidates(initialFindings, targets);
  const byObligation = new Map(candidateMatches.map((m) => [obligationKey(m), m]));
  const initialSites = new Set(initialFindings.map((cue) => cue.siteId));
  const priorBlockers = new Set<string>();

  const seenRoundIds = new Set<string>();
  const seenRoundNumbers = new Set<number>();
  const validatedRounds: LaterReviewRound[] = requireArray(
    rawCase.laterRounds,
    `${casePrefix}.laterRounds`
  ).map((rawRound, roundIndex) => {
    const roundPrefix = `${casePrefix}.laterRounds[${roundIndex}]`;
    if (!isPlainRecord(rawRound))
      fail("INVALID_INPUT", roundPrefix, `${roundPrefix} must be an object`);

    const roundId = requireNonEmptyString(rawRound.roundId, `${roundPrefix}.roundId`);
    assertUnique(seenRoundIds, roundId, `${roundPrefix}.roundId`, "roundId");

    const roundNumber = rawRound.roundNumber;
    if (typeof roundNumber !== "number" || !Number.isSafeInteger(roundNumber) || roundNumber < 2) {
      fail(
        "INVALID_ROUND_NUMBER",
        `${roundPrefix}.roundNumber`,
        `${roundPrefix}.roundNumber must be an integer >= 2`
      );
    }
    assertUnique(seenRoundNumbers, roundNumber, `${roundPrefix}.roundNumber`, "roundNumber");

    const findings = requireArray(rawRound.findings, `${roundPrefix}.findings`).map(
      (rawFinding, findingIndex) => {
        const validated = validateLaterFinding(
          rawFinding,
          `${roundPrefix}.findings[${findingIndex}]`
        );
        assertUnique(
          seenFindingIds,
          validated.findingId,
          `${roundPrefix}.findings[${findingIndex}].findingId`,
          "findingId"
        );
        return validated;
      }
    );
    return { roundId, roundNumber, findings };
  });

  const evaluatedSiteIds = new Set<string>();
  const strictSiteIds = new Set<string>();
  const pathSiteIds = new Set<string>();
  let strictCheckMatches = 0;
  let pathDiagnosticCheckMatches = 0;
  let totalCueTargetComparisons = 0;

  for (const match of candidateMatches) {
    if (match.isOriginalSite) continue;
    evaluatedSiteIds.add(match.siteId);
    totalCueTargetComparisons += initialFindings.length;
    strictCheckMatches += match.matchedInitialFindingIds.length;
    pathDiagnosticCheckMatches += match.pathDiagnosticInitialFindingIds.length;
    if (match.strictMatched) strictSiteIds.add(match.siteId);
    if (match.pathDiagnosticMatched) pathSiteIds.add(match.siteId);
  }

  const allClassifications: FindingClassification[] = [];
  const blockingClassifications: FindingClassification[] = [];
  let potentiallyAvoidableRounds = 0;

  validatedRounds.sort((a, b) => a.roundNumber - b.roundNumber);
  const rounds: RoundAnalysis[] = validatedRounds.map((round) => {
    const evaluatedFindings: EvaluatedLaterFinding[] = round.findings.map((finding) => {
      const key = obligationKey(finding);
      const candidateMatch = byObligation.get(key) ?? null;
      const citedPath = finding.citedPath ?? finding.path;
      const sameFileInitialFindingIds = initialFindings
        .filter((cue) => cue.path === citedPath)
        .map((cue) => cue.findingId);
      const repeated = initialSites.has(finding.siteId) || priorBlockers.has(key);
      const classification = classifyLaterFinding(finding, candidateMatch, repeated);
      allClassifications.push(classification);
      if (finding.blocking) blockingClassifications.push(classification);
      return {
        findingId: finding.findingId,
        siteId: finding.siteId,
        path: finding.path,
        citedPath,
        sameFileInitialFindingIds,
        mechanism: finding.mechanism,
        blocking: finding.blocking,
        origin: finding.origin,
        evidence: finding.evidence,
        candidateMatch,
        classification,
        countsTowardCoverage: finding.blocking && classification === "eligible",
      };
    });

    const blockingFindings = evaluatedFindings.filter((item) => item.blocking);
    for (const blocker of blockingFindings) priorBlockers.add(obligationKey(blocker));
    const eligibleBlockingCount = blockingFindings.filter(
      (item) => item.classification === "eligible"
    ).length;

    const status: LaterRoundStatus =
      blockingFindings.length === 0
        ? "no-blocking-findings"
        : eligibleBlockingCount === blockingFindings.length
          ? "fully-covered"
          : eligibleBlockingCount > 0
            ? "mixed"
            : "not-covered";

    const potentiallyAvoidable = status === "fully-covered";
    if (potentiallyAvoidable) potentiallyAvoidableRounds += 1;

    return {
      roundId: round.roundId,
      roundNumber: round.roundNumber,
      status,
      potentiallyAvoidable,
      blockingFindingCount: blockingFindings.length,
      eligibleBlockingFindingCount: eligibleBlockingCount,
      findings: evaluatedFindings,
    };
  });

  return {
    analysis: {
      caseId,
      initialFindingCount: initialFindings.length,
      submittedLaterRounds: rounds.length,
      potentiallyAvoidableRounds,
      rounds,
      counts: tallyFindingCounts(allClassifications),
      inspectionCost: {
        evaluatedTargetSites: evaluatedSiteIds.size,
        strictCandidateSites: strictSiteIds.size,
        pathDiagnosticSites: pathSiteIds.size,
        pathOnlyControlSites: [...pathSiteIds].filter((id) => !strictSiteIds.has(id)).length,
        strictCheckMatches,
        pathDiagnosticCheckMatches,
        totalCueTargetComparisons,
      },
    },
    blockingCounts: tallyFindingCounts(blockingClassifications),
  };
}

/**
 * Evaluates a batch of review cases, separating label-blind candidate generation
 * from reviewed evidence classification and round-level avoidability accounting.
 */
export function analyzeRelatedFindings(
  cases: readonly RelatedFindingsCase[]
): RelatedFindingsReport {
  const rawCases = requireArray(cases, "cases");
  const seenCaseIds = new Set<string>();
  const analyzedCases: CaseAnalysis[] = [];
  let totalInitialFindings = 0;
  let totalSubmittedLaterRounds = 0;
  let totalBlockingLaterRounds = 0;
  let potentiallyAvoidableRounds = 0;
  let mixedRounds = 0;
  let notCoveredRounds = 0;
  let noBlockingFindingRounds = 0;
  let findingCounts = tallyFindingCounts([]);
  let blockingFindingCounts = tallyFindingCounts([]);
  let inspectionCost: InspectionCostSummary = {
    evaluatedTargetSites: 0,
    strictCandidateSites: 0,
    pathDiagnosticSites: 0,
    pathOnlyControlSites: 0,
    strictCheckMatches: 0,
    pathDiagnosticCheckMatches: 0,
    totalCueTargetComparisons: 0,
  };

  for (let index = 0; index < rawCases.length; index += 1) {
    const { analysis, blockingCounts } = analyzeCase(rawCases[index], index, seenCaseIds);
    analyzedCases.push(analysis);
    totalInitialFindings += analysis.initialFindingCount;
    totalSubmittedLaterRounds += analysis.submittedLaterRounds;
    potentiallyAvoidableRounds += analysis.potentiallyAvoidableRounds;
    findingCounts = addFindingCounts(findingCounts, analysis.counts);
    blockingFindingCounts = addFindingCounts(blockingFindingCounts, blockingCounts);
    inspectionCost = addInspectionCost(inspectionCost, analysis.inspectionCost);

    for (const round of analysis.rounds) {
      if (round.blockingFindingCount > 0) totalBlockingLaterRounds += 1;
      if (round.status === "mixed") mixedRounds += 1;
      else if (round.status === "not-covered") notCoveredRounds += 1;
      else if (round.status === "no-blocking-findings") noBlockingFindingRounds += 1;
    }
  }

  return {
    cases: analyzedCases,
    summary: {
      totalCases: analyzedCases.length,
      totalInitialFindings,
      totalSubmittedLaterRounds,
      totalBlockingLaterRounds,
      potentiallyAvoidableRounds,
      mixedRounds,
      notCoveredRounds,
      noBlockingFindingRounds,
      findingCounts,
      blockingFindingCounts,
      inspectionCost,
    },
  };
}
