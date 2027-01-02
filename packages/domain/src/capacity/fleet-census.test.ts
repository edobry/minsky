import { expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { FLEET_ROUTES, measureAcceptedWork, type AcceptedWorkCensus } from "./fleet-census";

const asOf = Date.UTC(2026, 11, 30, 12);
const startAt = asOf - 60_000;
const mix = {
  id: "accepted-reviews",
  fixedAt: asOf - HOUR_MS,
  criterion: "accepted",
  parts: [{ kind: "review", size: "s", count: 1 }],
} as const;
const projectId = "aaaa1111-0000-4000-8000-000000000001";
const roster = {
  mix,
  included: ["claude", "codex"] as const,
  excluded: ["gemini", "other", "grok"] as const,
};

function job(
  id: string,
  accepted: boolean | null,
  attempts: readonly string[] = [id]
): AcceptedWorkCensus["routes"][number]["jobs"][number] {
  return {
    workUnit: id,
    decision: id,
    kind: "review",
    size: "s",
    accepted,
    attempts,
  };
}

function census(partial: Partial<AcceptedWorkCensus> = {}): AcceptedWorkCensus {
  return {
    projectId,
    revision: 3,
    mix,
    included: roster.included,
    excluded: roster.excluded,
    startAt,
    endAt: asOf,
    reportedAt: asOf,
    validUntil: asOf + 60_000,
    routes: [
      {
        route: "claude",
        complete: true,
        jobs: [job("claude-accepted", true, ["claude-accepted", "claude-retry"])],
      },
      {
        route: "codex",
        complete: true,
        jobs: [job("codex-accepted", true), job("codex-rejected", false)],
      },
    ],
    ...partial,
  };
}

function measure(record: AcceptedWorkCensus | null = census()) {
  return measureAcceptedWork(record, {
    projectId,
    asOf,
    mix,
    revision: 3,
    authorityValidUntil: asOf + 30_000,
    roster,
  });
}

test("a complete one-minute census of two accepted units is 120 jobs per hour", () => {
  expect(measure()).toEqual({
    startAt,
    endAt: asOf,
    measured: {
      mixId: mix.id,
      observedAt: asOf,
      validUntil: asOf + 30_000,
      value: 120,
      lower: 120,
      upper: 120,
    },
    observedCoverage: {
      mixId: mix.id,
      included: ["claude", "codex"],
      excluded: ["gemini", "other", "grok"],
      reportedAt: asOf,
    },
  });
});

test("explicit rejections with no accepted jobs establish a current zero", () => {
  const empty = census({
    routes: [
      { route: "claude", complete: true, jobs: [job("claude-rejected", false)] },
      { route: "codex", complete: true, jobs: [] },
    ],
  });
  expect(measure(empty)?.measured.value).toBe(0);
});

test("missing evidence leaves the current rate unknown", () => {
  expect(measure(null)).toBeNull();
});

test("an omitted route, unknown outcome, reused attempt or disputed identity stays unknown", () => {
  const base = census();
  const claude = base.routes[0];
  const codex = base.routes[1];
  if (!claude || !codex) throw new Error("Expected both included routes");
  const cases: Array<AcceptedWorkCensus | null> = [
    census({ routes: base.routes.slice(0, 1) }),
    census({
      routes: [{ ...claude, jobs: [job("claude-accepted", null)] }, codex],
    }),
    census({
      routes: [
        { ...claude, jobs: [job("claude-accepted", true, ["shared-attempt"])] },
        {
          ...codex,
          jobs: [job("codex-accepted", true, ["shared-attempt"]), job("codex-rejected", false)],
        },
      ],
    }),
    census({
      routes: [
        {
          ...claude,
          jobs: [{ ...job("claude-accepted", true), kind: "build" }],
        },
        codex,
      ],
    }),
    census({ projectId: "other-project" }),
    census({ revision: 2 }),
    census({ mix: { ...mix, id: "other-mix" } }),
    census({ startAt: asOf }),
    census({ endAt: asOf - 1 }),
    census({ reportedAt: asOf + 1 }),
    census({ included: ["claude"], excluded: ["codex", "gemini", "other", "grok"] }),
    census({ excluded: ["gemini", "other"] }),
  ];
  for (const record of cases) expect(measure(record)).toBeNull();
});

test("observation and authority deadlines expire the current measurement", () => {
  expect(measure(census({ validUntil: asOf }))).toBeNull();
  expect(
    measureAcceptedWork(census(), {
      projectId,
      asOf,
      mix,
      revision: 3,
      authorityValidUntil: asOf,
      roster,
    })
  ).toBeNull();
});

test("the five fleet routes stay the independent coverage set", () => {
  expect(FLEET_ROUTES).toEqual(["codex", "claude", "gemini", "other", "grok"]);
});
