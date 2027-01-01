// Private examples supplied with the cross-provider pace contract. A changing
// constraint reduces the ceiling twice, while the applied setting stays at six.
export const hour = 3_600_000;
export const observation = Date.UTC(2026, 11, 1, 9);

export function fleetExample(asOf = observation) {
  const before = asOf - hour;
  const change = asOf + hour;
  const shortfall = asOf + 2 * hour;
  const through = asOf + 3 * hour;
  const rate = (value: number, basis: string, observedAt: number, validUntil: number) => ({
    value,
    lower: value,
    upper: value,
    basis,
    observedAt,
    validUntil,
  });
  const effectivePace = rate(6, "setting", before, through);
  function slice(startAt: number, endAt: number, claude: number, codex: number) {
    const prior = endAt <= asOf;
    const observedAt = prior ? before : asOf;
    const supply = (value: number) =>
      rate(value, prior ? "estimate" : "projection", observedAt, endAt);
    const shared = (remainingPoints: number) => ({
      startAt: asOf - 25 * hour,
      endAt: asOf + 143 * hour,
      limit: "week",
      scope: "shared",
      observedAt,
      remainingPoints,
    });
    const availableRate = supply(claude + codex);
    return {
      startAt,
      endAt,
      availableRate,
      feasibleCeiling: supply(claude + codex),
      effectivePace,
      observedRate: prior ? rate(5.5, "measured", asOf, change) : null,
      reasons: prior ? {} : { observedRate: "future" },
      coverage: { included: ["claude", "codex"], missing: [], knownSubtotal: availableRate },
      sources: [
        {
          route: "claude",
          bindingLimit: startAt >= change ? "reserve" : "week",
          periods: [
            shared(prior ? 33 : 30),
            {
              startAt: before,
              endAt: asOf + 4 * hour,
              limit: "short",
              scope: "model",
              observedAt,
              remainingPoints: prior ? 84 : 72,
            },
          ],
          availableRate: supply(claude),
          exemptRate: supply(1),
          residualRate: supply(claude - 1),
          reason: null,
        },
        {
          route: "codex",
          bindingLimit: codex ? "week" : "eligibility",
          periods: [shared(prior ? 28 : 26)],
          availableRate: supply(codex),
          exemptRate: supply(0),
          residualRate: supply(codex),
          reason: null,
        },
      ],
    };
  }
  return {
    version: 1,
    asOf,
    unit: "reference-jobs-per-hour",
    mixId: "fictional-two-routes-2026-12-01",
    history: [
      {
        ...slice(before, asOf, 5, 3),
        observedCoverage: {
          mixId: "fictional-two-routes-2026-12-01",
          included: ["claude", "codex"],
          excluded: ["gemini", "other", "grok"],
          reportedAt: asOf,
        },
      },
    ],
    outlook: [
      slice(asOf, change, 5, 3),
      slice(change, shortfall, 4, 3),
      slice(shortfall, through, 4, 0),
    ],
    firstConstraint: { at: change, route: "claude", limit: "reserve" },
    firstUncoveredAt: shortfall,
  };
}

export function currentFleet(now = observation) {
  const full = fleetExample(now);
  const first = full.outlook[0];
  if (!first) throw new Error("The example needs a current interval.");
  return {
    ...full,
    history: [],
    firstConstraint: null,
    firstUncoveredAt: null,
    outlook: [first] as const,
  };
}

export function incompleteFleet(reason = "unconverted", now = observation) {
  const full = currentFleet(now);
  const [first] = full.outlook;
  const [claude, codex] = first.sources;
  if (!claude || !codex) throw new Error("Expected both example sources.");
  return {
    ...full,
    outlook: [
      {
        ...first,
        availableRate: null,
        feasibleCeiling: null,
        reasons: { observedRate: "future", availableRate: "partial", feasibleCeiling: "partial" },
        coverage: {
          included: ["codex"],
          missing: [{ route: "claude", reason }],
          knownSubtotal: codex.availableRate,
        },
        sources: [
          {
            ...claude,
            bindingLimit: null,
            reason,
            availableRate: null,
            exemptRate: null,
            residualRate: null,
            periods: claude.periods.map((p) =>
              reason === "stale" ? { ...p, observedAt: now - hour } : p
            ),
          },
          codex,
        ],
      },
    ],
  };
}

export function unknownExemption(now = observation) {
  const full = currentFleet(now);
  const [slice] = full.outlook;
  return {
    ...full,
    outlook: [
      {
        ...slice,
        feasibleCeiling: null,
        reasons: { ...slice.reasons, feasibleCeiling: "unknown-exempt" },
        sources: slice.sources.map((source) =>
          source.route === "claude"
            ? {
                ...source,
                reason: "unknown-exempt",
                exemptRate: null,
                residualRate: null,
              }
            : source
        ),
      },
    ],
  };
}

export function planOnly(now = observation) {
  const full = currentFleet(now);
  const [slice] = full.outlook;
  return {
    ...full,
    outlook: [
      {
        ...slice,
        effectivePace: null,
        reasons: { ...slice.reasons, effectivePace: "plan-only" },
      },
    ],
  };
}
