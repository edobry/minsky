import { describe, expect, test } from "bun:test";
import type { PriorityEvidence, PriorityPolicy } from "./chat-priorities";
import { selectWorkAdmission } from "./work-admission";
import type {
  AdmissionDecision,
  AdmissionHold,
  AdmissionInput,
  AdmissionJob,
  AdmissionResource,
  AdmissionWindow,
  ResourceHoldReason,
} from "./work-admission";

const NOW = Date.parse("2026-01-06T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CLAUDE = "resource-claude";
const CODEX = "resource-codex";
const GEMINI = "resource-gemini";
const CLAUDE_MODEL = "model-claude";
const CODEX_MODEL = "model-codex";
const GEMINI_MODEL = "model-gemini";
const WEEK = "week";
const SHORT = "five-hour";
const CLAUDE_SUBSCRIPTION = "subscription-claude";
const UNDATED_EVIDENCE = "evidence-undated";
const EXPIRED_EVIDENCE = "evidence-expired";
const BINDING_MISMATCH = "binding-mismatch";
const COST_UNMEASURED = "cost-unmeasured";
const COST_EXCEEDS_HEADROOM = "cost-exceeds-headroom";
const PACE_TARGET_REACHED = "pace-target-reached";
const INVALID_RESOURCE_IDENTITY = "resource-identity-invalid";
const INDEPENDENT_HOLD = "independent-hold";
const INELIGIBLE_FUNDING = "not-included-capacity";
const EXHAUSTED_WINDOW = "window-exhausted";

const PROVIDER_STOPPED = "provider-stopped";
const FIRST_JOB = "job-first";
const SECOND_JOB = "job-second";

function makeWindow(overrides: Partial<AdmissionWindow> = {}): AdmissionWindow {
  return {
    windowId: WEEK,
    models: "all",
    binding: { kind: "bound", accountRef: "account-claude" },
    periodStartsAt: NOW - HOUR,
    periodEndsAt: NOW + 7 * DAY - HOUR,
    observedAt: NOW - MINUTE,
    evidenceExpiresAt: NOW + 10 * MINUTE,
    remainingPoints: 100,
    committedPoints: 0,
    reserves: [],
    pace: { targetPointsPerHour: null, observedPointsPerHour: null },
    ...overrides,
  };
}

function makeResource(overrides: Partial<AdmissionResource> = {}): AdmissionResource {
  return {
    resourceId: CLAUDE,
    provider: "anthropic",
    accountRef: "account-claude",
    subscriptionId: CLAUDE_SUBSCRIPTION,
    planId: "plan-claude",
    models: [CLAUDE_MODEL],
    funding: "included",
    policyRank: 1,
    windowCoverage: "complete",
    windows: [makeWindow()],
    ...overrides,
  };
}

function makeProviderResource(
  provider: string,
  resourceId: string,
  modelId: string,
  policyRank: number
): AdmissionResource {
  const accountRef = `account-${provider}`;
  return makeResource({
    resourceId,
    provider,
    accountRef,
    subscriptionId: `subscription-${provider}`,
    planId: `plan-${provider}`,
    models: [modelId],
    policyRank,
    windows: [makeWindow({ binding: { kind: "bound", accountRef } })],
  });
}

function cost(points: number, resourceId = CLAUDE, modelId = CLAUDE_MODEL, windowId = WEEK) {
  return { resourceId, modelId, windowId, points, measuredAt: NOW - DAY };
}

function makeJob(overrides: Partial<AdmissionJob> = {}): AdmissionJob {
  return {
    jobId: FIRST_JOB,
    ready: true,
    priorityRank: 1,
    waitingSince: NOW - HOUR,
    models: [CLAUDE_MODEL],
    planIds: "any",
    subscriptionIds: "any",
    measuredCosts: [cost(10)],
    ...overrides,
  };
}

function decide(overrides: Partial<AdmissionInput> = {}): AdmissionDecision {
  return selectWorkAdmission({
    assessedAt: NOW,
    jobs: [makeJob()],
    resources: [makeResource()],
    holds: [],
    ...overrides,
  });
}

function proposed(decision: AdmissionDecision): string | null {
  return decision.kind === "propose"
    ? `${decision.proposal.jobId}@${decision.proposal.resourceId}`
    : null;
}

function expectResourceHold(decision: AdmissionDecision, reason: ResourceHoldReason): void {
  expect(decision.kind).toBe("hold");
  expect(decision.held.flatMap((job) => job.resources.map((entry) => entry.reason))).toContain(
    reason
  );
}

const weekReserve = {
  reserveId: "reserve-operator",
  points: 5,
  startsAt: NOW - HOUR,
  endsAt: NOW + 7 * DAY - HOUR,
};

describe("selectWorkAdmission", () => {
  describe("included capacity", () => {
    test("uses a fresh week above a five-point reserve when no rate or target exists", () => {
      const decision = decide({
        resources: [makeResource({ windows: [makeWindow({ reserves: [weekReserve] })] })],
      });

      expect(decision).toMatchObject({
        kind: "propose",
        reason: "first-eligible-in-policy-order",
        proposal: {
          jobId: FIRST_JOB,
          resourceId: CLAUDE,
          provider: "anthropic",
          accountRef: "account-claude",
          subscriptionId: CLAUDE_SUBSCRIPTION,
          planId: "plan-claude",
          modelId: CLAUDE_MODEL,
          validUntil: NOW + 10 * MINUTE,
          windows: [
            {
              windowId: WEEK,
              costPoints: 10,
              reservedPoints: 5,
              headroomPoints: 95,
              headroomAfterPoints: 85,
              paceTargetPointsPerHour: null,
            },
          ],
        },
      });
    });

    test.each([
      ["anthropic", CLAUDE, CLAUDE_MODEL],
      ["openai", CODEX, CODEX_MODEL],
      ["google", GEMINI, GEMINI_MODEL],
    ])("proposes compatible work on %s", (provider, resourceId, modelId) => {
      const decision = decide({
        jobs: [makeJob({ models: [modelId], measuredCosts: [cost(3, resourceId, modelId)] })],
        resources: [
          makeProviderResource("anthropic", CLAUDE, CLAUDE_MODEL, 1),
          makeProviderResource("openai", CODEX, CODEX_MODEL, 2),
          makeProviderResource("google", GEMINI, GEMINI_MODEL, 3),
        ],
      });

      expect(decision).toMatchObject({
        kind: "propose",
        proposal: { provider, resourceId, modelId },
      });
    });

    test("moves to another provider when the preferred one is held", () => {
      const decision = decide({
        jobs: [
          makeJob({
            models: [CLAUDE_MODEL, CODEX_MODEL],
            measuredCosts: [cost(10), cost(10, CODEX, CODEX_MODEL)],
          }),
        ],
        resources: [makeResource(), makeProviderResource("openai", CODEX, CODEX_MODEL, 2)],
        holds: [
          {
            holdId: "hold-claude",
            scope: { kind: "provider", id: "anthropic" },
            startsAt: null,
            endsAt: null,
          },
        ],
      });

      expect(proposed(decision)).toBe(`${FIRST_JOB}@${CODEX}`);
    });

    test.each(["paid", "fallback", "unknown"] as const)("excludes %s funding", (funding) => {
      expectResourceHold(decide({ resources: [makeResource({ funding })] }), INELIGIBLE_FUNDING);
    });
  });

  describe("evidence", () => {
    const cases: Array<[string, Partial<AdmissionWindow>, ResourceHoldReason]> = [
      ["expired evidence", { evidenceExpiresAt: NOW }, EXPIRED_EVIDENCE],
      ["undated evidence", { observedAt: null }, UNDATED_EVIDENCE],
      ["future evidence", { observedAt: NOW + 1 }, UNDATED_EVIDENCE],
      ["no evidence expiry", { evidenceExpiresAt: null }, EXPIRED_EVIDENCE],
      ["a prior period's reading", { observedAt: NOW - 2 * HOUR }, "evidence-from-earlier-period"],
      ["an ended period", { periodEndsAt: NOW }, "period-not-current"],
      ["a period not yet started", { periodStartsAt: NOW + 1 }, "period-not-current"],
      ["an unknown period", { periodEndsAt: null }, "period-unknown"],
      ["no balance", { remainingPoints: null }, "balance-unknown"],
      ["an impossible balance", { remainingPoints: 101 }, "balance-unknown"],
      ["invalid commitments", { committedPoints: Number.NaN }, "commitment-invalid"],
      [
        "another account",
        { binding: { kind: "bound", accountRef: "account-other" } },
        BINDING_MISMATCH,
      ],
      ["an unbound account", { binding: { kind: "unbound" } }, BINDING_MISMATCH],
      ["an anonymous account", { binding: { kind: "anonymous" } }, BINDING_MISMATCH],
    ];

    test.each(cases)("holds on %s", (_name, overrides, reason) => {
      expectResourceHold(
        decide({ resources: [makeResource({ windows: [makeWindow(overrides)] })] }),
        reason
      );
    });

    test("accepts an older reading until its stated expiry", () => {
      const windows = [makeWindow({ observedAt: NOW - 50 * MINUTE, evidenceExpiresAt: NOW + 1 })];

      expect(decide({ resources: [makeResource({ windows })] })).toMatchObject({
        kind: "propose",
        proposal: { validUntil: NOW + 1 },
      });
    });

    test.each(["partial", "unknown"] as const)("holds on %s window coverage", (windowCoverage) => {
      expectResourceHold(
        decide({ resources: [makeResource({ windowCoverage })] }),
        "window-coverage-incomplete"
      );
    });

    test("holds when no window governs the model", () => {
      expectResourceHold(
        decide({ resources: [makeResource({ windows: [] })] }),
        "no-applicable-window"
      );
    });
  });

  describe("costs and windows", () => {
    test("holds when a cost is absent instead of estimating one", () => {
      expectResourceHold(decide({ jobs: [makeJob({ measuredCosts: [] })] }), COST_UNMEASURED);
    });

    test("does not borrow a cost measured on another resource", () => {
      expectResourceHold(
        decide({ jobs: [makeJob({ measuredCosts: [cost(10, CODEX)] })] }),
        COST_UNMEASURED
      );
    });

    test("uses the highest of several measurements", () => {
      expectResourceHold(
        decide({
          jobs: [makeJob({ measuredCosts: [cost(10), cost(60)] })],
          resources: [makeResource({ windows: [makeWindow({ remainingPoints: 50 })] })],
        }),
        COST_EXCEEDS_HEADROOM
      );
    });

    test("holds on a scarce short window despite an ample week", () => {
      const windows = [
        makeWindow(),
        makeWindow({ windowId: SHORT, periodEndsAt: NOW + HOUR, remainingPoints: 4 }),
      ];
      const jobs = [makeJob({ measuredCosts: [cost(1), cost(8, CLAUDE, CLAUDE_MODEL, SHORT)] })];

      const decision = decide({ jobs, resources: [makeResource({ windows })] });

      expect(decision.held).toEqual([
        {
          jobId: FIRST_JOB,
          reason: "no-eligible-resource",
          resources: [
            {
              resourceId: CLAUDE,
              modelId: CLAUDE_MODEL,
              reason: COST_EXCEEDS_HEADROOM,
              windowId: SHORT,
              holdId: null,
            },
          ],
        },
      ]);
    });

    test("ignores a window that governs only other models", () => {
      const windows = [
        makeWindow(),
        makeWindow({ windowId: SHORT, models: ["model-other"], remainingPoints: 0 }),
      ];

      expect(decide({ resources: [makeResource({ windows })] }).kind).toBe("propose");
    });

    test("subtracts points already committed to other jobs", () => {
      const windows = [makeWindow({ remainingPoints: 30, committedPoints: 21 })];

      expectResourceHold(decide({ resources: [makeResource({ windows })] }), COST_EXCEEDS_HEADROOM);
    });

    test("allows a job that ends exactly at the reserve and holds one point below", () => {
      const at = (remainingPoints: number) =>
        decide({
          resources: [
            makeResource({ windows: [makeWindow({ remainingPoints, reserves: [weekReserve] })] }),
          ],
        });

      expect(at(15).kind).toBe("propose");
      expectResourceHold(at(14), COST_EXCEEDS_HEADROOM);
      expectResourceHold(at(5), EXHAUSTED_WINDOW);
    });

    test("applies a reserve only inside its dates", () => {
      const withDates = (startsAt: number, endsAt: number) =>
        decide({
          resources: [
            makeResource({
              windows: [
                makeWindow({
                  remainingPoints: 12,
                  reserves: [{ ...weekReserve, startsAt, endsAt }],
                }),
              ],
            }),
          ],
        });

      expectResourceHold(withDates(NOW, NOW + DAY), COST_EXCEEDS_HEADROOM);
      expect(withDates(NOW - DAY, NOW).kind).toBe("propose");
      expect(withDates(NOW + MINUTE, NOW + DAY)).toMatchObject({
        kind: "propose",
        proposal: { validUntil: NOW + MINUTE },
      });
    });

    test("holds on a reserve whose size is invalid", () => {
      const windows = [makeWindow({ reserves: [{ ...weekReserve, points: Number.NaN }] })];

      expectResourceHold(decide({ resources: [makeResource({ windows })] }), "reserve-invalid");
    });
  });

  describe("pace", () => {
    const cases: Array<[string, number, number | null, ResourceHoldReason | null]> = [
      ["admits below an explicit target", 2, 1, null],
      ["holds at an explicit target", 2, 2, PACE_TARGET_REACHED],
      ["holds when an explicit target has no measured rate", 2, null, "pace-unmeasured"],
      ["treats a zero target as a pause", 0, null, PACE_TARGET_REACHED],
    ];

    test.each(cases)("%s", (_name, targetPointsPerHour, observedPointsPerHour, reason) => {
      const windows = [makeWindow({ pace: { targetPointsPerHour, observedPointsPerHour } })];
      const decision = decide({ resources: [makeResource({ windows })] });

      if (reason === null) expect(decision.kind).toBe("propose");
      else expectResourceHold(decision, reason);
    });
  });

  describe("unverified input", () => {
    const BLANKS = ["", " \t"];
    const BEYOND_DATE_RANGE = Number.MAX_VALUE;
    const malformedPeriods: Array<[string, number | null, number | null]> = [
      ["an unreadable start", Number.NaN, NOW + DAY],
      ["an unreadable start and a past end", Number.NaN, NOW - DAY],
      ["an unreadable end and a later start", NOW + DAY, Number.NaN],
      ["an infinite start", Number.POSITIVE_INFINITY, null],
      ["an infinite end", null, Number.NEGATIVE_INFINITY],
      ["a negative end", null, -1],
      ["an end before its start", NOW + DAY, NOW - DAY],
      ["an end equal to its start", NOW, NOW],
    ];
    const codex = makeProviderResource("openai", CODEX, CODEX_MODEL, 2);

    function withWindow(overrides: Partial<AdmissionWindow>): AdmissionResource {
      return makeResource({ windows: [makeWindow(overrides)] });
    }

    function withBlankAccount(accountRef: string): AdmissionResource {
      return makeResource({
        accountRef,
        windows: [makeWindow({ binding: { kind: "bound", accountRef } })],
      });
    }

    const flexibleJob = makeJob({
      models: [CLAUDE_MODEL, CODEX_MODEL],
      measuredCosts: [
        cost(10),
        cost(10, CODEX, CODEX_MODEL),
        ...BLANKS.flatMap((blank) => [cost(10, blank), cost(10, CLAUDE, CLAUDE_MODEL, blank)]),
      ],
    });

    const cases: Array<[string, AdmissionResource, ResourceHoldReason]> = [
      ...BLANKS.flatMap((blank): Array<[string, AdmissionResource, ResourceHoldReason]> => {
        const name = JSON.stringify(blank);
        return [
          [`resource id ${name}`, makeResource({ resourceId: blank }), INVALID_RESOURCE_IDENTITY],
          [`provider ${name}`, makeResource({ provider: blank }), INVALID_RESOURCE_IDENTITY],
          [`account ${name}`, withBlankAccount(blank), INVALID_RESOURCE_IDENTITY],
          [
            `subscription ${name}`,
            makeResource({ subscriptionId: blank }),
            INVALID_RESOURCE_IDENTITY,
          ],
          [`plan ${name}`, makeResource({ planId: blank }), INVALID_RESOURCE_IDENTITY],
          [`window id ${name}`, withWindow({ windowId: blank }), "window-identity-invalid"],
          [
            `a limit on model ${name}`,
            makeResource({
              windows: [makeWindow(), makeWindow({ windowId: SHORT, models: [blank] })],
            }),
            "window-identity-invalid",
          ],
        ];
      }),
      ["a negative period start", withWindow({ periodStartsAt: -1 }), "period-unknown"],
      [
        "a negative reading date",
        withWindow({ periodStartsAt: -2, observedAt: -1 }),
        "period-unknown",
      ],
      [
        "a period end beyond the date range",
        withWindow({ periodEndsAt: BEYOND_DATE_RANGE }),
        "period-unknown",
      ],
      [
        "an evidence expiry beyond the date range",
        withWindow({ evidenceExpiresAt: BEYOND_DATE_RANGE }),
        EXPIRED_EVIDENCE,
      ],
      ["an unreadable reading date", withWindow({ observedAt: Number.NaN }), UNDATED_EVIDENCE],
      ...[-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map(
        (observedPointsPerHour): [string, AdmissionResource, ResourceHoldReason] => [
          `a measured pace of ${observedPointsPerHour}`,
          withWindow({ pace: { targetPointsPerHour: 2, observedPointsPerHour } }),
          "pace-unmeasured",
        ]
      ),
      ...malformedPeriods.map(
        ([name, startsAt, endsAt]): [string, AdmissionResource, ResourceHoldReason] => [
          `a reserve with ${name}`,
          withWindow({ reserves: [{ ...weekReserve, startsAt, endsAt }] }),
          "reserve-invalid",
        ]
      ),
    ];

    test.each(cases)("holds only the resource with %s", (_name, resource, reason) => {
      expectResourceHold(decide({ jobs: [flexibleJob], resources: [resource] }), reason);
      expect(proposed(decide({ jobs: [flexibleJob], resources: [resource, codex] }))).toBe(
        `${FIRST_JOB}@${CODEX}`
      );
    });

    test.each(malformedPeriods)(
      "keeps an applicable hold with %s in force for its scope only",
      (_name, startsAt, endsAt) => {
        const holds: AdmissionHold[] = [
          {
            holdId: "hold-undated",
            scope: { kind: "provider", id: "anthropic" },
            startsAt,
            endsAt,
          },
        ];
        const alone = decide({ jobs: [flexibleJob], holds });

        expectResourceHold(alone, "hold-period-invalid");
        expect(alone.held[0]?.resources[0]?.holdId).toBe("hold-undated");
        expect(
          proposed(decide({ jobs: [flexibleJob], resources: [makeResource(), codex], holds }))
        ).toBe(`${FIRST_JOB}@${CODEX}`);
      }
    );

    test("reports an active operator hold ahead of a malformed one", () => {
      const scope = { kind: "all" } as const;
      const decision = decide({
        holds: [
          { holdId: "hold-a-undated", scope, startsAt: Number.NaN, endsAt: null },
          { holdId: "hold-b-operator", scope, startsAt: null, endsAt: null },
        ],
      });

      expectResourceHold(decision, INDEPENDENT_HOLD);
      expect(decision.held[0]?.resources[0]?.holdId).toBe("hold-b-operator");
    });

    test.each(BLANKS)("does not match on the blank model %j", (blank) => {
      const measuredCosts = [cost(10, CLAUDE, blank), cost(10)];
      const resources = [makeResource({ models: [blank, CLAUDE_MODEL] })];

      expectResourceHold(
        decide({ jobs: [makeJob({ models: [blank], measuredCosts })], resources }),
        "model-incompatible"
      );
      expect(
        decide({ jobs: [makeJob({ models: [blank, CLAUDE_MODEL], measuredCosts })], resources })
      ).toMatchObject({ kind: "propose", proposal: { modelId: CLAUDE_MODEL } });
    });

    test.each([-1, Number.NEGATIVE_INFINITY, Number.NaN])(
      "does not use a cost measured at %p",
      (measuredAt) => {
        expectResourceHold(
          decide({ jobs: [makeJob({ measuredCosts: [{ ...cost(10), measuredAt }] })] }),
          COST_UNMEASURED
        );
      }
    );

    test.each([
      ["an empty id", { jobId: "" }],
      ["a whitespace id", { jobId: " \t" }],
      ["a negative wait start", { waitingSince: -1 }],
      ["an unreadable wait start", { waitingSince: Number.NaN }],
      ["a wait start beyond the date range", { waitingSince: BEYOND_DATE_RANGE }],
    ])("passes over a job with %s", (_name, overrides) => {
      const decision = decide({ jobs: [makeJob(overrides), makeJob({ jobId: SECOND_JOB })] });

      expect(proposed(decision)).toBe(`${SECOND_JOB}@${CLAUDE}`);
      expect(decision.held.map((job) => job.reason)).toEqual(["job-invalid"]);
    });

    test("imposes no pace hold without a target, whatever the measured rate", () => {
      const pace = { targetPointsPerHour: null, observedPointsPerHour: -1 };

      expect(decide({ resources: [withWindow({ pace })] }).kind).toBe("propose");
    });
  });

  describe("order", () => {
    const first = makeJob({ waitingSince: NOW - HOUR });
    const second = makeJob({ jobId: SECOND_JOB, waitingSince: NOW - 2 * HOUR });

    test("follows changed priorities ahead of wait order", () => {
      const prioritized = (firstRank: number, secondRank: number) =>
        proposed(
          decide({
            jobs: [
              { ...first, priorityRank: firstRank },
              { ...second, priorityRank: secondRank },
            ],
          })
        );

      expect(prioritized(1, 2)).toBe(`${FIRST_JOB}@${CLAUDE}`);
      expect(prioritized(2, 1)).toBe(`${SECOND_JOB}@${CLAUDE}`);
    });

    test("puts the longest wait first at equal priority", () => {
      expect(proposed(decide({ jobs: [first, second] }))).toBe(`${SECOND_JOB}@${CLAUDE}`);
    });

    test("gives the same decision for any input order and leaves input unchanged", () => {
      const jobs = [makeJob({ jobId: SECOND_JOB }), makeJob()];
      const resources = [
        makeResource({ resourceId: "resource-z" }),
        makeResource({ resourceId: CLAUDE }),
      ];
      const before = structuredClone({ jobs, resources });

      const forward = decide({ jobs, resources });
      const reversed = decide({
        jobs: [...jobs].reverse(),
        resources: [...resources].reverse(),
      });

      expect(proposed(forward)).toBe(`${FIRST_JOB}@${CLAUDE}`);
      expect(reversed).toEqual(forward);
      expect({ jobs, resources }).toEqual(before);
    });

    test("passes over a job that does not fit and reports why", () => {
      const decision = decide({
        jobs: [makeJob({ measuredCosts: [cost(200)] }), { ...second, priorityRank: 2 }],
      });

      expect(proposed(decision)).toBe(`${SECOND_JOB}@${CLAUDE}`);
      expect(decision.held.map((job) => job.jobId)).toEqual([FIRST_JOB]);
    });

    test("follows the job's model order before resource policy", () => {
      const decision = decide({
        jobs: [
          makeJob({
            models: [CODEX_MODEL, CLAUDE_MODEL],
            measuredCosts: [cost(1), cost(1, CODEX, CODEX_MODEL)],
          }),
        ],
        resources: [makeResource(), makeProviderResource("openai", CODEX, CODEX_MODEL, 9)],
      });

      expect(proposed(decision)).toBe(`${FIRST_JOB}@${CODEX}`);
    });
  });

  describe("compatibility and holds", () => {
    test.each([
      ["model", { models: ["model-other"] }, "model-incompatible"],
      ["plan", { planIds: ["plan-other"] }, "plan-incompatible"],
      ["subscription", { subscriptionIds: ["subscription-other"] }, "subscription-incompatible"],
    ] as Array<[string, Partial<AdmissionJob>, ResourceHoldReason]>)(
      "holds on an incompatible %s",
      (_name, overrides, reason) => {
        expectResourceHold(decide({ jobs: [makeJob(overrides)] }), reason);
      }
    );

    const scopes: Array<AdmissionHold["scope"]> = [
      { kind: "all" },
      { kind: "job", id: FIRST_JOB },
      { kind: "provider", id: "anthropic" },
      { kind: "account", id: "account-claude" },
      { kind: "subscription", id: CLAUDE_SUBSCRIPTION },
      { kind: "plan", id: "plan-claude" },
      { kind: "resource", id: CLAUDE },
      { kind: "model", id: CLAUDE_MODEL },
    ];

    test.each(scopes.map((scope) => [scope.kind, scope] as const))(
      "applies an independent %s hold only inside its dates",
      (_kind, scope) => {
        const withDates = (startsAt: number | null, endsAt: number | null) =>
          decide({ holds: [{ holdId: "hold-test", scope, startsAt, endsAt }] });

        expectResourceHold(withDates(null, null), INDEPENDENT_HOLD);
        expect(withDates(null, NOW).kind).toBe("propose");
        expect(withDates(NOW + 1, null)).toMatchObject({
          kind: "propose",
          proposal: { validUntil: NOW + 1 },
        });
      }
    );

    test("reassesses from the current constraints on each call", () => {
      const hold: AdmissionHold = {
        holdId: "hold-pause",
        scope: { kind: "all" },
        startsAt: null,
        endsAt: null,
      };

      expect(decide().kind).toBe("propose");
      expect(decide({ holds: [hold] }).kind).toBe("hold");
      expect(decide().kind).toBe("propose");
    });
  });

  describe("no speculative assignment", () => {
    test("leaves capacity idle when no work waits", () => {
      expect(decide({ jobs: [] })).toEqual({ kind: "hold", reason: "no-waiting-jobs", held: [] });
    });

    test.each([
      ["is not ready", { ready: false }, "job-not-ready"],
      ["starts waiting later", { waitingSince: NOW + 1 }, "job-not-ready"],
      ["has no valid priority", { priorityRank: Number.NaN }, "job-invalid"],
    ] as const)("holds a job that %s", (_name, overrides, reason) => {
      expect(decide({ jobs: [makeJob(overrides)] })).toEqual({
        kind: "hold",
        reason: "no-eligible-match",
        held: [{ jobId: FIRST_JOB, reason, resources: [] }],
      });
    });

    test("proposes one job even when capacity could fit several", () => {
      const decision = decide({ jobs: [makeJob(), makeJob({ jobId: SECOND_JOB })] });

      expect(proposed(decision)).toBe(`${FIRST_JOB}@${CLAUDE}`);
      expect(decision.held).toEqual([]);
    });

    test("holds duplicate identities", () => {
      expect(decide({ jobs: [makeJob(), makeJob()] }).held.map((job) => job.reason)).toEqual([
        "job-identity-ambiguous",
        "job-identity-ambiguous",
      ]);
      expectResourceHold(
        decide({ resources: [makeResource(), makeResource()] }),
        "resource-identity-ambiguous"
      );
      expectResourceHold(
        decide({ resources: [makeResource({ windows: [makeWindow(), makeWindow()] })] }),
        "window-identity-ambiguous"
      );
    });

    test("holds when the assessment clock is invalid", () => {
      expect(decide({ assessedAt: Number.NaN })).toEqual({
        kind: "hold",
        reason: "assessment-time-invalid",
        held: [],
      });
    });
  });
});

describe("existing OpenAI credits", () => {
  const route = {
    ...makeProviderResource("openai", CODEX, CODEX_MODEL, 1),
    funding: "openai-credits",
  } as const;
  const decision = {
    sourceRef: "current-owner-decision",
    authority: "operator",
    effect: "allow",
    effectiveAt: NOW - HOUR,
    validUntil: NOW + MINUTE,
  } as const;
  const operation = makeJob({
    operation: "indexing",
    models: [CODEX_MODEL],
    measuredCosts: [cost(2, CODEX, CODEX_MODEL)],
  });
  function creditUse(overrides: Partial<AdmissionInput> = {}) {
    return decide({ jobs: [operation], resources: [route], openAiCredits: decision, ...overrides });
  }

  test.each(["indexing", "embeddings", "work"] as const)(
    "admits %s on the authorized credit route with measured costs",
    (name) => {
      const result = creditUse({ jobs: [{ ...operation, operation: name }] });
      expect(result).toMatchObject({
        kind: "propose",
        proposal: {
          funding: "openai-credits",
          creditDecision: decision.sourceRef,
          validUntil: decision.validUntil,
          windows: [{ costPoints: 2, headroomAfterPoints: 98 }],
        },
      });
    }
  );

  test("neither a missing nor an obsolete decision authorizes a debit", () => {
    for (const openAiCredits of [
      { ...decision, effect: "deny" as const },
      { ...decision, effectiveAt: NOW + 1 },
      { ...decision, validUntil: NOW },
      { ...decision, sourceRef: " " },
    ]) {
      expectResourceHold(creditUse({ openAiCredits }), INELIGIBLE_FUNDING);
    }
    expectResourceHold(decide({ jobs: [operation], resources: [route] }), INELIGIBLE_FUNDING);
  });

  test("an authorization does not supply a meter, a cost or a fallback", () => {
    expectResourceHold(creditUse({ jobs: [{ ...operation, measuredCosts: [] }] }), COST_UNMEASURED);
    const [week] = route.windows;
    if (!week) throw new Error("missing fixture window");
    const balance = (remainingPoints: number | null) =>
      creditUse({ resources: [{ ...route, windows: [{ ...week, remainingPoints }] }] });
    expectResourceHold(balance(null), "balance-unknown");
    expectResourceHold(balance(0), EXHAUSTED_WINDOW);
    for (const other of [
      { ...route, provider: "google" },
      { ...route, funding: "paid" as const },
      { ...route, funding: "fallback" as const },
    ]) {
      expectResourceHold(creditUse({ resources: [other] }), INELIGIBLE_FUNDING);
    }
  });

  test.each(["purchase", "reset", "billing-change"] as const)(
    "does not treat %s as a credit-funded operation",
    (name) => {
      expectResourceHold(
        creditUse({ jobs: [{ ...operation, operation: name }] }),
        INELIGIBLE_FUNDING
      );
    }
  );
});

describe("ordinary pace after exempt work", () => {
  const current = {
    asOf: NOW,
    until: NOW + 5 * HOUR,
    validUntil: NOW + 5 * MINUTE,
    observedOrdinaryPointsPerHour: 1,
    uses: [{ useId: "one", points: 3, reflectedIn: "neither" as const }],
  };
  const pace = { targetPointsPerHour: 2, observedPointsPerHour: 1.9 };
  function ordinary(
    demand: Exclude<AdmissionWindow["exemptDemand"], undefined>,
    changes: Partial<AdmissionWindow> = {}
  ) {
    const window = makeWindow({ remainingPoints: 10, pace, exemptDemand: demand, ...changes });
    return decide({
      jobs: [makeJob({ measuredCosts: [cost(1)] })],
      resources: [makeResource({ windows: [window] })],
    });
  }

  test("ten points for five hours, with three owed, gives 1.4 per hour exactly once", () => {
    for (const reflectedIn of ["neither", "commitment", "meter"] as const) {
      const result = ordinary(
        { ...current, uses: [{ useId: "one", points: 3, reflectedIn }] },
        {
          remainingPoints: reflectedIn === "meter" ? 7 : 10,
          committedPoints: reflectedIn === "commitment" ? 3 : 0,
        }
      );
      expect(result).toMatchObject({
        kind: "propose",
        proposal: {
          validUntil: current.validUntil,
          windows: [
            { paceTargetPointsPerHour: 1.4, allocation: { ordinaryPoints: 7, shortfallPoints: 0 } },
          ],
        },
      });
    }
  });

  test("ordinary draw is compared to its own remaining rate", () => {
    expectResourceHold(
      ordinary({ ...current, observedOrdinaryPointsPerHour: 1.4 }),
      PACE_TARGET_REACHED
    );
    expectResourceHold(
      ordinary({ ...current, observedOrdinaryPointsPerHour: null }),
      "pace-unmeasured"
    );
    expect(ordinary({ ...current, uses: [] })).toMatchObject({
      kind: "propose",
      proposal: { windows: [{ paceTargetPointsPerHour: 2 }] },
    });
  });

  test("exempt demand above available capacity records the shortfall without a negative rate", () => {
    const result = ordinary({
      ...current,
      uses: [{ useId: "long", points: 13, reflectedIn: "neither" }],
    });
    expectResourceHold(result, PACE_TARGET_REACHED);
    expect(result.held[0]?.resources[0]).toMatchObject({
      windowId: WEEK,
      allocation: { ordinaryPoints: 0, shortfallPoints: 3 },
    });
  });

  test("unverified, duplicated or already expired evidence cannot raise ordinary pace", () => {
    for (const value of [
      null,
      { ...current, uses: [...current.uses, ...current.uses] },
      { ...current, until: NOW },
      { ...current, asOf: NOW + 1 },
      { ...current, asOf: NOW - 2 * MINUTE },
      { ...current, validUntil: NOW },
      { ...current, until: NOW + 8 * DAY },
      { ...current, uses: [{ useId: "one", points: -3, reflectedIn: "neither" as const }] },
      { ...current, uses: [{ useId: "one", points: 3, reflectedIn: "commitment" as const }] },
    ]) {
      expectResourceHold(ordinary(value), "exempt-use-unverified");
    }
  });

  test("absence of an hourly target stays distinct from zero", () => {
    expect(ordinary(current, { pace: { ...pace, targetPointsPerHour: null } }).kind).toBe(
      "propose"
    );
    expectResourceHold(
      ordinary(current, { pace: { ...pace, targetPointsPerHour: 0 } }),
      PACE_TARGET_REACHED
    );
  });
});

describe("scope of a pacing exemption", () => {
  const projectId = "aaaa1111-0000-4000-8000-000000000001";
  const conversation = "aaaa1111-0000-4000-8000-000000000002";
  const holder = "aaaa1111-0000-4000-8000-000000000003";
  const since = new Date(NOW - HOUR).toISOString();
  const subject = {
    area: "core",
    app: "codex",
    conversation,
    binding: { kind: "direct", reference: "request-1" },
  } as const;
  const work = { ...subject, projectId, scope: "delivery", eligibility: "eligible" } as const;
  const period = { pool: "shared", plan: "plan-claude", period: "current", revision: "one" };
  const exemption = {
    scope: work.scope,
    effect: "exempt-from-pacing",
    evidence: "decision",
    startsAt: NOW - HOUR,
    review: { ...period, kind: "period", expiresAt: NOW + 3 * MINUTE },
  } as const;
  const policy: PriorityPolicy = {
    version: 2,
    projectId,
    excluded: [],
    groups: [{ areas: ["core"], unresolved: [] }],
    chats: [{ ...subject, exemption }],
  };
  const assignment = {
    ...subject,
    projectId,
    scope: work.scope,
    verifiedAt: NOW,
    validUntil: NOW + 2 * MINUTE,
  };
  const facts: PriorityEvidence = {
    projectId,
    now: NOW,
    currentOwner: () => undefined,
    direct: [assignment],
    register: { core: { holder, app: "codex", since, phase: "active", log: [] } },
    periods: [{ ...period, observedAt: NOW, validUntil: NOW + MINUTE, usable: true }],
  };
  const pace = { targetPointsPerHour: 1, observedPointsPerHour: 3 };
  const week = makeWindow({ pace, period });
  const jobs = [makeJob({ work })];
  function scoped(overrides: Partial<AdmissionInput> = {}) {
    return decide({
      jobs,
      priorities: { policy, facts },
      resources: [makeResource({ windows: [week] })],
      ...overrides,
    });
  }

  test("a verified pacing exemption still counts when the delegated provider is stopped", () => {
    const resource = makeResource({ windows: [week] });
    const delegation = {
      jobId: FIRST_JOB,
      client: "codex",
      attemptId: "helper",
      routes: [
        {
          evidenceId: "verified",
          provider: "gemini",
          resourceId: resource.resourceId,
          payer: resource.provider,
          planId: resource.planId,
          subscriptionId: resource.subscriptionId,
          accountRef: resource.accountRef,
          modelId: CLAUDE_MODEL,
          verifiedAt: NOW,
          validUntil: NOW + MINUTE,
        },
      ],
    };
    const result = scoped({
      delegationPolicy: {
        authority: "operator",
        revision: "stop",
        sourceRef: "stop",
        preferred: [],
        effectiveAt: NOW,
        validUntil: NOW + MINUTE,
        providers: [{ provider: "gemini", effect: "stop" }],
      },
      jobs: [makeJob({ work, delegation })],
    });
    expectResourceHold(result, PROVIDER_STOPPED);
    expect(result.accounting?.rows).toMatchObject([{ pacing: "exempt", verified: true }]);
  });

  test("only the appointed chat and period can skip a positive soft target", () => {
    expect(scoped()).toMatchObject({
      kind: "propose",
      proposal: { validUntil: NOW + MINUTE, windows: [{ pacing: "exempt", costPoints: 10 }] },
    });
    const weighted = { ...policy, chats: [{ ...subject, weight: 100 }] };
    expectResourceHold(scoped({ priorities: { policy: weighted, facts } }), PACE_TARGET_REACHED);
    expectResourceHold(
      scoped({
        resources: [
          makeResource({ windows: [{ ...week, period: { ...period, revision: "other" } }] }),
        ],
      }),
      PACE_TARGET_REACHED
    );
    expectResourceHold(
      scoped({ priorities: { policy, facts: { ...facts, periods: [] } } }),
      PACE_TARGET_REACHED
    );
    expect(scoped({ priorities: { policy, facts: { ...facts, now: NOW - 1 } } }).kind).toBe("hold");
    expect(scoped({ priorities: { policy, facts: { ...facts, direct: [] } } }).kind).toBe("hold");
    expect(scoped({ jobs: [makeJob({ work: { ...work, scope: "other" } })] }).kind).toBe("hold");
  });

  test("a short limit and a pause still apply, including on a full week", () => {
    const on = (windows: AdmissionWindow[]) => scoped({ resources: [makeResource({ windows })] });
    expectResourceHold(
      on([{ ...week, pace: { ...pace, targetPointsPerHour: 0 } }]),
      PACE_TARGET_REACHED
    );
    expectResourceHold(
      on([{ ...week, remainingPoints: 5, reserves: [weekReserve] }]),
      EXHAUSTED_WINDOW
    );
    const both = makeJob({ work, measuredCosts: [cost(10), cost(1, CLAUDE, CLAUDE_MODEL, SHORT)] });
    const limited = makeResource({ windows: [week, makeWindow({ windowId: SHORT, pace })] });
    const result = scoped({ jobs: [both], resources: [limited] });
    expectResourceHold(result, PACE_TARGET_REACHED);
    expect(result.held[0]?.resources[0]?.windowId).toBe(SHORT);
    expectResourceHold(
      scoped({ resources: [makeResource({ funding: "paid" })] }),
      INELIGIBLE_FUNDING
    );
  });

  test("a returned helper stays paused and a different job can still run", () => {
    const support = {
      projectId,
      reference: "one",
      scope: work.scope,
      helper: subject,
      priorPause: "general",
      requester: { ...subject, active: true, conversation: holder },
      returned: "physical-return",
    };
    const result = scoped({
      jobs: [makeJob({ work: { ...work, support } }), makeJob({ work, jobId: SECOND_JOB })],
    });
    expect(proposed(result)).toBe(`${SECOND_JOB}@${CLAUDE}`);
    expect(result.held[0]).toMatchObject({ jobId: FIRST_JOB, reason: "work-ineligible" });
  });

  test("retains one accounting row per request and one weighted share per conversation", () => {
    const next = {
      ...subject,
      conversation: "aaaa1111-0000-4000-8000-000000000004",
      binding: { kind: "direct", reference: "second" },
    } as const;
    const another = { ...work, ...next };
    const offers = [work, another, work, { ...work, area: "unverified" }];
    const jobs = offers.map((item, i) => makeJob({ jobId: `job-${i}`, work: item }));
    const peerFacts = { ...facts, direct: [...facts.direct, { ...assignment, ...next }] };
    const weighted = {
      ...policy,
      chats: [
        { ...subject, weight: 100 },
        { ...next, weight: 50 },
      ],
    };
    const priorities = { policy: weighted, facts: peerFacts };
    const result = scoped({ jobs, priorities, resources: [makeResource()] });
    const accounting = result.accounting;
    if (!accounting) throw new Error("missing demand accounting");
    expect(accounting.rows.map((row) => row.jobId)).toEqual(jobs.map((item) => item.jobId));
    expect(accounting.rows.at(-1)?.verified).toBe(false);
    expect(accounting.shares.map((item) => item.fraction * 6)).toEqual([4, 2]);
    expect(scoped({ jobs: [...jobs].reverse(), priorities }).accounting?.shares).toEqual(
      accounting.shares
    );
  });

  test("a helper returned to its previous pause remains in accounting, never in the offer", () => {
    const support = {
      projectId,
      reference: "one",
      scope: work.scope,
      helper: subject,
      priorPause: "general",
      requester: { ...subject, active: true, conversation: holder },
      returned: "physical-return",
    };
    const result = scoped({
      jobs: [makeJob({ work: { ...work, support } })],
      resources: [makeResource()],
    });
    expect(result.kind).toBe("hold");
    expect(result.accounting?.rows).toMatchObject([
      {
        jobId: FIRST_JOB,
        eligibility: "held",
        pacing: "paced",
      },
    ]);
    expect(result.accounting?.shares).toEqual([]);
  });

  test("the operator's credit decision applies independently of a pacing exemption", () => {
    const direction = {
      sourceRef: "verified",
      authority: "operator",
      effect: "allow",
      effectiveAt: NOW - MINUTE,
      validUntil: null,
    } as const;
    const regular = { ...policy, chats: [{ ...subject, weight: 100 }] };
    for (const current of [policy, regular]) {
      const resource = makeResource({
        provider: "openai",
        funding: "openai-credits",
        windows: [
          {
            ...week,
            pace: {
              targetPointsPerHour: 1,
              observedPointsPerHour: 0,
            },
          },
        ],
      });
      const input = {
        priorities: { policy: current, facts },
        jobs: [makeJob({ work, operation: "indexing" })],
        resources: [resource],
      };
      expect(scoped({ ...input, openAiCredits: direction }).kind).toBe("propose");
      expectResourceHold(scoped(input), INELIGIBLE_FUNDING);
      expectResourceHold(
        scoped({ ...input, openAiCredits: { ...direction, effect: "deny" } }),
        INELIGIBLE_FUNDING
      );
      for (const operation of ["purchase", "billing-change", "reset"] as const) {
        expect(
          scoped({
            ...input,
            openAiCredits: direction,
            jobs: [makeJob({ work, operation })],
            resources: [makeResource()],
          }).kind
        ).toBe("hold");
      }
    }
  });

  test("underflow retains every charge and holds only the affected area's split", () => {
    const more = [
      { area: "core", conversation: "bbbb1111-0000-4000-8000-000000000004" },
      { area: "core", conversation: "bbbb1111-0000-4000-8000-000000000005" },
      { area: "elsewhere", conversation: "bbbb1111-0000-4000-8000-000000000006" },
    ].map(({ area, conversation }) => ({
      ...assignment,
      area,
      conversation,
      binding: { kind: "direct" as const, reference: conversation },
    }));
    const extraFacts: PriorityEvidence = {
      ...facts,
      direct: [...facts.direct, ...more],
      register: {
        ...facts.register,
        elsewhere: {
          holder: "bbbb1111-0000-4000-8000-000000000007",
          app: "codex",
          since,
          phase: "active",
          log: [],
        },
      },
    };
    const competing = [assignment, ...more].map((a, i) =>
      makeJob({
        jobId: `use-${i}`,
        work: { ...work, area: a.area, binding: a.binding, conversation: a.conversation },
      })
    );
    const result = scoped({
      jobs: competing,
      resources: [makeResource()],
      priorities: {
        policy: { ...policy, chats: [{ ...subject, weight: Number.MIN_VALUE }] },
        facts: extraFacts,
      },
    });
    expect(proposed(result)).toBe(`use-3@${CLAUDE}`);
    expect(result.accounting?.rows).toHaveLength(4);
    expect(result.accounting?.issues).toEqual([{ area: "core", reason: "unrepresentable-share" }]);
    expect(result.accounting?.shares).toMatchObject([{ area: "elsewhere", fraction: 1 }]);
  });

  test("a listed area cannot overcome a separate hold or an explicit exclusion", () => {
    expectResourceHold(
      scoped({
        holds: [{ holdId: "outage", scope: { kind: "all" }, startsAt: NOW, endsAt: null }],
      }),
      INDEPENDENT_HOLD
    );
    const excluded = { ...policy, chats: [], groups: [], excluded: ["core"] };
    const outcome = scoped({
      priorities: { policy: excluded, facts },
      resources: [makeResource()],
    });
    expect(outcome.kind).toBe("hold");
    expect(outcome.accounting?.shares).toEqual([]);
  });
});

describe("the host's measured workload", () => {
  const program = "claude" as const;
  const workload = { kind: "review", size: "s" } as const;
  const model = "claude-sonnet";
  const allowance = { limitId: "all", scope: "none", durationMinutes: 10080 };
  const resource = makeResource({ models: [model] });
  const planEpoch = "epoch-1";
  const period = { pool: "week", plan: resource.planId, period: planEpoch, revision: "current" };
  const week = makeWindow({ allowance, period });
  const jobs = [
    makeJob({
      models: [model],
      workload,
      // This earlier unbound quote cannot win against a measurement or an abstention.
      measuredCosts: [cost(1, CLAUDE, model)],
    }),
  ];
  const outcomes = [2, 3, 4].map((points, index) => {
    const startedAt = NOW - (6 - index) * HOUR;
    const endedAt = startedAt + MINUTE;
    const origin = { planEpoch, resetAt: NOW + DAY };
    return {
      ...workload,
      ...allowance,
      model,
      provider: "anthropic" as const,
      subscription: resource.subscriptionId,
      concurrency: "isolated" as const,
      outcomeId: `outcome-${index}`,
      workUnit: `review-${index}`,
      startedAt,
      endedAt,
      before: { ...origin, observedAt: startedAt, usedPercent: 10 },
      after: { ...origin, observedAt: endedAt, usedPercent: 10 + points },
    };
  });
  const demand = {
    program,
    planEpoch,
    planId: resource.planId,
    accountRef: resource.accountRef,
    revision: "policy-2",
    verifiedAt: NOW - MINUTE,
    validUntil: NOW + MINUTE,
    outcomes,
  };
  function measured(overrides: Partial<AdmissionResource> = {}) {
    return decide({ jobs, resources: [{ ...resource, windows: [week], demand, ...overrides }] });
  }

  test("uses the upper measured range for one matching plan, model and native allowance", () => {
    expect(measured()).toMatchObject({
      kind: "propose",
      proposal: {
        validUntil: demand.validUntil,
        windows: [{ allowance, costPoints: 4, headroomAfterPoints: 96 }],
        demandRevision: demand.revision,
      },
    });
    expectResourceHold(
      measured({ windows: [{ ...week, remainingPoints: 3 }] }),
      COST_EXCEEDS_HEADROOM
    );
  });

  test("changed entitlement, stale proof and missing evidence never reuse an older price", () => {
    for (const change of [
      { accountRef: "another" },
      { planId: "different" },
      { program: "codex" as const },
      { planEpoch: "epoch-2" },
      { validUntil: NOW },
      { verifiedAt: NOW + 1 },
      { outcomes: outcomes.slice(1) },
      { outcomes: outcomes.map((o) => ({ ...o, model: "claude-opus" })) },
      { outcomes: outcomes.map((o) => ({ ...o, size: "m" as const })) },
      { outcomes: outcomes.map((o) => ({ ...o, subscription: "unknown" })) },
      { outcomes: outcomes.map((o) => ({ ...o, concurrency: "unknown" as const })) },
    ]) {
      expectResourceHold(measured({ demand: { ...demand, ...change } }), COST_UNMEASURED);
    }
    expectResourceHold(measured({ windows: [makeWindow()] }), COST_UNMEASURED);
    // The authenticated plan ID can stay the same through an entitlement change.
    const next = { ...week, period: { ...period, period: "epoch-2" } };
    expectResourceHold(measured({ windows: [next] }), COST_UNMEASURED);
    expectResourceHold(
      measured({ windows: [{ ...week, allowance: { ...allowance, durationMinutes: 300 } }] }),
      COST_UNMEASURED
    );
  });
});

describe("provider direction for delegated work", () => {
  const stop = {
    authority: "operator",
    sourceRef: "operator-direction",
    revision: "r2",
    effectiveAt: NOW - MINUTE,
    validUntil: NOW + 6 * MINUTE,
    providers: [{ provider: "gemini", effect: "stop" }],
    preferred: [],
  } as const;
  const routed = makeProviderResource("third-party", GEMINI, "opaque-model", 0);
  const route = {
    evidenceId: "route-1",
    resourceId: GEMINI,
    payer: routed.provider,
    accountRef: routed.accountRef,
    subscriptionId: routed.subscriptionId,
    planId: routed.planId,
    modelId: "opaque-model",
    provider: "gemini",
    verifiedAt: NOW - MINUTE,
    validUntil: NOW + 4 * MINUTE,
  };
  const assignment = (client: string, attemptId: string) =>
    makeJob({
      models: [route.modelId],
      measuredCosts: [cost(1, GEMINI, route.modelId)],
      delegation: { client, attemptId, jobId: FIRST_JOB, routes: [route] },
    });

  test.each(["codex", "claude"])(
    "%s cannot send pinned or retried work through a different payer",
    (client) => {
      for (const attempt of ["initial", "retry"]) {
        const result = decide({
          delegationPolicy: stop,
          jobs: [assignment(client, attempt)],
          resources: [routed],
        });
        expectResourceHold(result, PROVIDER_STOPPED);
        expect(result.held[0]?.resources[0]?.direction).toMatchObject({
          provider: "gemini",
          revision: "r2",
          sourceRef: stop.sourceRef,
          validUntil: route.validUntil,
        });
      }
    }
  );

  test("only an explicitly allowed alternative may win a fresh offer, in operator order", () => {
    const otherRoute = { ...route, modelId: "alternative", provider: "claude", evidenceId: "r3" };
    const second = { ...routed, models: [otherRoute.modelId, route.modelId] };
    const ordinary = assignment("codex", "from-queue");
    const both = {
      ...ordinary,
      models: [route.modelId, otherRoute.modelId],
      measuredCosts: [cost(1, GEMINI, route.modelId), cost(2, GEMINI, otherRoute.modelId)],
      delegation: {
        client: "codex",
        jobId: FIRST_JOB,
        attemptId: "from-queue",
        routes: [route, otherRoute],
      },
    };
    const request = { jobs: [both], resources: [second] };
    const other = { provider: otherRoute.provider, effect: "allow" } as const;
    const preferred = {
      ...stop,
      preferred: [otherRoute.provider, route.provider],
      providers: [{ provider: route.provider, effect: "allow" }, other],
    } as const;
    expect(decide({ ...request, delegationPolicy: preferred })).toMatchObject({
      kind: "propose",
      proposal: {
        modelId: otherRoute.modelId,
        validUntil: route.validUntil,
        direction: { provider: "claude" },
      },
    });
    expectResourceHold(decide({ ...request, delegationPolicy: stop }), "provider-not-allowed");
    expect(
      decide({ ...request, delegationPolicy: { ...stop, providers: [other, ...stop.providers] } })
    ).toMatchObject({
      kind: "propose",
      proposal: { modelId: otherRoute.modelId },
    });
    expectResourceHold(
      decide({
        ...request,
        jobs: [ordinary],
        delegationPolicy: { ...stop, providers: [other, ...stop.providers] },
      }),
      PROVIDER_STOPPED
    );
  });

  test("the short allowance protects its floor after commitments, including on an allowed exception", () => {
    const committed = 2;
    const short = (remainingPoints: number, committedPoints = committed) =>
      makeWindow({
        windowId: SHORT,
        binding: { kind: "bound", accountRef: routed.accountRef },
        reserves: [{ ...weekReserve, points: 3 }],
        remainingPoints,
        committedPoints,
      });
    const offer = assignment("claude", "first");
    const floors = [{ resourceId: GEMINI, windowId: SHORT, points: 5 }];
    const policy = {
      ...stop,
      providers: [
        {
          provider: route.provider,
          effect: "stop",
          floors,
          exceptions: [
            {
              sourceRef: "manual",
              client: "claude",
              jobId: FIRST_JOB,
              attemptId: "first",
              resourceId: GEMINI,
              modelId: route.modelId,
              evidenceId: route.evidenceId,
              startsAt: NOW,
              validUntil: NOW + MINUTE,
            },
          ],
        },
      ],
    } as const;
    const check = (window?: AdmissionWindow, holds: AdmissionHold[] = []) =>
      decide({
        jobs: [
          {
            ...offer,
            measuredCosts: [...offer.measuredCosts, cost(1, GEMINI, route.modelId, SHORT)],
          },
        ],
        resources: [{ ...routed, windows: [...routed.windows, ...(window ? [window] : [])] }],
        delegationPolicy: policy,
        holds,
      });
    // Exactly seven leaves zero available. With a half point more, the job still costs one.
    expectResourceHold(check(short(7)), EXHAUSTED_WINDOW);
    expectResourceHold(check(short(7.5)), COST_EXCEEDS_HEADROOM);
    const exact = check(short(8));
    expect(exact).toMatchObject({
      kind: "propose",
      proposal: { validUntil: NOW + MINUTE, direction: { exceptionRef: "manual" } },
    });
    if (exact.kind !== "propose") throw new Error("expected offer");
    expect(exact.proposal.windows.find((w) => w.windowId === SHORT)).toMatchObject({
      reservedPoints: 5,
      headroomAfterPoints: 0,
    });
    // The same two points are already on the meter.
    expect(check(short(6, 0))).toEqual(exact);
    expectResourceHold(check(), "provider-allowance-unverified");
    expectResourceHold(
      check({ ...short(8), models: ["other-model"] }),
      "provider-allowance-unverified"
    );
    expectResourceHold(
      check(short(9), [
        { holdId: "external", scope: { kind: "all" }, startsAt: NOW, endsAt: null },
      ]),
      INDEPENDENT_HOLD
    );
  });
});
