import { previewWorkPace, confirmWorkPace } from "../../../../scripts/notice-pace";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { expect, test } from "bun:test";
import { prepareConductorFleet, type ReadFleetWork } from "./conductor-fleet";
import { selectWorkAdmission } from "@minsky/domain/capacity/work-admission";
import { priceFleet, projectFleet } from "@minsky/domain/capacity/fleet-pace";
import {
  at,
  projectId,
  saved,
  claude,
  codex,
  expiresAt,
  matchedHost,
} from "./conductor-fleet.test-helpers";

test("read the enrolled native comparisons without inventing a live queue", async () => {
  await using host = await saved();
  const read = await prepareConductorFleet(host);
  const result = await read(at + 1);
  expect(result.native.length).toBe(2);
  expect(result.queue).toBeNull();
  expect(result.fleet).toBeNull();
  expect(result.admission).toBeNull();
  expect(result.native.map((row) => row.guide.window.subject).sort()).toEqual([claude, codex]);
  expect(result.native.map((row) => row.funding.remainingPoints).sort()).toEqual([24, 48]);
  expect(result.codex).toMatchObject({
    resource: JSON.stringify(["codex", codex]),
    recordedAt: at,
    calculatedAt: at,
    checkedAt: at,
  });
});

test("the host supplies the protected project and one valuation clock to the scheduling reader", async () => {
  await using host = await saved();
  const calls: Array<[string, number]> = [];
  const readWork: ReadFleetWork = async (project, now) => {
    calls.push([project, now]);
    return { authority: null, work: null };
  };
  const read = await prepareConductorFleet({ ...host, project: { projectId, readWork } });
  const result = await read(at + 10);
  expect(calls).toEqual([[projectId, at + 10]]);
  expect(result.queue).toBeNull();
  expect(result.native).toHaveLength(2);
});

test("a failed protected read preserves both meters and an owner change removes only that account", async () => {
  await using host = await saved();
  const failed = await prepareConductorFleet({
    ...host,
    project: {
      projectId,
      readWork: async () => {
        throw new Error("private work read");
      },
    },
  });
  const result = await failed(at + 1);
  expect(result.native).toHaveLength(2);
  expect(result.fleet).toBeNull();
  expect(result.queue).toBeNull();

  for (const changed of ["claude", "codex"] as const) {
    let accountChanged = false;
    const read = await prepareConductorFleet({
      ...host,
      claudeOwner: async () => (accountChanged && changed === "claude" ? "b".repeat(16) : claude),
      codexOwner: async () => (accountChanged && changed === "codex" ? "d".repeat(64) : codex),
      project: {
        projectId,
        readWork: async () => {
          accountChanged = true;
          return { authority: null, work: null };
        },
      },
    });
    const partial = await read(at + 1);
    expect(partial.native.map((item) => item.guide.window.subject)).toEqual([
      changed === "claude" ? codex : claude,
    ]);
    expect(Boolean(partial.codex)).toBe(changed === "claude");
  }
});

test("do not relabel a newer report or stale advice as a current allowance", async () => {
  await using host = await saved();
  const read = await prepareConductorFleet(host);
  expect((await read(at - 1)).native).toHaveLength(0);
  const stale = await read(expiresAt);
  expect(stale.native).toHaveLength(2);
  for (const row of stale.native) {
    expect(row.funding.availablePerHour).toBeNull();
    expect(row.guide.pointsPerHour).toBeNull();
  }
});

test("do not release a Codex guide on a moved or expired comparison clock", async () => {
  await using host = await saved();
  const advanced = await prepareConductorFleet({ ...host, now: () => at + 100 });
  expect((await advanced(at + 50)).native.map((row) => row.guide.window.subject)).toEqual([claude]);
  const expired = await prepareConductorFleet({ ...host, now: () => expiresAt });
  expect(
    (await expired(expiresAt)).native.every((row) => row.funding.availablePerHour === null)
  ).toBe(true);
});

test("one protected read accounts for the Remote exception on Codex alone and prices both providers", async () => {
  await using host = await matchedHost();
  const current = await (await prepareConductorFleet(host))(at);
  if (!current.fleet || !current.queue) throw new Error("Expected verified input");
  const { input } = current.queue;
  expect(input.resources.map((r) => r.windowCoverage)).toEqual(["complete", "complete"]);
  expect(input.resources[0]?.windows).toHaveLength(2);
  expect(input.resources[1]?.windows[0]).toMatchObject({
    committedPoints: 2,
    coveredUses: [{ useId: "private-use-recorded", points: 2, reflectedIn: "commitment" }],
    exemptDemand: {
      uses: [
        { useId: "private-use-recorded", points: 2, reflectedIn: "commitment" },
        { useId: "private-use-pending", points: 4, reflectedIn: "neither" },
      ],
    },
  });
  const chosen = selectWorkAdmission(input);
  expect(current.admission).toEqual(chosen);
  expect(chosen).toMatchObject({
    kind: "propose",
    proposal: {
      provider: "openai",
      windows: [
        {
          pacing: "exempt",
          allocation: { ordinaryPoints: 18 },
          costPoints: 2,
        },
      ],
    },
  });
  const other = selectWorkAdmission({
    ...input,
    resources: input.resources.filter((r) => r.provider === "anthropic"),
  });
  expect(other).toMatchObject({
    kind: "propose",
    proposal: {
      provider: "anthropic",
      windows: [
        { pacing: "paced", costPoints: 2 },
        { pacing: "paced", costPoints: 2 },
      ],
    },
  });
  const priced = priceFleet(current.fleet);
  const point = projectFleet(priced.input)?.fleetPace.outlook[0];
  expect(point?.availableRate?.value).toBe(1.5);
  expect(point?.sources.map((s) => [s.route, s.exemptRate?.value, s.residualRate?.value])).toEqual([
    ["claude", 0, 1],
    ["codex", 0.125, 0.375],
  ]);
  expect(point?.effectivePace?.value).toBe(1);
});

type ProtectedWork = Awaited<ReturnType<ReadFleetWork>>;

async function compareChangedWork(
  change: (
    work: NonNullable<ProtectedWork["work"]>,
    authority: NonNullable<ProtectedWork["authority"]>
  ) => ProtectedWork
) {
  await using host = await matchedHost();
  const readWork: ReadFleetWork = async (project, now) => {
    const { work, authority } = await host.project.readWork(project, now);
    if (!work || !authority) throw new Error("Expected protected workload");
    return change(work, authority);
  };
  const read = await prepareConductorFleet({ ...host, project: { projectId, readWork } });
  const result = await read(at);
  const point = result.fleet && projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  return { ...result, point };
}

test("protect exempt use once while applying an ordinary limit to the other provider", async () => {
  const result = await compareChangedWork((work, authority) => {
    const { queue } = work;
    const resources = queue.input.resources.map((r) => ({
      ...r,
      windows: r.windows.map((w) => ({
        ...w,
        pace: { ...w.pace, targetPointsPerHour: r.provider === "openai" ? 0.2 : 1 },
      })),
    }));
    const input = { ...queue.input, resources };
    return { authority, work: { ...work, queue: { ...queue, input } } };
  });
  expect(result.admission).toMatchObject({
    kind: "propose",
    proposal: {
      provider: "openai",
      windows: [{ pacing: "exempt", allocation: { ordinaryPoints: 0 } }],
    },
  });
  expect(result.point?.availableRate?.value).toBe(1.5);
  expect(result.point?.sources.find((s) => s.route === "codex")).toMatchObject({
    exemptRate: { value: 0.125 },
    residualRate: { value: 0.375 },
  });
  // The Codex assignment may still use its residual. Claude gets one point per hour.
  expect(result.point?.feasibleCeiling?.value).toBe(0.875);
});

test("unpriced admission holds work without proving zero placement", async () => {
  const rates: (number | null)[] = [];
  for (const mode of ["both", "one", "hold", "paused"] as const) {
    const result = await compareChangedWork((work, authority) => {
      const { queue } = work;
      const resources = queue.input.resources.map((r) =>
        !r.demand || (mode === "one" && r.provider === "openai")
          ? r
          : { ...r, demand: { ...r.demand, outcomes: [] } }
      );
      const hold = { holdId: "all", scope: { kind: "all" as const }, startsAt: at, endsAt: null };
      const input = { ...queue.input, resources, holds: mode === "hold" ? [hold] : [] };
      return {
        authority,
        work: {
          ...work,
          queue: { ...queue, input, pace: mode === "paused" ? "paused" : queue.pace },
        },
      };
    });
    if (mode === "both") {
      expect(result.admission?.kind).toBe("hold");
      expect(result.admission?.held[0]?.resources.map((r) => r.reason)).toEqual([
        "cost-unmeasured",
        "cost-unmeasured",
      ]);
    }
    expect(result.point?.availableRate?.value).toBe(1.5);
    rates.push(result.point?.feasibleCeiling?.value ?? null);
  }
  expect(rates).toEqual([null, null, 0, 0]);
});

test("waiting jobs also share their secondary machine pools", async () => {
  const rates: (number | null)[] = [];
  for (const limit of [
    1,
    0,
    null,
    2,
    "crossing",
    "held",
    "paused",
    "no-rate",
    "no-slot",
    "missing",
    "repeat",
  ] as const) {
    const result = await compareChangedWork((work, authority) => {
      const { queue, forecast } = work;
      const job = queue.input.jobs[0];
      const requirement = queue.requirements[0];
      const offer = forecast?.demand?.offers[0];
      if (!job || !requirement || !offer || !forecast?.demand)
        throw new Error("Missing machine evidence");
      const crossing = typeof limit === "string";
      const held = limit === "held" || limit === "missing" || limit === "repeat";
      const hold = {
        holdId: "stop",
        scope: { kind: "job" as const, id: "b" },
        startsAt: at - 1,
        endsAt: null,
      };
      const holds = held ? [hold] : queue.input.holds;
      const names = crossing ? ["a", "b", "c"] : ["a", "b"];
      const jobs = names.map((jobId) => ({ ...job, jobId }));
      const requirements = names.map((jobId) => ({
        ...requirement,
        jobId,
        slots: [
          jobId,
          ...(jobId === "c" ? [] : ["pool"]),
          ...(crossing && jobId !== "a" ? ["pair"] : []),
          ...(limit === "repeat" && jobId === "b" ? ["pair"] : []),
        ],
      }));
      const offers = names.map((id) => ({
        ...offer,
        id,
        machine: id,
        rate: limit === "no-rate" && id === "b" ? 0 : 1,
      }));
      const machines = names
        .filter((id) => limit !== "missing" || id !== "b")
        .map((id) => ({ id, rate: limit === "no-slot" && id === "b" ? 0 : 1, occupied: 0 }));
      if (limit !== null) machines.push({ id: "pool", rate: crossing ? 1 : limit, occupied: 0 });
      if (crossing) machines.push({ id: "pair", rate: 1, occupied: 0 });
      const demand = { ...forecast.demand, offers, machines };
      return {
        authority,
        work: {
          ...work,
          queue: {
            ...queue,
            pace: limit === "paused" ? "paused" : queue.pace,
            requirements,
            input: { ...queue.input, jobs, holds },
          },
          forecast: { ...forecast, demand },
        },
      };
    });
    expect(result.point?.availableRate?.value).toBe(1.5);
    rates.push(result.point?.feasibleCeiling?.value ?? null);
  }
  // Only b links the two pools. It still needs valid evidence even when held.
  expect(rates).toEqual([1, 0, null, 1.375, null, 1.375, 0, 1.375, 1.375, null, null]);
});

test("the waiting job needs a slot on the forecast machine", async () => {
  const comparisons: (number | null)[] = [];
  for (const slots of [["required-machine"], [], ["shared", "private-machine"]]) {
    const result = await compareChangedWork((work, authority) => {
      const requirements = work.queue.requirements.map((r) => ({ ...r, slots }));
      return { authority, work: { ...work, queue: { ...work.queue, requirements } } };
    });
    expect(result.admission?.kind).toBe("propose");
    expect(result.point?.availableRate?.value).toBe(1.5);
    comparisons.push(result.point?.feasibleCeiling?.value ?? null);
  }
  expect(comparisons).toEqual([null, null, 1.375]);
});

test("a measured offer needs the priced kind and size even when the job ID still matches", async () => {
  for (const workload of [
    { kind: "implementation", size: "s" },
    { kind: "review", size: "m" },
  ] as const) {
    const result = await compareChangedWork((work, authority) => {
      const { queue } = work;
      const jobs = queue.input.jobs.map((job) => ({ ...job, workload }));
      const resources = queue.input.resources.map((r) => {
        if (!r.demand) throw new Error("Expected measured costs");
        const outcomes = r.demand.outcomes.map((o) => ({ ...o, ...workload }));
        return { ...r, demand: { ...r.demand, outcomes } };
      });
      const input = { ...queue.input, jobs, resources };
      return { authority, work: { ...work, queue: { ...queue, input } } };
    });
    // The actual job is still affordable. Its rate does not measure a small review.
    expect(result.admission).toMatchObject({ kind: "propose", proposal: { workload } });
    expect(result.point?.availableRate?.value).toBe(1.5);
    expect(result.point?.feasibleCeiling).toBeNull();
  }
});

test("a short-window provider floor constrains placement even when the weekly price comes first", async () => {
  const result = await compareChangedWork((work, authority) => {
    const { queue } = work;
    const resource = queue.input.resources.find((r) => r.provider === "anthropic");
    const short = resource?.windows.find((w) => w.allowance?.durationMinutes === 300);
    const modelId = resource?.models[0];
    if (!resource || !short || !modelId) throw new Error("Missing short allowance");
    const { resourceId, accountRef, subscriptionId, planId } = resource;
    const route = {
      resourceId,
      accountRef,
      subscriptionId,
      planId,
      modelId,
      provider: "claude",
      payer: resource.provider,
      evidenceId: "signed-route",
      verifiedAt: at,
      validUntil: expiresAt,
    };
    const floors = [{ resourceId, windowId: short.windowId, points: 8 }];
    const delegationPolicy = {
      authority: "operator",
      sourceRef: "floor",
      revision: "r1",
      effectiveAt: at,
      validUntil: expiresAt,
      preferred: [],
      providers: [{ provider: route.provider, effect: "allow", floors }],
    } as const;
    // Bind the second route too. Only Claude is allowed by this policy.
    // An absent binding would leave eligibility unknown before the floor comparison.
    const other = queue.input.resources.find((r) => r.provider === "openai");
    const otherModel = other?.models[0];
    if (!other || !otherModel) throw new Error("Missing second route for floor check");
    const excluded = {
      ...route,
      resourceId: other.resourceId,
      accountRef: other.accountRef,
      subscriptionId: other.subscriptionId,
      planId: other.planId,
      modelId: otherModel,
      provider: "codex",
      payer: other.provider,
      evidenceId: "excluded-route",
    };
    const jobs = queue.input.jobs.map((job) => ({
      ...job,
      delegation: {
        jobId: job.jobId,
        attemptId: "run",
        client: "local",
        routes: [route, excluded],
      },
    }));
    const input = { ...queue.input, delegationPolicy, jobs };
    return { authority, work: { ...work, queue: { ...queue, input } } };
  });
  expect(result.admission).toMatchObject({
    kind: "propose",
    proposal: { provider: "anthropic", windows: [{ headroomPoints: 48 }, { headroomPoints: 4 }] },
  });
  expect(result.point?.availableRate?.value).toBe(1.5);
  // Four points above the floor, four hours left, two points per accepted review.
  expect(result.point?.feasibleCeiling?.value).toBe(0.5);
});

test("one class of ready jobs cannot fill a measured two-class mix", async () => {
  const result = await compareChangedWork((work, authority) => {
    if (!work.forecast || !authority.roster) throw new Error("Expected verified mix");
    const other = { kind: "audit", size: "s" } as const;
    const { mix } = work.forecast;
    const combined = { ...mix, parts: [...mix.parts, { ...other, count: 1 }] };
    const routes = work.routes.map((route) => {
      const pricing = route.pricing;
      if (!pricing?.query) throw new Error("Expected reference prices");
      const query = { ...pricing.query, mix: combined };
      const receipts = pricing.receipts.map((row) => {
        const jobs = row.jobs.flatMap((job) => {
          const id = `${job.workUnit}-audit`;
          return [job, { ...job, ...other, decision: id, workUnit: id, attempts: [id] }];
        });
        return { ...row, jobs };
      });
      return { ...route, pricing: { ...pricing, query, receipts } };
    });
    return {
      authority: { ...authority, roster: { ...authority.roster, mix: combined } },
      work: { ...work, routes, forecast: { ...work.forecast, mix: combined } },
    };
  });
  expect(result.admission?.kind).toBe("propose");
  expect(result.point?.availableRate?.value).toBe(3);
  expect(result.point?.feasibleCeiling).toBeNull();
});

test("running work needs a started reservation for the same class on the funded route", async () => {
  await using host = await matchedHost();
  const original = await (await prepareConductorFleet(host))(at);
  if (!original.queue) throw new Error("Expected a priced queue");
  const { input, identity, evidenceId } = original.queue;
  const requirement = original.queue.requirements[0];
  const resources = input.resources.filter((r) => r.provider === "anthropic");
  const decision = selectWorkAdmission({ ...input, resources });
  if (!requirement || decision.kind !== "propose") throw new Error("Expected a Claude proposal");
  const useId = "running-review";
  const rate = { lower: 0.01, value: 0.01, upper: 0.01 };
  const machine = "busy";
  const insufficientPool = "insufficient-pool";
  const unbound: unknown[] = [];
  for (const mode of [
    "matched",
    "other-class",
    "not-started",
    "absent",
    "wrong-machine",
    "off-host",
    "missing-pool",
    insufficientPool,
  ] as const) {
    const result = await compareChangedWork((work, authority) => {
      if (!work.forecast?.demand) throw new Error("Expected placement demand");
      const proposal =
        mode === "other-class"
          ? { ...decision.proposal, workload: { kind: "audit", size: "s" } as const }
          : decision.proposal;
      const status = mode === "not-started" ? ("accepted" as const) : ("started" as const);
      // The forecast machine has enough occupied capacity in every case.
      // The reservation must bind this particular use to it.
      const slots =
        mode === "off-host"
          ? []
          : ["shared-limit", mode === "wrong-machine" ? "elsewhere" : machine];
      const use = {
        useId,
        issuer: identity,
        evidenceId,
        requirement: { ...requirement, slots },
        proposal,
        status,
        offeredAt: at - 5,
        expiresAt,
        history: [],
      };
      const journal = { revision: 3, state: { uses: mode === "absent" ? [] : [use], last: null } };
      const routes = work.routes.map((route) => {
        if (route.route !== "claude") return route;
        const charges = [{ useId, reserved: 2, metered: 0 }];
        return { ...route, windows: route.windows.map((w) => ({ ...w, charges })) };
      });
      const demand = {
        ...work.forecast.demand,
        offers: [],
        machines: [
          { id: machine, rate: 1, occupied: rate.value },
          ...(mode === "missing-pool"
            ? []
            : [
                {
                  id: "shared-limit",
                  rate: 1,
                  occupied: mode === insufficientPool ? 0 : rate.value,
                },
              ]),
        ],
        active: [{ id: useId, route: "claude", eligible: ["claude"], machine, rate }],
      } as const;
      return {
        authority,
        work: { ...work, routes, journal, forecast: { ...work.forecast, demand } },
      };
    });
    expect(result.point?.availableRate?.value).toBe(1.5);
    if (
      mode === "wrong-machine" ||
      mode === "off-host" ||
      mode === "missing-pool" ||
      mode === insufficientPool
    ) {
      unbound.push(result.point?.feasibleCeiling);
      continue;
    }
    expect(result.point?.feasibleCeiling?.value ?? null).toBe(
      mode === "matched" ? rate.value : null
    );
  }
  expect(unbound).toEqual([null, null, null, null]);
});

test("the advisory proposal ends at the earlier queue or appointment deadline", async () => {
  for (const [queueEnd, authorityEnd] of [
    [5, 20],
    [20, 5],
  ] as const) {
    const result = await compareChangedWork((work, authority) => ({
      authority: { ...authority, validUntil: at + authorityEnd },
      work: { ...work, queue: { ...work.queue, offerExpiresAt: at + queueEnd } },
    }));
    expect(result.queue?.offerExpiresAt).toBe(at + 5);
    expect(result.fleet?.outlook[0]?.endAt).toBe(at + 5);
    expect(result.admission).toMatchObject({ kind: "propose", proposal: { validUntil: at + 5 } });
  }
});

test("renaming a subscription and its admission outcomes cannot relabel a signed account", async () => {
  const result = await compareChangedWork((work, authority) => {
    const { queue } = work;
    const resources = queue.input.resources.map((r) => {
      if (r.provider !== "openai" || !r.demand) return r;
      const subscriptionId = "different-subscription";
      const outcomes = r.demand.outcomes.map((o) => ({ ...o, subscription: subscriptionId }));
      return { ...r, subscriptionId, demand: { ...r.demand, outcomes } };
    });
    const input = { ...queue.input, resources };
    return { authority, work: { ...work, queue: { ...queue, input } } };
  });
  expect(result.native.map((r) => r.funding.remainingPoints).sort()).toEqual([12, 24, 48]);
  expect(result.queue?.input.resources.map((r) => r.windowCoverage)).toEqual([
    "complete",
    "partial",
  ]);
  expect(result.admission).toMatchObject({ kind: "propose", proposal: { provider: "anthropic" } });
  expect(result.point?.coverage).toMatchObject({
    included: ["claude"],
    missing: [{ route: "codex" }],
    knownSubtotal: { value: 1 },
  });
  expect(result.point?.availableRate).toBeNull();
  expect(result.point?.feasibleCeiling).toBeNull();
});

test("a fully metered ordinary reservation must belong to the charged route", async () => {
  await using host = await matchedHost();
  const original = await (await prepareConductorFleet(host))(at);
  if (!original.queue) throw new Error("Missing verified queue");
  const { input, identity, evidenceId } = original.queue;
  const requirement = original.queue.requirements[0];
  const resources = input.resources.filter((r) => r.provider === "anthropic");
  const decision = selectWorkAdmission({ ...input, resources });
  if (decision.kind !== "propose" || !requirement) throw new Error("Missing ordinary work");
  const { proposal } = decision;
  expect(proposal.windows.map((w) => w.pacing)).toEqual(["paced", "paced"]);
  const useId = "ordinary";
  const coverage = async (change: Partial<typeof proposal>) => {
    const readWork: ReadFleetWork = async (id, now) => {
      const { authority, work } = await host.project.readWork(id, now);
      if (!work) throw new Error("Missing work");
      const routes = work.routes.map((route) => {
        if (route.route !== "claude") return route;
        const charges = [{ useId, reserved: 2, metered: 2 }];
        return { ...route, windows: route.windows.map((w) => ({ ...w, charges })) };
      });
      const use = {
        useId,
        issuer: identity,
        evidenceId,
        // Keep the earlier charge distinct from the waiting job used to test price coverage.
        requirement: { ...requirement, jobId: "earlier", slots: ["previous-machine"] },
        proposal: { ...proposal, jobId: "earlier", ...change },
        status: "started" as const,
        history: [],
        offeredAt: at - 1,
        expiresAt,
      };
      const journal = { revision: 3, state: { uses: [use], last: null } };
      return { authority, work: { ...work, routes, journal } };
    };
    const read = await prepareConductorFleet({ ...host, project: { projectId, readWork } });
    const result = await read(at);
    if (!result.queue || !result.fleet) throw new Error("Missing independent route");
    const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
    expect(result.admission).toMatchObject({ kind: "propose", proposal: { provider: "openai" } });
    expect(point?.sources.find((s) => s.route === "codex")?.availableRate?.value).toBe(0.5);
    return [result.queue.input.resources[0]?.windowCoverage, point?.feasibleCeiling?.value ?? null];
  };
  expect(await coverage({})).toEqual(["complete", 1.375]);
  for (const change of [
    { subscriptionId: "other" },
    { planId: "other" },
    { resourceId: "other" },
    { accountRef: "other" },
    { provider: "other" },
    { modelId: "other" },
    { program: "codex" as const },
    { funding: "openai-credits" as const },
  ]) {
    expect(await coverage(change)).toEqual(["partial", null]);
  }
});

test("one comparison respects assignments and occupied slots even after funding is reconciled", async () => {
  await using host = await matchedHost();
  const original = await (await prepareConductorFleet(host))(at);
  if (!original.queue) throw new Error("Missing queue");
  const { input, identity, evidenceId } = original.queue;
  const waiting = original.queue.requirements[0];
  const resources = input.resources.filter((r) => r.provider === "anthropic");
  const decision = selectWorkAdmission({ ...input, resources });
  if (!waiting || decision.kind !== "propose") throw new Error("Expected funded work");
  const useId = "assigned";
  const stop = {
    kind: "withdrawn",
    reason: "provider-stopped",
    at: at - 1,
    issuer: identity,
    evidenceId,
  } as const;
  async function compare(
    status: "started" | "accepted" | "withdrawn" | "returned",
    sameJob: boolean,
    sameSlot: boolean
  ) {
    const readWork: ReadFleetWork = async (id, now) => {
      const { authority, work } = await host.project.readWork(id, now);
      if (!work || !waiting || decision.kind !== "propose") throw new Error("Missing work");
      const jobId = sameJob ? waiting.jobId : "other";
      const requirement = { ...waiting, jobId, slots: ["busy"] };
      const proposal = { ...decision.proposal, jobId };
      const use = {
        useId,
        issuer: identity,
        evidenceId,
        requirement,
        proposal,
        status,
        history: status === "withdrawn" ? [stop] : [],
        offeredAt: at - 5,
        expiresAt,
      };
      const journal = { revision: 3, state: { uses: [use], last: null } };
      const requirements = [{ ...waiting, slots: [...waiting.slots, sameSlot ? "busy" : "free"] }];
      const queue = { ...work.queue, requirements };
      const routes = work.routes.map((route) => {
        if (route.route !== "claude") return route;
        const charges =
          status === "returned"
            ? []
            : [{ useId, reserved: 2, metered: status === "started" ? 2 : 0 }];
        return { ...route, windows: route.windows.map((w) => ({ ...w, charges })) };
      });
      return { authority, work: { ...work, journal, queue, routes } };
    };
    const read = await prepareConductorFleet({ ...host, project: { projectId, readWork } });
    const result = await read(at);
    if (!result.fleet || !result.queue) throw new Error("Expected trusted work");
    const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
    expect(result.queue.input.jobs).toEqual(input.jobs);
    expect(result.queue.input.resources.map((r) => r.windowCoverage)).toEqual([
      "complete",
      "complete",
    ]);
    expect(point?.availableRate?.value).toBe(1.5);
    return [result.admission?.kind, point?.feasibleCeiling?.value];
  }
  const outcomes: Awaited<ReturnType<typeof compare>>[] = [];
  for (const status of ["started", "accepted", "withdrawn"] as const) {
    outcomes.push(await compare(status, true, false), await compare(status, false, true));
  }
  expect(outcomes).toEqual(Array(6).fill(["hold", 0]));
  expect(await compare("started", false, false)).toEqual(["propose", 1.375]);
  expect(await compare("returned", false, true)).toEqual(["propose", 1.375]);
  expect(await compare("returned", true, false)).toEqual(["hold", 0]);
});

test("an omitted route stays missing unless independently excluded for the same mix", async () => {
  await using host = await matchedHost();
  async function slice(
    mode:
      | "missing"
      | "excluded"
      | "unenumerated"
      | "unobserved"
      | "wrong-mix"
      | "unverified"
      | "conflict"
  ) {
    const readWork: ReadFleetWork = async (id, now) => {
      const { work, authority } = await host.project.readWork(id, now);
      if (!work?.forecast?.demand || !authority) throw new Error("Missing host inputs");
      const { mix, demand } = work.forecast;
      const roster = {
        mix: mode === "wrong-mix" ? { ...mix, fixedAt: mix.fixedAt - 1 } : mix,
        included:
          mode === "missing" || mode === "conflict"
            ? (["claude", "codex"] as const)
            : mode === "unobserved"
              ? (["claude", "grok"] as const)
              : (["claude"] as const),
        excluded: mode === "missing" || mode === "unenumerated" ? [] : (["codex"] as const),
      };
      const routes = work.routes.filter((r) => r.route === "claude");
      const resources = work.queue.input.resources.filter((r) => r.provider === "anthropic");
      const queue = { ...work.queue, input: { ...work.queue.input, resources } };
      const offers = demand.offers.map((row) => ({ ...row, eligible: ["claude"] as const }));
      const forecast = { ...work.forecast, demand: { ...demand, offers } };
      const verified =
        mode === "unverified" ? { ...authority, roster: undefined } : { ...authority, roster };
      return { authority: verified, work: { ...work, routes, queue, forecast } };
    };
    const read = await prepareConductorFleet({ ...host, project: { projectId, readWork } });
    const result = await read(at);
    // matchedHost includes a short Claude limit as well as both weekly limits.
    expect(result.native.map((r) => r.funding.remainingPoints).sort()).toEqual([12, 24, 48]);
    if (!result.fleet) return null;
    return projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  }
  for (const mode of ["missing", "unenumerated", "unobserved"] as const) {
    const point = await slice(mode);
    const route = mode === "unobserved" ? "grok" : "codex";
    expect(point?.coverage).toMatchObject({
      included: ["claude"],
      missing: [{ route }],
      knownSubtotal: { value: 1 },
    });
    expect(point?.availableRate).toBeNull();
    expect(point?.feasibleCeiling).toBeNull();
    expect(point?.effectivePace).toBeNull();
    expect(point?.sources.find((s) => s.route === route)?.periods).toHaveLength(
      route === "grok" ? 0 : 1
    );
  }
  const excluded = await slice("excluded");
  expect(excluded?.coverage).toMatchObject({ included: ["claude"], missing: [] });
  expect(excluded?.availableRate?.value).toBe(1);
  expect(excluded?.effectivePace?.value).toBe(1);
  for (const mode of ["wrong-mix", "unverified", "conflict"] as const) {
    expect(await slice(mode)).toBeNull();
  }
});

test("mixed-provider history requires complete aligned accounts without duplicate work", async () => {
  await using host = await matchedHost();
  async function measured(mode: "both" | "one" | "same-work" | "missing") {
    const readWork: ReadFleetWork = async (projectId, asOf) => {
      const { authority, work } = await host.project.readWork(projectId, asOf);
      if (!work) throw new Error("Missing protected work");
      const routes = work.routes.map((route) => {
        if (!route.pricing) throw new Error("Missing prices");
        const receipts = route.pricing.receipts.map((receipt, index) => ({
          ...receipt,
          knownAt: mode === "one" && route.route === "codex" ? receipt.knownAt : receipt.endedAt,
          jobs: receipt.jobs.map((job) => ({
            ...job,
            workUnit: mode === "same-work" ? `duplicate-${index}` : job.workUnit,
          })),
        }));
        return { ...route, pricing: { ...route.pricing, receipts } };
      });
      return { authority, work: { ...work, routes } };
    };
    const prepared = await prepareConductorFleet({
      ...host,
      ...(mode === "missing" ? { claudeOwner: async () => null } : {}),
      project: { projectId, readWork },
    });
    const snapshot = await prepared(at);
    if (!snapshot.fleet) throw new Error("No identified mix");
    return projectFleet(priceFleet(snapshot.fleet).input)?.fleetPace.history;
  }
  const both = await measured("both");
  expect(both).toHaveLength(3);
  expect(both?.map((row) => row.observedRate?.value)).toEqual([720, 720, 720]);
  for (const problem of ["one", "same-work", "missing"] as const)
    expect(await measured(problem)).toEqual([]);
});

test("a new protected Codex pause during assembly immediately withdraws the old offer", async () => {
  await using host = await matchedHost();
  const read = await prepareConductorFleet(host);
  const resetAt = at + 24 * HOUR_MS;
  const source = {
    ...host,
    current: () => ({
      issuer: {
        serviceId: "fictional",
        tenure: "first",
        generation: 2,
        since: at - 500,
        expiresAt: resetAt,
      },
      instruction: {
        owner: codex,
        resetAt,
        effectiveAt: at - 10,
        validUntil: at + 2 * HOUR_MS,
        sourceRef: "private-pause",
        confirmedBy: "operator",
        target: { kind: "pause" },
        guideMs: HOUR_MS,
        tolerancePoints: 2,
        reservePoints: 0,
        stopLinePercent: 100,
        priority: [],
      },
      reading: {
        shortWindows: [],
        owner: codex,
        resetAt,
        observedAt: at,
        receivedAt: at,
        usedPercent: 76,
        expiresAt,
      },
      holds: [],
      announcement: null,
    }),
  };
  const preview = await previewWorkPace(source);
  if (!preview) throw new Error("Missing synthetic pause preview");
  expect(await confirmWorkPace(source, preview.confirmation)).toEqual({
    state: "recorded",
    revision: 1,
  });
  const result = await read(at);
  expect(result.queue?.input.resources.map((r) => r.windowCoverage)).toEqual([
    "complete",
    "partial",
  ]);
  expect(result.codex).toBeNull();
  if (!result.queue) throw new Error("Missing independent route");
  expect(selectWorkAdmission(result.queue.input)).toMatchObject({
    kind: "propose",
    proposal: { provider: "anthropic" },
  });
});

test("a proposal that expires during assembly cannot be offered from the earlier snapshot", async () => {
  await using host = await matchedHost();
  async function read(scope: { kind: "all" } | { kind: "provider"; id: string }, delay: number) {
    let now = at;
    const prepared = await prepareConductorFleet({
      ...host,
      now: () => now,
      project: {
        projectId,
        readWork: async (p, t) => {
          const { authority, work } = await host.project.readWork(p, t);
          if (!work) throw new Error("Missing protected queue");
          const holds = [{ holdId: "switch", scope, startsAt: at + 5, endsAt: null }];
          const input = { ...work.queue.input, holds };
          now = at + delay;
          return { authority, work: { ...work, queue: { ...work.queue, input } } };
        },
      },
    });
    return prepared(at);
  }
  expect((await read({ kind: "all" }, 4)).admission).toMatchObject({
    kind: "propose",
    proposal: { validUntil: at + 5 },
  });
  for (const delay of [5, 6]) {
    const held = await read({ kind: "all" }, delay);
    expect(held.admission?.kind).not.toBe("propose");
    expect(held.fleet).toBeNull();
    const other = await read({ kind: "provider", id: "openai" }, delay);
    expect(other.admission).toMatchObject({ kind: "propose", proposal: { provider: "anthropic" } });
    if (!other.queue || !other.admission) throw new Error("Missing verified alternative");
    expect(selectWorkAdmission(other.queue.input)).toEqual(other.admission);
  }
});

test("an appointment that expired while reading cannot produce a current offer", async () => {
  await using host = await matchedHost();
  let now = at;
  const read = await prepareConductorFleet({
    ...host,
    now: () => now,
    project: {
      projectId,
      readWork: async (p, t) => {
        const result = await host.project.readWork(p, t);
        now = expiresAt;
        return result;
      },
    },
  });
  const result = await read(at);
  expect(result.queue).toBeNull();
  expect(result.fleet).toBeNull();
});

function acceptedJob(id: string, accepted: boolean, attempts: readonly string[] = [id]) {
  return {
    workUnit: id,
    decision: id,
    kind: "review",
    size: "s",
    accepted,
    attempts,
  };
}

async function censusHost(
  update: (
    census: NonNullable<NonNullable<Awaited<ReturnType<ReadFleetWork>>["work"]>["accepted"]>
  ) => NonNullable<NonNullable<Awaited<ReturnType<ReadFleetWork>>["work"]>["accepted"]> | null = (
    census
  ) => census
) {
  const host = await matchedHost();
  const readWork: ReadFleetWork = async (project, now) => {
    const reading = await host.project.readWork(project, now);
    if (!reading.work || !reading.authority?.roster) throw new Error("Missing protected work");
    const mix = reading.work.forecast?.mix;
    if (!mix) throw new Error("Missing mix");
    const census = {
      projectId,
      revision: reading.authority.revision,
      mix,
      included: ["claude", "codex"] as const,
      excluded: ["gemini", "other", "grok"] as const,
      startAt: at - 60_000,
      endAt: at,
      reportedAt: at,
      validUntil: expiresAt,
      routes: [
        {
          route: "claude" as const,
          complete: true,
          jobs: [acceptedJob("claude-accepted", true, ["claude-accepted", "claude-retry"])],
        },
        {
          route: "codex" as const,
          complete: true,
          jobs: [acceptedJob("codex-accepted", true), acceptedJob("codex-rejected", false)],
        },
      ],
    };
    return {
      authority: {
        ...reading.authority,
        roster: {
          mix,
          included: ["claude", "codex"],
          excluded: ["gemini", "other", "grok"],
        },
      },
      work: { ...reading.work, accepted: update(census) },
    };
  };
  return { ...host, project: { projectId, readWork } };
}

test("a complete independent census measures current accepted work without a new price", async () => {
  await using host = await censusHost();
  await using baselineHost = await matchedHost();
  const baseline = await (await prepareConductorFleet(baselineHost))(at);
  const read = await prepareConductorFleet(host);
  const result = await read(at);
  if (!result.fleet || !result.queue || !baseline.fleet || !baseline.queue)
    throw new Error("Expected identified mix");
  const pace = projectFleet(priceFleet(result.fleet).input)?.fleetPace;
  const last = pace?.history.at(-1);
  expect(last).toMatchObject({
    endAt: at,
    observedRate: { value: 120, basis: "measured", observedAt: at },
    observedCoverage: {
      mixId: pace?.mixId,
      included: ["claude", "codex"],
      excluded: ["gemini", "other", "grok"],
      reportedAt: at,
    },
  });
  expect(pace?.outlook[0]?.observedRate).toBeNull();
  expect(pace?.outlook[0]).not.toHaveProperty("observedCoverage");
  expect(result.queue.input.jobs).toEqual(baseline.queue.input.jobs);
  const baselineRate = projectFleet(priceFleet(baseline.fleet).input)?.fleetPace.outlook[0]
    ?.availableRate?.value;
  if (baselineRate === undefined) throw new Error("Expected baseline supply");
  expect(pace?.outlook[0]?.availableRate?.value).toBe(baselineRate);
  const wire = JSON.stringify(pace);
  expect(wire).not.toContain("claude-accepted");
  expect(wire).not.toContain("claude-retry");
  expect(wire).not.toContain("codex-rejected");
});

test("rejections alone establish zero and missing census keeps the current rate unknown", async () => {
  await using zeroHost = await censusHost((census) => ({
    ...census,
    routes: [
      { route: "claude", complete: true, jobs: [acceptedJob("claude-rejected", false)] },
      { route: "codex", complete: true, jobs: [] },
    ],
  }));
  const zero = await (await prepareConductorFleet(zeroHost))(at);
  if (!zero.fleet) throw new Error("Expected identified mix");
  expect(
    projectFleet(priceFleet(zero.fleet).input)?.fleetPace.history.at(-1)?.observedRate?.value
  ).toBe(0);
  await using missing = await matchedHost();
  const unknown = await (await prepareConductorFleet(missing))(at);
  if (!unknown.fleet) throw new Error("Expected identified mix");
  const history = projectFleet(priceFleet(unknown.fleet).input)?.fleetPace.history ?? [];
  expect(history.every((row) => row.endAt < at || row.observedRate === null)).toBe(true);
  expect(history.at(-1)?.observedCoverage).toBeUndefined();
});

test("an incomplete or expired census omits current coverage and keeps earlier history", async () => {
  await using broken = await censusHost((census) => ({
    ...census,
    routes: census.routes.slice(0, 1),
  }));
  const omitted = await (await prepareConductorFleet(broken))(at);
  if (!omitted.fleet) throw new Error("Expected identified mix");
  expect(
    projectFleet(priceFleet(omitted.fleet).input)?.fleetPace.history.at(-1)?.observedCoverage
  ).toBeUndefined();
  await using host = await censusHost();
  let now = at;
  const read = await prepareConductorFleet({ ...host, now: () => now });
  const current = await read(at);
  if (!current.fleet) throw new Error("Expected current measurement");
  expect(
    projectFleet(priceFleet(current.fleet).input)?.fleetPace.history.at(-1)?.observedCoverage
  ).toBeDefined();
  now = expiresAt;
  const stale = await read(at);
  expect(stale.fleet).toBeNull();
  await using short = await censusHost((census) => ({ ...census, validUntil: at + 5 }));
  let later = at;
  const shortRead = await prepareConductorFleet({ ...short, now: () => later });
  later = at + 5;
  const expired = await shortRead(at);
  if (!expired.fleet) throw new Error("Expected remaining outlook");
  expect(
    projectFleet(priceFleet(expired.fleet).input)?.fleetPace.history.at(-1)?.observedCoverage
  ).toBeUndefined();
  expect(
    projectFleet(priceFleet(expired.fleet).input)?.fleetPace.history.at(-1)?.observedRate
  ).toBeNull();
});

test("a single expired exemption lease does not suspend its independent neighbor", async () => {
  await using host = await matchedHost();
  let now = at;
  const read = await prepareConductorFleet({
    ...host,
    now: () => now,
    project: {
      projectId,
      readWork: async (p, t) => {
        const { work, authority } = await host.project.readWork(p, t);
        if (!work) throw new Error("Missing verified work");
        const routes = work.routes.map((r) =>
          r.route === "claude"
            ? r
            : { ...r, windows: r.windows.map((w) => ({ ...w, validUntil: at + 5 })) }
        );
        now = at + 5;
        return { authority, work: { ...work, routes } };
      },
    },
  });
  const result = await read(at);
  expect(result.queue?.input.resources.map((r) => r.windowCoverage)).toEqual([
    "complete",
    "partial",
  ]);
  expect(result.fleet).toBeNull();
  expect(result.native).toHaveLength(3);
});
