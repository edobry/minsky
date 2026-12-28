import { describe, expect, test } from "bun:test";
import {
  analyzeRelatedFindings,
  generateRelatedCheckCandidates,
  ReplayRelatedFindingsValidationError,
  type CandidateTargetSite,
  type InitialFindingCue,
  type LaterFinding,
  type LaterFindingOrigin,
  type RelatedFindingsCase,
} from "./replay-related-findings";

const INVOICE_PATH = "src/billing/invoice.ts";
const CREDIT_PATH = "src/billing/credit.ts";
const AUTH_PATH = "src/auth/guard.ts";

const SITE_DISCOUNT = "src/billing/invoice.ts#applyDiscount";
const SITE_TAX = "src/billing/invoice.ts#applyTax";
const SITE_FEE = "src/billing/invoice.ts#applyFee";
const SITE_CREDIT = "src/billing/credit.ts#applyCredit";
const SITE_COOKIE = "src/auth/guard.ts#checkCookie";

const MECH_NULL_GUARD = "missing-null-guard";
const MECH_TENANT_SCOPE = "missing-tenant-scope";
const ORIGIN_INITIAL: LaterFindingOrigin = "present-at-first-review";

const TAX_CHECK: CandidateTargetSite = {
  candidateId: "check-tax",
  siteId: SITE_TAX,
  path: INVOICE_PATH,
  mechanism: MECH_NULL_GUARD,
};
const CREDIT_CHECK: CandidateTargetSite = {
  ...TAX_CHECK,
  candidateId: "check-credit",
  path: CREDIT_PATH,
  siteId: SITE_CREDIT,
};
const FEE_CHECK: CandidateTargetSite = {
  ...TAX_CHECK,
  candidateId: "check-fee",
  siteId: SITE_FEE,
};

function makeSyntheticCase(overrides: Partial<RelatedFindingsCase> = {}): RelatedFindingsCase {
  return {
    caseId: "synthetic-case-01",
    firstHeadSites: [TAX_CHECK],
    initialFindings: [
      {
        findingId: "init-1",
        siteId: SITE_DISCOUNT,
        path: INVOICE_PATH,
        mechanism: MECH_NULL_GUARD,
      },
    ],
    laterRounds: [
      {
        roundId: "round-2",
        roundNumber: 2,
        findings: [
          {
            findingId: "later-1",
            siteId: SITE_TAX,
            path: INVOICE_PATH,
            mechanism: MECH_NULL_GUARD,
            blocking: true,
            origin: ORIGIN_INITIAL,
            evidence: "supported",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("generateRelatedCheckCandidates", () => {
  test("matches distinct site with same mechanism and tracks path-only diagnostic separately", () => {
    const initialCues: InitialFindingCue[] = [
      {
        findingId: "init-1",
        siteId: SITE_DISCOUNT,
        path: `./${INVOICE_PATH}`,
        mechanism: MECH_NULL_GUARD,
      },
    ];
    const targets: CandidateTargetSite[] = [
      {
        candidateId: "target-strict-same-file",
        siteId: SITE_TAX,
        path: INVOICE_PATH,
        mechanism: MECH_NULL_GUARD,
      },
      {
        candidateId: "target-path-control",
        siteId: "src/billing/invoice.ts#formatTotal",
        path: "src\\billing\\invoice.ts",
        mechanism: "rounding-overflow",
      },
      {
        candidateId: "target-strict-other-file",
        siteId: SITE_CREDIT,
        path: CREDIT_PATH,
        mechanism: MECH_NULL_GUARD,
      },
      {
        candidateId: "target-non-match",
        siteId: "src/reporting/export.ts#serializeRow",
        path: "src/reporting/export.ts",
        mechanism: "csv-escaping",
      },
    ];

    const matches = generateRelatedCheckCandidates(initialCues, targets);

    expect(matches).toHaveLength(4);
    expect(matches[0]).toEqual({
      candidateId: "target-strict-same-file",
      siteId: SITE_TAX,
      path: INVOICE_PATH,
      mechanism: MECH_NULL_GUARD,
      isOriginalSite: false,
      strictMatched: true,
      matchedInitialFindingIds: ["init-1"],
      pathDiagnosticMatched: true,
      pathDiagnosticInitialFindingIds: ["init-1"],
      pathOnlyWithoutMechanism: false,
    });
    expect(matches[1]).toEqual({
      candidateId: "target-path-control",
      siteId: "src/billing/invoice.ts#formatTotal",
      path: INVOICE_PATH,
      mechanism: "rounding-overflow",
      isOriginalSite: false,
      strictMatched: false,
      matchedInitialFindingIds: [],
      pathDiagnosticMatched: true,
      pathDiagnosticInitialFindingIds: ["init-1"],
      pathOnlyWithoutMechanism: true,
    });
    expect(matches[2]).toEqual({
      candidateId: "target-strict-other-file",
      siteId: SITE_CREDIT,
      path: CREDIT_PATH,
      mechanism: MECH_NULL_GUARD,
      isOriginalSite: false,
      strictMatched: true,
      matchedInitialFindingIds: ["init-1"],
      pathDiagnosticMatched: false,
      pathDiagnosticInitialFindingIds: [],
      pathOnlyWithoutMechanism: false,
    });
    expect(matches[3]).toEqual({
      candidateId: "target-non-match",
      siteId: "src/reporting/export.ts#serializeRow",
      path: "src/reporting/export.ts",
      mechanism: "csv-escaping",
      isOriginalSite: false,
      strictMatched: false,
      matchedInitialFindingIds: [],
      pathDiagnosticMatched: false,
      pathDiagnosticInitialFindingIds: [],
      pathOnlyWithoutMechanism: false,
    });
  });

  test("excludes every original initial site even when another initial cue shares the mechanism", () => {
    const initialCues: InitialFindingCue[] = [
      {
        findingId: "init-1",
        siteId: "src/auth/guard.ts#checkHeader",
        path: AUTH_PATH,
        mechanism: MECH_TENANT_SCOPE,
      },
      {
        findingId: "init-2",
        siteId: SITE_COOKIE,
        path: AUTH_PATH,
        mechanism: MECH_TENANT_SCOPE,
      },
    ];
    const targets: CandidateTargetSite[] = [
      {
        candidateId: "later-repeat-of-init-2",
        siteId: SITE_COOKIE,
        path: AUTH_PATH,
        mechanism: MECH_TENANT_SCOPE,
      },
    ];

    const matches = generateRelatedCheckCandidates(initialCues, targets);

    expect(matches[0]).toEqual({
      candidateId: "later-repeat-of-init-2",
      siteId: SITE_COOKIE,
      path: AUTH_PATH,
      mechanism: MECH_TENANT_SCOPE,
      isOriginalSite: true,
      strictMatched: false,
      matchedInitialFindingIds: [],
      pathDiagnosticMatched: false,
      pathDiagnosticInitialFindingIds: [],
      pathOnlyWithoutMechanism: false,
    });
  });
});

describe("analyzeRelatedFindings", () => {
  test("counts a covered initial-change defect as eligible and keeps same-file unrelated defect as diagnostic-only", () => {
    const eligibleCase = makeSyntheticCase();
    const pathControlCase = makeSyntheticCase({
      caseId: "synthetic-path-control",
      firstHeadSites: [
        {
          candidateId: "currency-format",
          siteId: "src/billing/invoice.ts#formatCurrency",
          path: INVOICE_PATH,
          mechanism: "locale-mismatch",
        },
      ],
      laterRounds: [
        {
          roundId: "round-2",
          roundNumber: 2,
          findings: [
            {
              findingId: "later-control",
              siteId: "src/billing/invoice.ts#formatCurrency",
              path: INVOICE_PATH,
              mechanism: "locale-mismatch",
              blocking: true,
              origin: ORIGIN_INITIAL,
              evidence: "supported",
            },
          ],
        },
      ],
    });

    const report = analyzeRelatedFindings([eligibleCase, pathControlCase]);

    expect(report.cases[0]?.rounds[0]?.status).toBe("fully-covered");
    expect(report.cases[0]?.rounds[0]?.potentiallyAvoidable).toBe(true);
    expect(report.cases[0]?.rounds[0]?.findings[0]?.classification).toBe("eligible");

    expect(report.cases[1]?.rounds[0]?.status).toBe("not-covered");
    expect(report.cases[1]?.rounds[0]?.potentiallyAvoidable).toBe(false);
    expect(report.cases[1]?.rounds[0]?.findings[0]?.classification).toBe("uncovered");
    expect(report.cases[1]?.rounds[0]?.findings[0]?.candidateMatch?.pathOnlyWithoutMechanism).toBe(
      true
    );

    expect(report.summary.potentiallyAvoidableRounds).toBe(1);
    expect(report.summary.notCoveredRounds).toBe(1);
    expect(report.summary.inspectionCost.strictCandidateSites).toBe(1);
    expect(report.summary.inspectionCost.pathDiagnosticSites).toBe(2);
    expect(report.summary.inspectionCost.pathOnlyControlSites).toBe(1);
  });

  test("reports unrelated same-file findings even outside the first-head inventory", () => {
    const control: LaterFinding = {
      findingId: "unrelated",
      siteId: SITE_FEE,
      path: INVOICE_PATH,
      mechanism: MECH_TENANT_SCOPE,
      blocking: true,
      origin: ORIGIN_INITIAL,
      evidence: "supported",
    };
    for (const firstHeadSites of [[], [TAX_CHECK]]) {
      const input = makeSyntheticCase({
        firstHeadSites,
        laterRounds: [{ roundId: "control", roundNumber: 2, findings: [control] }],
      });

      const { cases, summary } = analyzeRelatedFindings([input]);

      const finding = cases[0]?.rounds[0]?.findings[0];
      expect(finding?.sameFileInitialFindingIds).toEqual(["init-1"]);
      expect(finding?.candidateMatch).toBeNull();
      expect(finding?.classification).toBe("uncovered");
      expect(summary.inspectionCost.evaluatedTargetSites).toBe(firstHeadSites.length);
      expect(summary.potentiallyAvoidableRounds).toBe(0);
    }
  });

  test("compares cited files independently of where the original obligation lives", () => {
    const billing = makeSyntheticCase();
    const round = billing.laterRounds[0];
    const target = round?.findings[0];
    if (!round || !target) throw new Error("Expected a later finding");
    const findings = [
      { ...target, citedPath: CREDIT_PATH },
      {
        ...target,
        findingId: "repeat",
        siteId: SITE_DISCOUNT,
        citedPath: `./${INVOICE_PATH}`,
      },
    ];

    const { cases, summary } = analyzeRelatedFindings([
      { ...billing, laterRounds: [{ ...round, findings }] },
    ]);

    const results = cases[0]?.rounds[0]?.findings;
    expect(results?.[0]?.sameFileInitialFindingIds).toEqual([]);
    expect(results?.[0]?.classification).toBe("eligible");
    expect(results?.[1]?.citedPath).toBe(INVOICE_PATH);
    expect(results?.[1]?.sameFileInitialFindingIds).toEqual(["init-1"]);
    expect(results?.[1]?.classification).toBe("repeated");
    expect(summary.potentiallyAvoidableRounds).toBe(0);
    expect(summary.inspectionCost.strictCheckMatches).toBe(1);
  });

  test("rejects an empty cited path instead of substituting the original site", () => {
    const input = makeSyntheticCase();
    const round = input.laterRounds[0];
    const target = round?.findings[0];
    if (!round || !target) throw new Error("Expected a later finding");
    const changed = { ...round, findings: [{ ...target, citedPath: "" }] };

    expect(() => analyzeRelatedFindings([{ ...input, laterRounds: [changed] }])).toThrow(
      ReplayRelatedFindingsValidationError
    );
  });

  test("keeps candidate matching invariant to later validation labels", () => {
    const supportedCase = makeSyntheticCase({ caseId: "label-supported" });
    const unsupportedLaterCase = makeSyntheticCase({
      caseId: "label-unsupported",
      laterRounds: [
        {
          roundId: "round-2",
          roundNumber: 2,
          findings: [
            {
              findingId: "later-1",
              siteId: SITE_TAX,
              path: INVOICE_PATH,
              mechanism: MECH_NULL_GUARD,
              blocking: false,
              origin: "introduced-later",
              evidence: "unsupported",
              isRepeatOfInitial: true,
            },
          ],
        },
      ],
    });

    const report = analyzeRelatedFindings([supportedCase, unsupportedLaterCase]);
    const supportedMatch = report.cases[0]?.rounds[0]?.findings[0]?.candidateMatch;
    const unsupportedMatch = report.cases[1]?.rounds[0]?.findings[0]?.candidateMatch;

    if (!supportedMatch || !unsupportedMatch) {
      throw new Error("Expected candidate matches for both cases");
    }
    expect(supportedMatch).toEqual(unsupportedMatch);
    expect(supportedMatch.strictMatched).toBe(true);
    expect(report.cases[1]?.rounds[0]?.findings[0]?.classification).toBe("repeated");
  });

  test("counts two eligible supported blocking defects in one round as a single avoidable round", () => {
    const twoInOneRound = makeSyntheticCase({
      caseId: "two-eligible-one-round",
      firstHeadSites: [TAX_CHECK, CREDIT_CHECK],
      laterRounds: [
        {
          roundId: "round-2",
          roundNumber: 2,
          findings: [
            {
              findingId: "later-1",
              siteId: SITE_TAX,
              path: INVOICE_PATH,
              mechanism: MECH_NULL_GUARD,
              blocking: true,
              origin: ORIGIN_INITIAL,
              evidence: "supported",
            },
            {
              findingId: "later-2",
              siteId: SITE_CREDIT,
              path: CREDIT_PATH,
              mechanism: MECH_NULL_GUARD,
              blocking: true,
              origin: ORIGIN_INITIAL,
              evidence: "supported",
            },
          ],
        },
      ],
    });

    const report = analyzeRelatedFindings([twoInOneRound]);

    expect(report.cases[0]?.potentiallyAvoidableRounds).toBe(1);
    expect(report.cases[0]?.rounds[0]?.status).toBe("fully-covered");
    expect(report.cases[0]?.rounds[0]?.eligibleBlockingFindingCount).toBe(2);
    expect(report.summary.potentiallyAvoidableRounds).toBe(1);
    expect(report.summary.findingCounts.eligible).toBe(2);
  });

  test("blocks round avoidability for newly introduced, repeated, unsupported, missing, mixed, and partial-coverage rounds", () => {
    const cases: RelatedFindingsCase[] = [
      makeSyntheticCase({
        caseId: "newly-introduced-case",
        laterRounds: [
          {
            roundId: "r2",
            roundNumber: 2,
            findings: [
              {
                findingId: "f-new",
                siteId: SITE_TAX,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: "introduced-later",
                evidence: "supported",
              },
            ],
          },
        ],
      }),
      makeSyntheticCase({
        caseId: "repeat-original-site-case",
        laterRounds: [
          {
            roundId: "r2",
            roundNumber: 2,
            findings: [
              {
                findingId: "f-repeat",
                siteId: SITE_DISCOUNT,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "supported",
              },
            ],
          },
        ],
      }),
      makeSyntheticCase({
        caseId: "unsupported-and-missing-case",
        laterRounds: [
          {
            roundId: "r2",
            roundNumber: 2,
            findings: [
              {
                findingId: "f-unsupported",
                siteId: SITE_TAX,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "unsupported",
              },
            ],
          },
          {
            roundId: "r3",
            roundNumber: 3,
            findings: [
              {
                findingId: "f-missing-evidence",
                siteId: SITE_FEE,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "missing",
              },
            ],
          },
          {
            roundId: "r4",
            roundNumber: 4,
            findings: [
              {
                findingId: "f-unknown-origin",
                siteId: "src/billing/invoice.ts#applyRebate",
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: "unknown",
                evidence: "supported",
              },
            ],
          },
        ],
      }),
      makeSyntheticCase({
        caseId: "mixed-finding-and-mixed-round-case",
        firstHeadSites: [TAX_CHECK, FEE_CHECK],
        laterRounds: [
          {
            roundId: "r2",
            roundNumber: 2,
            findings: [
              {
                findingId: "f-mixed-evidence",
                siteId: SITE_TAX,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "mixed",
              },
            ],
          },
          {
            roundId: "r3",
            roundNumber: 3,
            findings: [
              {
                findingId: "f-eligible",
                siteId: SITE_FEE,
                path: INVOICE_PATH,
                mechanism: MECH_NULL_GUARD,
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "supported",
              },
              {
                findingId: "f-uncovered",
                siteId: "src/billing/ledger.ts#postEntry",
                path: "src/billing/ledger.ts",
                mechanism: "double-entry-imbalance",
                blocking: true,
                origin: ORIGIN_INITIAL,
                evidence: "supported",
              },
            ],
          },
        ],
      }),
    ];

    const report = analyzeRelatedFindings(cases);

    expect(report.summary.potentiallyAvoidableRounds).toBe(0);
    expect(report.summary.mixedRounds).toBe(1);
    expect(report.summary.notCoveredRounds).toBe(6);
    expect(report.summary.findingCounts).toEqual({
      total: 8,
      eligible: 1,
      uncovered: 1,
      unsupported: 1,
      missing: 2,
      repeated: 1,
      newlyIntroduced: 1,
      mixed: 1,
    });
  });

  test("ignores non-blocking items when deciding round avoidability and refuses empty blocking rounds", () => {
    const withNonBlocking = makeSyntheticCase({
      caseId: "non-blocking-case",
      firstHeadSites: [TAX_CHECK, FEE_CHECK],
      laterRounds: [
        {
          roundId: "r2",
          roundNumber: 2,
          findings: [
            {
              findingId: "f-blocking-eligible",
              siteId: SITE_TAX,
              path: INVOICE_PATH,
              mechanism: MECH_NULL_GUARD,
              blocking: true,
              origin: ORIGIN_INITIAL,
              evidence: "supported",
            },
            {
              findingId: "f-nit-unsupported",
              siteId: "src/billing/invoice.ts#formatNote",
              path: INVOICE_PATH,
              mechanism: "naming-style",
              blocking: false,
              origin: ORIGIN_INITIAL,
              evidence: "unsupported",
            },
          ],
        },
        {
          roundId: "r3",
          roundNumber: 3,
          findings: [
            {
              findingId: "f-nit-only",
              siteId: SITE_FEE,
              path: INVOICE_PATH,
              mechanism: MECH_NULL_GUARD,
              blocking: false,
              origin: ORIGIN_INITIAL,
              evidence: "supported",
            },
          ],
        },
      ],
    });

    const report = analyzeRelatedFindings([withNonBlocking]);

    expect(report.cases[0]?.rounds[0]?.status).toBe("fully-covered");
    expect(report.cases[0]?.rounds[0]?.potentiallyAvoidable).toBe(true);
    expect(report.cases[0]?.rounds[1]?.status).toBe("no-blocking-findings");
    expect(report.cases[0]?.rounds[1]?.potentiallyAvoidable).toBe(false);
    expect(report.summary.potentiallyAvoidableRounds).toBe(1);
    expect(report.summary.totalSubmittedLaterRounds).toBe(2);
    expect(report.summary.totalBlockingLaterRounds).toBe(1);
    expect(report.summary.noBlockingFindingRounds).toBe(1);
    expect(report.summary.findingCounts.eligible).toBe(2);
    expect(report.summary.blockingFindingCounts.eligible).toBe(1);
  });

  test("charges every initial inspection even when no subsequent finding mentions it", () => {
    const sites = [TAX_CHECK, CREDIT_CHECK, FEE_CHECK];
    const absent = makeSyntheticCase({ caseId: "quiet", firstHeadSites: sites, laterRounds: [] });
    const reported = makeSyntheticCase({ firstHeadSites: sites });

    const { cases, summary } = analyzeRelatedFindings([absent, reported]);

    if (!cases[0] || !cases[1]) throw new Error("Expected both inventory reports");
    expect(cases[0].inspectionCost).toEqual(cases[1].inspectionCost);
    expect(cases[0]?.inspectionCost).toEqual({
      evaluatedTargetSites: 3,
      strictCandidateSites: 3,
      pathDiagnosticSites: 2,
      pathOnlyControlSites: 0,
      strictCheckMatches: 3,
      pathDiagnosticCheckMatches: 2,
      totalCueTargetComparisons: 3,
    });
    expect(summary.potentiallyAvoidableRounds).toBe(1);
    expect(cases[1]?.rounds[0]?.findings[0]?.candidateMatch?.candidateId).toBe("check-tax");
  });

  test("withholds credit outside the frozen site, path and obligation", () => {
    for (const firstHeadSites of [
      [],
      [FEE_CHECK],
      [{ ...TAX_CHECK, mechanism: MECH_TENANT_SCOPE }],
      [{ ...TAX_CHECK, path: CREDIT_PATH }],
    ]) {
      const { cases, summary } = analyzeRelatedFindings([makeSyntheticCase({ firstHeadSites })]);
      expect(cases[0]?.rounds[0]?.findings[0]?.candidateMatch).toBeNull();
      expect(summary.findingCounts.uncovered).toBe(1);
      expect(summary.potentiallyAvoidableRounds).toBe(0);
    }
  });

  test("charges two separate obligations at one site once per check and once per location", () => {
    const second = { ...TAX_CHECK, candidateId: "tenant", mechanism: MECH_TENANT_SCOPE };
    const { summary } = analyzeRelatedFindings([
      makeSyntheticCase({ firstHeadSites: [second, TAX_CHECK] }),
    ]);

    expect(summary.inspectionCost.evaluatedTargetSites).toBe(1);
    expect(summary.inspectionCost.totalCueTargetComparisons).toBe(2);
    expect(summary.inspectionCost.pathOnlyControlSites).toBe(0);
    expect(summary.potentiallyAvoidableRounds).toBe(1);
  });

  test("requires a separate first-head inventory and accepts an explicitly empty search", () => {
    const { firstHeadSites, ...incomplete } = makeSyntheticCase();
    expect(firstHeadSites).toEqual([TAX_CHECK]);
    expect(() => analyzeRelatedFindings([incomplete as RelatedFindingsCase])).toThrow(
      "cases[0].firstHeadSites"
    );
    const empty = analyzeRelatedFindings([{ ...incomplete, firstHeadSites: [] }]);
    expect(empty.summary.inspectionCost.evaluatedTargetSites).toBe(0);
    expect(empty.summary.potentiallyAvoidableRounds).toBe(0);
  });

  test("refuses duplicate candidate ids and duplicate site obligations", () => {
    for (const extra of [
      { ...CREDIT_CHECK, candidateId: TAX_CHECK.candidateId },
      { ...TAX_CHECK, candidateId: "also-tax" },
    ]) {
      expect(() =>
        analyzeRelatedFindings([makeSyntheticCase({ firstHeadSites: [TAX_CHECK, extra] })])
      ).toThrow(ReplayRelatedFindingsValidationError);
    }
  });

  test("a second report of one eligible obligation cannot earn another round", () => {
    const example = makeSyntheticCase();
    const first = example.laterRounds[0];
    const reported = first?.findings[0];
    if (!first || !reported) throw new Error("Expected the first follow-up blocker");
    const repeat = {
      roundId: "later-repeat",
      roundNumber: 3,
      findings: [{ ...reported, findingId: "reported-again" }],
    };
    // Input order must not decide which earlier submission gets credit.
    const { cases, summary } = analyzeRelatedFindings([
      { ...example, laterRounds: [repeat, first] },
    ]);

    expect(
      cases[0]?.rounds.map((round) => [round.roundNumber, round.potentiallyAvoidable])
    ).toEqual([
      [2, true],
      [3, false],
    ]);

    expect(summary.findingCounts.repeated).toBe(1);
    expect(summary.potentiallyAvoidableRounds).toBe(1);
    expect(summary.inspectionCost.strictCheckMatches).toBe(1);
  });

  test("rejects a missing blocker after an eligible one at its exact position", () => {
    const example = makeSyntheticCase();
    const round = example.laterRounds[0];
    const blocker = round?.findings[0];
    if (!round || !blocker) throw new Error("Expected a blocker before the hole");
    const findings = new Array<LaterFinding>(2);
    findings[0] = blocker;

    expect(() =>
      analyzeRelatedFindings([{ ...example, laterRounds: [{ ...round, findings }] }])
    ).toThrow("cases[0].laterRounds[0].findings[1]");
  });

  test("also rejects sparse initial and standalone candidate inputs", () => {
    const example = makeSyntheticCase();
    expect(() =>
      analyzeRelatedFindings([{ ...example, initialFindings: new Array<InitialFindingCue>(1) }])
    ).toThrow("cases[0].initialFindings[0]");
    expect(() =>
      generateRelatedCheckCandidates(example.initialFindings, new Array<CandidateTargetSite>(1))
    ).toThrow("targetSites[0]");
  });

  test("validates malformed inputs with typed validation errors", () => {
    const captureValidationError = (fn: () => unknown): ReplayRelatedFindingsValidationError => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(ReplayRelatedFindingsValidationError);
        return error as ReplayRelatedFindingsValidationError;
      }
      throw new Error("Expected ReplayRelatedFindingsValidationError");
    };

    const nonArrayErr = captureValidationError(() =>
      analyzeRelatedFindings("not-an-array" as unknown as RelatedFindingsCase[])
    );
    expect(nonArrayErr.code).toBe("INVALID_INPUT");

    const emptySiteErr = captureValidationError(() =>
      analyzeRelatedFindings([
        makeSyntheticCase({
          initialFindings: [
            {
              findingId: "init-1",
              siteId: "   ",
              path: "src/a.ts",
              mechanism: MECH_NULL_GUARD,
            },
          ],
        }),
      ])
    );
    expect(emptySiteErr.code).toBe("EMPTY_STRING");
    expect(emptySiteErr.field).toBe("cases[0].initialFindings[0].siteId");

    const dupCaseErr = captureValidationError(() =>
      analyzeRelatedFindings([makeSyntheticCase(), makeSyntheticCase()])
    );
    expect(dupCaseErr.code).toBe("DUPLICATE_ID");

    const badRoundNumErr = captureValidationError(() =>
      analyzeRelatedFindings([
        makeSyntheticCase({
          laterRounds: [
            {
              roundId: "r1",
              roundNumber: 1,
              findings: [],
            },
          ],
        }),
      ])
    );
    expect(badRoundNumErr.code).toBe("INVALID_ROUND_NUMBER");

    const badEvidenceErr = captureValidationError(() =>
      analyzeRelatedFindings([
        makeSyntheticCase({
          laterRounds: [
            {
              roundId: "r2",
              roundNumber: 2,
              findings: [
                {
                  findingId: "f1",
                  siteId: "src/a.ts#fn",
                  path: "src/a.ts",
                  mechanism: MECH_NULL_GUARD,
                  blocking: true,
                  origin: ORIGIN_INITIAL,
                  evidence: "bogus" as unknown as "supported",
                },
              ],
            },
          ],
        }),
      ])
    );
    expect(badEvidenceErr.code).toBe("INVALID_ENUM_VALUE");
  });
});
