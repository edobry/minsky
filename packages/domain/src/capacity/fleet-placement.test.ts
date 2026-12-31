import { expect, test } from "bun:test";
import { placeFleetWork } from "./fleet-placement";

test("a flexible offer leaves room for a job pinned to one provider", () => {
  const plan = placeFleetWork({
    routes: [
      { route: "gemini", rate: 1 },
      { route: "other", rate: 1 },
    ],
    machines: [{ id: "host", rate: 2 }],
    offers: [
      { id: "flexible", machine: "host", rate: 1, eligible: ["gemini", "other"] },
      { id: "pinned", machine: "host", rate: 1, eligible: ["gemini"] },
    ],
  });
  expect(plan?.ceiling).toBe(2);
  expect(plan?.assignments).toHaveLength(2);
  expect(plan?.assignments).toContainEqual({ offer: "flexible", route: "other", rate: 1 });
  expect(plan?.assignments).toContainEqual({ offer: "pinned", route: "gemini", rate: 1 });
});

test("spare capacity elsewhere cannot run two jobs pinned to one route", () => {
  const plan = placeFleetWork({
    routes: [
      { route: "gemini", rate: 1 },
      { route: "other", rate: 3 },
    ],
    machines: [{ id: "host", rate: 4 }],
    offers: [
      { id: "first", machine: "host", rate: 1, eligible: ["gemini"] },
      { id: "second", machine: "host", rate: 1, eligible: ["gemini"] },
      { id: "flexible", machine: "host", rate: 1, eligible: ["gemini", "other"] },
    ],
  });
  expect(plan?.ceiling).toBe(2);
  expect(plan?.assignments).toHaveLength(2);
  expect(plan?.assignments).toContainEqual({ offer: "flexible", route: "other", rate: 1 });
  expect(plan?.assignments.filter((a) => a.route === "gemini").map((a) => a.rate)).toEqual([1]);
});

test("a spare machine cannot take demand pinned to a busy or held machine", () => {
  for (const rate of [1, 0]) {
    const plan = placeFleetWork({
      routes: [
        { route: "gemini", rate: 1 },
        { route: "other", rate: 1 },
      ],
      machines: [
        { id: "host", rate },
        { id: "spare", rate: 2 },
      ],
      offers: [
        { id: "pinned", machine: "host", rate: 1, eligible: ["gemini"] },
        { id: "flexible", machine: "host", rate: 1, eligible: ["gemini", "other"] },
      ],
    });
    expect(plan?.ceiling).toBe(rate);
    expect(plan?.assignments).toHaveLength(rate);
  }
});

test("equally flexible offers may need reassignment across three routes", () => {
  const plan = placeFleetWork({
    routes: [
      { route: "gemini", rate: 1 },
      { route: "other", rate: 1 },
      { route: "grok", rate: 1 },
    ],
    machines: [
      { id: "left", rate: 1 },
      { id: "right", rate: 2 },
    ],
    offers: [
      { id: "only-other", machine: "left", rate: 1, eligible: ["gemini", "other"] },
      { id: "first", machine: "right", rate: 1, eligible: ["gemini", "grok"] },
      { id: "second", machine: "right", rate: 1, eligible: ["gemini", "grok"] },
    ],
  });
  expect(plan?.ceiling).toBe(3);
  expect(plan?.assignments).toHaveLength(3);
  expect(plan?.assignments).toContainEqual({ offer: "only-other", route: "other", rate: 1 });
});

const lanes = ["gemini", "grok", "other"] as const;
const demand = {
  machines: [{ id: "host", rate: 3 }],
  routes: lanes.map((route) => ({ route, rate: 1 })),
  offers: lanes.map((id) => ({ id, machine: "host", rate: 1, eligible: [id] })),
};

test("a shared allowance limits its family once, inside the account limit", () => {
  const family = { id: "family", routes: ["gemini", "grok"], rate: 0.5 } as const;
  const account = { id: "account", routes: lanes, rate: 1.25 };
  const familyOnly = placeFleetWork({ ...demand, shared: [family] });
  expect(familyOnly?.ceiling).toBe(1.5);
  expect(familyOnly?.assignments).toContainEqual({ offer: "other", route: "other", rate: 1 });
  for (const shared of [
    [family, account],
    [account, family],
  ]) {
    const plan = placeFleetWork({ ...demand, shared });
    expect(plan?.ceiling).toBe(1.25);
    const familyUsed = plan?.assignments
      .filter((a) => a.route !== "other")
      .reduce((n, a) => n + a.rate, 0);
    expect(familyUsed).toBeLessThanOrEqual(0.5);
    expect(plan?.assignments.reduce((n, a) => n + a.rate, 0)).toBe(1.25);
  }
});

test("unsupported crossing quotas and disputed allowances cannot establish a ceiling", () => {
  const a = { id: "a", routes: ["gemini", "grok"], rate: 1 } as const;
  const b = { id: "b", routes: ["grok", "other"], rate: 1 } as const;
  for (const shared of [
    [a, b],
    [b, a],
    [a, { ...a, rate: 2 }],
    [{ ...a, rate: -1 }],
    [{ ...a, routes: [] }],
    [{ ...a, routes: ["codex"] as const }],
  ]) {
    expect(placeFleetWork({ ...demand, shared })).toBeNull();
  }
});

test("a complete search agrees with the assignment for all three unit offers and routes", () => {
  type Lane = (typeof lanes)[number];
  const eligible = Array.from({ length: 7 }, (_, mask) =>
    lanes.filter((_, i) => (mask + 1) & (1 << i))
  );
  function best(available: readonly Lane[], jobs: readonly Lane[][]): number {
    const [job, ...rest] = jobs;
    if (!job) return 0;
    const skip = best(available, rest);
    return Math.max(
      skip,
      ...job
        .filter((r) => available.includes(r))
        .map(
          (r) =>
            1 +
            best(
              available.filter((other) => other !== r),
              rest
            )
        )
    );
  }
  // Each test problem has indivisible offers of the same size. A small,
  // independent search can skip each job or place it on a remaining route.
  const mismatches: Lane[][][] = [];
  for (const a of eligible)
    for (const b of eligible)
      for (const c of eligible) {
        const jobs = [a, b, c];
        const offers = jobs.map((routes, i) => ({
          id: String(i),
          machine: "host",
          rate: 1,
          eligible: routes,
        }));
        const plan = placeFleetWork({ ...demand, offers });
        if (
          !plan ||
          plan.ceiling !== best(lanes, jobs) ||
          plan.assignments.length !== plan.ceiling ||
          new Set(plan.assignments.map((row) => row.offer)).size !== plan.ceiling ||
          new Set(plan.assignments.map((row) => row.route)).size !== plan.ceiling ||
          !plan.assignments.every(
            (row) =>
              row.rate === 1 &&
              offers.some(
                (o) => o.id === row.offer && o.eligible.some((route) => route === row.route)
              )
          )
        ) {
          mismatches.push(jobs);
        }
      }
  expect(mismatches).toEqual([]);
});
