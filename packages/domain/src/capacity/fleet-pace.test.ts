import { expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { projectFleet, type FleetIntervalInput } from "./fleet-pace";

const asOf = Date.UTC(2026, 11, 1, 9);
const mixId = "fictional-two-routes-2026-12-01";
const earlier = asOf - HOUR_MS;
const end = asOf + 3 * HOUR_MS;
const exact = (value: number) => ({ lower: value, value, upper: value });

function interval(index: number): FleetIntervalInput {
  const startAt = asOf + index * HOUR_MS;
  const endAt = startAt + HOUR_MS;
  const history = index < 0;
  const observedAt = history ? earlier : asOf;
  const claude = index < 1 ? 5 : 4;
  const codex = index < 2 ? 3 : 0;
  const week = {
    startAt: earlier - 24 * HOUR_MS,
    endAt: earlier + 144 * HOUR_MS,
    observedAt,
    limit: "week" as const,
    scope: "shared" as const,
  };
  return {
    startAt,
    endAt,
    sources: [
      {
        route: "claude",
        resource: "private-A",
        mixId,
        observedAt,
        validUntil: endAt,
        periods: [
          { ...week, remainingPoints: history ? 33 : 30 },
          {
            startAt: earlier,
            endAt: earlier + 5 * HOUR_MS,
            limit: "short",
            scope: "model",
            remainingPoints: history ? 84 : 72,
            observedAt,
          },
        ],
        bindingLimit: index < 1 ? "week" : "reserve",
        available: exact(claude),
        exempt: exact(1),
        funded: new Map([["running", { ...exact(1), exempt: exact(1) }]]),
        residual: exact(claude - 1),
        reason: null,
      },
      {
        route: "codex",
        resource: "private-B",
        mixId,
        observedAt,
        validUntil: endAt,
        periods: [{ ...week, remainingPoints: history ? 28 : 26 }],
        bindingLimit: index < 2 ? "week" : "eligibility",
        available: exact(codex),
        exempt: exact(0),
        residual: exact(codex),
        reason: null,
      },
    ],
    shared: { observedAt, validUntil: endAt, limits: [] },
    setting: {
      kind: "applied",
      evidence: { source: "private-instruction", dependsOn: [], exceptions: [] },
      mixId,
      observedAt: earlier,
      validUntil: end,
      ...exact(6),
    },
    measured: history
      ? { mixId, ...exact(5.5), observedAt: asOf, validUntil: asOf + HOUR_MS }
      : null,
    demand: {
      observedAt,
      validUntil: endAt,
      active: [
        {
          id: "running",
          route: "claude",
          eligible: ["claude"],
          machine: "private-host",
          rate: exact(1),
        },
      ],
      machines: [{ id: "private-host", rate: 9, occupied: 1 }],
      offers: [
        { id: "flexible", machine: "private-host", rate: 8, eligible: ["claude", "codex"] },
        { id: "pinned", machine: "private-host", rate: 1, eligible: ["claude"] },
      ],
    },
  };
}

const complete = () => ({ asOf, mixId, history: [interval(-1)], outlook: [0, 1, 2].map(interval) });

test("available, feasible, measured and applied rates have separate evidence and event times", () => {
  const result = projectFleet(complete());
  const series = result?.fleetPace;
  expect(series?.version).toBe(1);
  expect(series?.unit).toBe("reference-jobs-per-hour");
  expect(series?.history[0]?.observedRate?.value).toBe(5.5);
  expect(series?.outlook.map((s) => s.availableRate?.value)).toEqual([8, 7, 4]);
  expect(series?.outlook.map((s) => s.feasibleCeiling?.value)).toEqual([8, 7, 4]);
  expect(series?.outlook.map((s) => s.effectivePace?.value)).toEqual([6, 6, 6]);
  expect(
    series?.outlook.every((s) => s.observedRate === null && s.reasons.observedRate === "future")
  ).toBe(true);
  expect(series?.firstConstraint).toEqual({
    at: asOf + HOUR_MS,
    route: "claude",
    limit: "reserve",
  });
  expect(series?.firstUncoveredAt).toBe(asOf + 2 * HOUR_MS);
  expect(result?.placements[0]?.ceiling).toBe(7);
  expect(JSON.stringify(series)).not.toContain("private-");
  expect(JSON.stringify(series)).not.toContain("flexible");
});

function one(point: FleetIntervalInput) {
  return projectFleet({ asOf, mixId, history: [], outlook: [point] })?.fleetPace.outlook[0];
}

test("unconverted, stale and contradictory routes keep dated evidence and only a subtotal", () => {
  for (const reason of ["unconverted", "stale", "conflict"] as const) {
    const point = interval(0);
    const sources = point.sources.map((s) => {
      if (s.route !== "claude") return s;
      if (reason === "stale")
        return {
          ...s,
          observedAt: earlier,
          validUntil: asOf,
          periods: s.periods.map((p) => ({ ...p, observedAt: earlier })),
        };
      if (reason === "unconverted") return { ...s, mixId: "another-mix" };
      // A conflict takes precedence over an otherwise populated estimate.
      return { ...s, reason };
    });
    const slice = one({ ...point, sources });
    expect(slice?.coverage.included).toEqual(["codex"]);
    expect(slice?.coverage.missing).toEqual([{ route: "claude", reason }]);
    expect(slice?.coverage.knownSubtotal?.value).toBe(3);
    expect(slice?.availableRate).toBeNull();
    expect(slice?.feasibleCeiling).toBeNull();
    expect(slice?.effectivePace?.value).toBe(6);
    expect(slice?.sources[0]).toMatchObject({
      availableRate: null,
      exemptRate: null,
      residualRate: null,
      bindingLimit: null,
      reason,
    });
    expect(slice?.sources[0]?.periods.map((p) => p.remainingPoints)).toEqual([30, 72]);
    expect(slice?.reasons).toEqual({
      observedRate: "future",
      availableRate: "partial",
      feasibleCeiling: "partial",
    });
  }
});

test("unknown exemptions leave total supply visible but cannot fund ordinary offers", () => {
  const point = interval(0);
  const sources = point.sources.map((s) => (s.route === "claude" ? { ...s, exempt: null } : s));
  const slice = one({ ...point, sources });
  expect(slice?.availableRate?.value).toBe(8);
  expect(slice?.coverage.included).toEqual(["claude", "codex"]);
  expect(slice?.feasibleCeiling).toBeNull();
  expect(slice?.reasons.feasibleCeiling).toBe("unknown-exempt");
  expect(slice?.sources[0]?.reason).toBe("unknown-exempt");
  expect(slice?.sources[0]?.residualRate).toBeNull();
});

test("a plan is not an applied setting and a stale one cannot outlive its evidence", () => {
  const point = interval(0);
  if (!point.setting) throw new Error("Missing setting");
  const planned = one({ ...point, setting: { ...point.setting, kind: "plan" } });
  expect(planned?.effectivePace).toBeNull();
  expect(planned?.reasons.effectivePace).toBe("plan-only");
  expect(planned?.feasibleCeiling?.value).toBe(8);
  const expired = one({ ...point, setting: { ...point.setting, validUntil: asOf } });
  expect(expired?.effectivePace).toBeNull();
  expect(expired?.reasons.effectivePace).toBe("stale");
});

test("relabeling a physical resource cannot double the known subtotal", () => {
  const point = interval(0);
  const samePool = one({
    ...point,
    sources: point.sources.map((s) => ({ ...s, resource: "same" })),
  });
  expect(samePool?.availableRate).toBeNull();
  expect(samePool?.coverage.knownSubtotal).toBeNull();
  expect(samePool?.coverage.missing).toEqual([
    { route: "claude", reason: "conflict" },
    { route: "codex", reason: "conflict" },
  ]);
  expect(samePool?.sources.map((s) => s.periods.length)).toEqual([2, 1]);
  const first = point.sources[0];
  if (!first) throw new Error("Missing resource");
  expect(one({ ...point, sources: [first, first] })).toBeUndefined();
});

test("later evidence cannot rewrite the previous hour or disclose an unseen reading", () => {
  const past = interval(-1);
  if (!past.measured) throw new Error("Missing prior measurement");
  const late = {
    ...past,
    measured: { ...past.measured, observedAt: asOf + 1 },
    sources: past.sources.map((s) =>
      s.route === "claude"
        ? {
            ...s,
            periods: s.periods.map((p) => ({ ...p, observedAt: asOf + 1, remainingPoints: 91 })),
          }
        : s
    ),
  };
  const previous = projectFleet({ ...complete(), history: [late] })?.fleetPace.history[0];
  expect(previous?.observedRate).toBeNull();
  expect(previous?.availableRate).toBeNull();
  expect(previous?.coverage.knownSubtotal?.value).toBe(3);
  expect(previous?.sources[0]?.periods.some((p) => p.remainingPoints === 91)).toBe(false);
});

test("a recovery separates a brief deficit from a sustained one and gaps hide its onset", () => {
  const first = interval(0);
  const last = interval(2);
  if (!first.setting || !last.setting) throw new Error("Missing applied setting");
  const brief = { ...first, setting: { ...first.setting, ...exact(9) } };
  const event = (outlook: FleetIntervalInput[]) =>
    projectFleet({ ...complete(), outlook })?.fleetPace.firstUncoveredAt;
  expect(event([brief, interval(1), last])).toBe(last.startAt);
  expect(event([brief, interval(1)])).toBeNull();
  expect(event([first, last])).toBeNull();
  expect(event([first, { ...interval(1), demand: null }, last])).toBeNull();
  const uncertain = { ...last, setting: { ...last.setting, lower: 3, upper: 8 } };
  expect(event([first, interval(1), uncertain])).toBeNull();
  expect(event([brief, last])).toBeNull();
});

test("free machine slots limit ordinary work, with exempt uncertainty in the correct direction", () => {
  const point = interval(0);
  if (!point.demand) throw new Error("Missing demand");
  const demand = {
    ...point.demand,
    active: point.demand.active.map((a) => ({ ...a, rate: { lower: 0.5, value: 1, upper: 1.5 } })),
    machines: [{ id: "private-host", rate: 1, occupied: 1.5 }],
  };
  const sources = point.sources.map((s) =>
    s.route === "claude"
      ? {
          ...s,
          funded: new Map([
            [
              "running",
              { lower: 0.5, value: 1, upper: 1.5, exempt: { lower: 0.5, value: 1, upper: 1.5 } },
            ],
          ]),
          exempt: { lower: 0.5, value: 1, upper: 1.5 },
          residual: { lower: 3.5, value: 4, upper: 4.5 },
        }
      : s
  );
  const limited = one({ ...point, sources, demand });
  expect(limited?.availableRate?.value).toBe(8);
  expect(limited?.feasibleCeiling).toMatchObject({ lower: 1.5, value: 2, upper: 2.5 });
  expect(limited?.effectivePace?.value).toBe(6);
  const missing = one({ ...point, demand: null });
  expect(missing?.availableRate?.value).toBe(8);
  expect(missing?.feasibleCeiling).toBeNull();
  expect(missing?.reasons.feasibleCeiling).toBe("missing");
  const blocked = one({
    ...point,
    demand: { ...demand, machines: [{ id: "private-host", rate: 0, occupied: 1.5 }] },
  });
  expect(blocked?.feasibleCeiling?.value).toBe(1);
});

test("a portfolio has one route roster and ordered, nonoverlapping intervals on each side of the clock", () => {
  const valid = complete();
  const first = interval(0);
  expect(projectFleet({ ...valid, history: [first] })).toBeNull();
  expect(projectFleet({ ...valid, outlook: [interval(-1)] })).toBeNull();
  expect(projectFleet({ ...valid, outlook: [first, first] })).toBeNull();
  expect(projectFleet({ ...valid, outlook: [interval(1), first] })).toBeNull();
  expect(
    projectFleet({ ...valid, outlook: [{ ...first, sources: first.sources.slice(1) }] })
  ).toBeNull();
  expect(projectFleet({ ...valid, outlook: [{ ...first, endAt: first.startAt }] })).toBeNull();
  expect(projectFleet({ ...valid, mixId: " " })).toBeNull();
  expect(projectFleet({ ...valid, asOf: Number.NaN })).toBeNull();
  expect(
    projectFleet({ ...valid, history: [], outlook: [first, interval(2)] })?.fleetPace
      .firstUncoveredAt
  ).toBeNull();
});

test("an unidentified mix retains only native periods and cannot manufacture rates or events", () => {
  const unknown = projectFleet({ ...complete(), mixId: "unconverted" })?.fleetPace;
  if (!unknown) throw new Error("Missing native comparison");
  expect(unknown.firstConstraint).toBeNull();
  expect(unknown.firstUncoveredAt).toBeNull();
  for (const slice of [...unknown.history, ...unknown.outlook]) {
    expect(slice.coverage.included).toEqual([]);
    expect(slice.coverage.knownSubtotal).toBeNull();
    expect(slice.reasons.availableRate).toBe("unconverted");
    expect(slice.reasons.feasibleCeiling).toBe("unconverted");
    expect(slice.reasons.effectivePace).toBe("no-setting");
    expect(slice.reasons.observedRate).toBe(slice.startAt < asOf ? "no-observation" : "future");
    expect(slice.sources[0]?.periods.length).toBe(2);
    expect(slice.sources[1]?.periods.length).toBe(1);
  }
  const point = interval(0);
  const hidden = projectFleet({
    asOf,
    mixId: "unconverted",
    history: [],
    outlook: [
      {
        ...point,
        sources: point.sources.map((s) => ({ ...s, mixId: "unconverted" })),
        setting: point.setting && { ...point.setting, mixId: "unconverted" },
      },
    ],
  })?.fleetPace.outlook[0];
  expect(hidden?.availableRate).toBeNull();
  expect(hidden?.effectivePace).toBeNull();
});

test("a forecast cannot spend a preceding renewal or name the first change through an unknown window", () => {
  const point = interval(0);
  const outside = {
    ...point,
    sources: point.sources.map((s) =>
      s.route === "claude"
        ? {
            ...s,
            periods: s.periods.map((p) =>
              p.limit === "short" ? { ...p, endAt: asOf + 60_000 } : p
            ),
          }
        : s
    ),
  };
  const partial = one(outside);
  expect(partial?.coverage.missing).toEqual([{ route: "claude", reason: "outside-period" }]);
  expect(partial?.coverage.knownSubtotal?.value).toBe(3);
  expect(partial?.sources[0]?.periods[1]?.remainingPoints).toBe(72);
  const gap = projectFleet({
    ...complete(),
    outlook: [outside, interval(1), interval(2)],
  })?.fleetPace;
  expect(gap?.firstConstraint).toBeNull();
  expect(gap?.firstUncoveredAt).toBeNull();
});

test("an earlier unknown allowance prevents a later change being called the first constraint", () => {
  const first = interval(0);
  const unknown = {
    ...first,
    sources: first.sources.map((s) =>
      s.route === "claude" ? { ...s, reason: "missing" as const } : s
    ),
  };
  const projected = projectFleet({
    ...complete(),
    outlook: [unknown, interval(1), interval(2)],
  })?.fleetPace;
  expect(projected?.outlook[2]?.feasibleCeiling?.value).toBe(4);
  expect(projected?.firstConstraint).toBeNull();
  expect(projected?.firstUncoveredAt).toBeNull();
});

test("absent or unusable periods cannot establish supply and malformed stock stays private", () => {
  const point = interval(0);
  const first = point.sources[0];
  const week = first?.periods[0];
  if (!week || !first) throw new Error("Missing source period");
  for (const periods of [
    [],
    [{ ...week, remainingPoints: 101 }],
    [{ ...week, remainingPoints: -1 }],
    [{ ...week, remainingPoints: null, observedAt: null }],
    [{ ...week, startAt: asOf + 1 }],
    [{ ...week, remainingPoints: Number.NaN }],
  ]) {
    const projected = one({
      ...point,
      sources: [{ ...first, periods }, ...point.sources.slice(1)],
    });
    expect(projected?.availableRate).toBeNull();
    expect(projected?.coverage.knownSubtotal?.value).toBe(3);
    expect(projected?.sources[0]?.periods.every((p) => p.remainingPoints === null)).toBe(true);
  }
  const edge = one({
    ...point,
    sources: [{ ...first, periods: [{ ...week, endAt: point.endAt }] }, ...point.sources.slice(1)],
  });
  expect(edge?.availableRate?.value).toBe(8);
});

test("two balances for the same scope and period cannot support a conversion", () => {
  const row = interval(0);
  const [source, ...rest] = row.sources;
  const weekly = source?.periods[0];
  if (!source || !weekly) throw new Error("Missing shared week");
  for (const balance of [30, 31]) {
    const periods = [...source.periods, { ...weekly, remainingPoints: balance }];
    const point = one({ ...row, sources: [{ ...source, periods }, ...rest] });
    expect(point?.coverage.missing).toEqual([{ route: "claude", reason: "conflict" }]);
    expect(point?.coverage.knownSubtotal?.value).toBe(3);
    expect(point?.feasibleCeiling).toBeNull();
  }
});

test("a residual cannot reassign work already funded on the same route", () => {
  const row = interval(0);
  const [source, ...rest] = row.sources;
  if (!source) throw new Error("Missing route");
  for (const patch of [
    { residual: exact(5) },
    { residual: { lower: 3, value: 4, upper: 6 } },
    { exempt: exact(6), residual: exact(1) },
  ]) {
    const plan = projectFleet({
      asOf,
      mixId,
      history: [],
      outlook: [{ ...row, sources: [{ ...source, ...patch }, ...rest] }],
    });
    const point = plan?.fleetPace.outlook[0];
    expect(point?.availableRate?.value).toBe(8);
    expect(point?.feasibleCeiling).toBeNull();
    expect(plan?.placements[0]).toBeNull();
    expect(point?.sources[0]).toMatchObject({ reason: "conflict", residualRate: null });
  }
  const over = {
    ...source,
    exempt: exact(7),
    funded: new Map([["running", { ...exact(7), exempt: exact(7) }]]),
    residual: exact(0),
  };
  if (!row.demand) throw new Error("Missing demand");
  const demand = {
    ...row.demand,
    active: row.demand.active.map((a) => ({ ...a, rate: exact(7) })),
    machines: row.demand.machines.map((m) => ({ ...m, occupied: 7 })),
  };
  const point = one({ ...row, demand, sources: [over, ...rest] });
  expect(point?.sources[0]?.exemptRate?.value).toBe(7);
  expect(point?.sources[0]?.residualRate?.value).toBe(0);
  expect(point?.feasibleCeiling?.value).toBe(8);
});

test("a joint supply limit survives an absent queue and binds both totals", () => {
  const row = interval(0);
  const shared = {
    observedAt: asOf,
    validUntil: row.endAt,
    limits: [{ id: "joint", routes: ["claude" as const, "codex" as const], rate: 0.5 }],
  };
  const sources = row.sources.map((s) => ({
    ...s,
    available: exact(1),
    residual: exact(1),
    exempt: exact(0),
  }));
  const combined = { ...row, sources, shared };
  const current = one(combined);
  expect(current?.coverage.knownSubtotal?.value).toBe(0.5);
  expect(current?.availableRate?.value).toBe(0.5);
  expect(current?.feasibleCeiling?.value).toBe(0.5);
  expect(one({ ...combined, demand: null })?.availableRate?.value).toBe(0.5);
  for (const unavailable of [
    null,
    { ...shared, observedAt: asOf + 1 },
    { ...shared, validUntil: asOf },
  ]) {
    const point = one({ ...combined, shared: unavailable });
    expect(point?.coverage.knownSubtotal).toBeNull();
    expect(point?.availableRate).toBeNull();
    expect(point?.feasibleCeiling).toBeNull();
  }
});

test("a later machine snapshot cannot reconstruct an earlier ceiling", () => {
  const row = interval(-1);
  if (!row.demand) throw new Error("Missing placement");
  const snapshot = row.demand;
  const history = (observedAt: number, validUntil: number) =>
    projectFleet({
      ...complete(),
      history: [
        {
          ...row,
          demand: { ...snapshot, observedAt, validUntil },
        },
      ],
    })?.fleetPace.history[0];
  expect(history(asOf + 1, end)?.feasibleCeiling).toBeNull();
  expect(history(earlier, asOf - 1)?.feasibleCeiling).toBeNull();
  expect(history(earlier + 1, asOf + 1)?.feasibleCeiling).toMatchObject({
    observedAt: earlier + 1,
    validUntil: asOf,
  });
  expect(history(asOf + 1, end)?.availableRate?.value).toBe(8);
});

test("an overlapping provider estimate cannot establish the first constraint", () => {
  const row = (index: number, value: number, lower: number, upper: number) => {
    const point = interval(index);
    return {
      ...point,
      sources: point.sources.map((s) =>
        s.route === "claude"
          ? {
              ...s,
              available: { value, lower, upper },
              residual: { value: value - 1, lower: lower - 1, upper: upper - 1 },
            }
          : s
      ),
    };
  };
  const first = row(0, 5, 3, 7),
    next = row(1, 4, 3, 7),
    last = row(2, 2, 1, 2);
  const event = (outlook: FleetIntervalInput[]) =>
    projectFleet({ ...complete(), outlook })?.fleetPace.firstConstraint;
  expect(event([first, next])).toBeNull();
  expect(event([first, next, last])).toBeNull();
  expect(event([first, row(1, 3, 2, 3)])).toBeNull();
  expect(event([first, row(1, 2, 1, 2)])?.at).toBe(next.startAt);
});

test("separate clocks constrain supply and the placement based on it", () => {
  const p = interval(0);
  if (!p.demand) throw new Error("Missing demand fixture");
  const sources = p.sources.map((s) => ({ ...s, observedAt: earlier, validUntil: end }));
  const shared = {
    observedAt: earlier + 1,
    validUntil: end - 1,
    limits: [{ id: "pool", routes: ["claude" as const, "codex" as const], rate: 4 }],
  };
  const demand = { ...p.demand, observedAt: earlier + 2, validUntil: end - 2 };
  const row = { ...p, sources, shared, demand };
  const point = one(row);
  expect(point?.availableRate).toMatchObject({
    value: 4,
    observedAt: earlier + 1,
    validUntil: end - 1,
  });
  expect(point?.feasibleCeiling).toMatchObject({
    value: 4,
    observedAt: earlier + 2,
    validUntil: end - 2,
  });
  const stale = one({ ...row, shared: { ...shared, validUntil: asOf } });
  expect(stale?.reasons.availableRate).toBe("stale");
  expect(stale?.reasons.feasibleCeiling).toBe("stale");
  expect(one({ ...row, demand: { ...demand, validUntil: asOf } })?.reasons.feasibleCeiling).toBe(
    "stale"
  );
  const disputed = one({
    ...row,
    shared: { ...shared, limits: [...shared.limits, ...shared.limits] },
  });
  expect(disputed?.reasons.availableRate).toBe("conflict");
  expect(disputed?.availableRate).toBeNull();
});

test("private funding is specific to the active job and route and stays off the wire", () => {
  const row = interval(0);
  if (!row.demand) throw new Error("Missing placement");
  const demand = { ...row.demand, offers: [] };
  const point = one({ ...row, demand });
  expect(point?.feasibleCeiling?.value).toBe(1);
  expect(JSON.stringify(point)).not.toContain("funded");
  expect(JSON.stringify(point)).not.toContain("running");
  for (const route of ["codex", "claude"] as const) {
    const sources = row.sources.map((s) => ({
      ...s,
      funded: new Map([
        [route === s.route ? "running" : "other", { ...exact(0.5), exempt: exact(0.5) }],
      ]),
    }));
    const view = one({ ...row, sources, demand });
    expect(view?.feasibleCeiling?.value).toBe(route === "codex" ? 0 : 0.5);
  }
});

test("shared groups retain missing members for validation and admit only supported supply", () => {
  const row = interval(0);
  const [a, b] = row.sources;
  if (!a || !b || !row.shared) throw new Error("Missing supply");
  const sources = [
    { ...a, reason: "missing" as const },
    b,
    { ...b, resource: "third", route: "grok" as const },
  ];
  const shared = row.shared;
  const cap = (limits: typeof shared.limits) =>
    one({ ...row, shared: { ...shared, limits }, sources });
  const pool = { id: "pool", rate: 2, routes: ["claude", "codex"] as const };
  const cross = { id: "cross", rate: 1, routes: ["claude", "grok"] as const };
  const all = { id: "all", rate: 4, routes: ["claude", "codex", "grok"] as const };
  expect(cap([pool])?.coverage.knownSubtotal?.value).toBe(5);
  expect(cap([pool, all])?.coverage.knownSubtotal?.value).toBe(4);
  expect(cap([all, pool])?.availableRate).toBeNull();
  expect(cap([cross, pool])?.coverage.knownSubtotal).toBeNull();
  expect(cap([{ ...pool, routes: ["claude"] }])?.coverage.knownSubtotal?.value).toBe(6);
  expect(cap([{ ...pool, routes: ["claude", "claude"] }])?.coverage.knownSubtotal).toBeNull();
});

test("running work cannot draw on other exempt demand in a route or a shared pool", () => {
  const row = interval(0);
  const [a, b] = row.sources;
  if (!row.demand || !row.shared || !a || !b) throw new Error("Missing funding");
  const demand = {
    ...row.demand,
    offers: [],
    active: row.demand.active.map((work) => ({
      ...work,
      rate: exact(2),
    })),
    machines: [{ id: "private-host", rate: 0, occupied: 2 }],
  };
  const shared = row.shared;
  const view = (own: number, other: number, covered: number, limit: number) => {
    const sources = [
      {
        ...a,
        available: exact(4),
        residual: exact(Math.max(0, 4 - own - (2 - covered))),
        exempt: exact(own),
        funded: new Map([["running", { ...exact(2), exempt: exact(covered) }]]),
      },
      { ...b, available: exact(4), residual: exact(4 - other), exempt: exact(other) },
    ];
    const pool = { id: "both", routes: ["codex", "claude"] as const, rate: limit };
    const input: FleetIntervalInput = {
      ...row,
      sources,
      demand,
      shared: { ...shared, limits: [pool] },
    };
    return one(input)?.feasibleCeiling?.value;
  };
  expect(view(0, 4, 0, 4)).toBe(0);
  expect(view(0, 3, 0, 4)).toBe(1);
  expect(view(0, 3, 0, 5)).toBe(2);
  expect(view(2, 2, 1, 4)).toBe(1);
  expect(view(2, 2, 2, 4)).toBe(2);
  expect(view(4, 0, 0, 8)).toBe(0);
  expect(view(4, 0, 1, 8)).toBe(1);
  expect(view(3, 0, 0, 8)).toBe(1);
});

test("a capped pool funds the matching exempt job first regardless of offer order", () => {
  const row = interval(0);
  if (!row.shared || !row.demand) throw new Error("Missing joint placement");
  const pool = { id: "pool", routes: ["codex", "claude"] as const, rate: 3 };
  const inner = { id: "inside", routes: ["codex"] as const, rate: 2 };
  const sources = row.sources.map((s) => {
    const exempt = exact(s.route === "claude" ? 2 : 0);
    return {
      ...s,
      exempt,
      available: exact(4),
      residual: exact(2),
      funded: new Map([[s.resource, { ...exact(2), exempt }]]),
    };
  });
  const active = sources.map((s) => ({
    id: s.resource,
    machine: "pool",
    route: s.route,
    eligible: [s.route],
    rate: exact(2),
  }));
  for (const order of [active, [...active].reverse()]) {
    const demand = {
      ...row.demand,
      active: order,
      offers: [],
      machines: [{ id: "pool", rate: 0, occupied: 4 }],
    };
    for (const rate of [1, 2, 3, 4]) {
      const shared = { ...row.shared, limits: [inner, { ...pool, rate }] };
      const view = projectFleet({
        asOf,
        mixId,
        history: [],
        outlook: [{ ...row, sources, demand, shared }],
      });
      const running = view?.placements[0]?.ongoing;
      expect(view?.fleetPace.outlook[0]?.feasibleCeiling?.value).toBe(rate);
      expect(running?.assignments.find((a) => a.route === "claude")?.rate).toBe(Math.min(2, rate));
      expect(running?.assignments.find((a) => a.route === "codex")?.rate ?? 0).toBe(
        Math.max(0, rate - 2)
      );
    }
  }
});
