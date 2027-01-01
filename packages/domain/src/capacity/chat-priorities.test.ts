import { expect, test } from "bun:test";
import type { Area } from "../watch/supervisor-register";
import {
  assessWork,
  canProposePolicy,
  policySchema,
  previewPolicy,
  previewWorkShares,
  type PriorityEvidence,
  type PriorityPolicy,
  type WorkOffer,
} from "./chat-priorities";

const PROJECT = "2a343824-e953-4099-8aaa-889c50ea7395";
const OTHER = "f9e0bd47-d5e7-4bb8-818b-f1b2354e905d";
const HOLDER = "aaaa0000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const COPY = "00000000-0000-4000-8000-000000000003";
const SINCE = "2025-01-10T10:00:00.000Z";
const NOW = Date.parse(SINCE) + 500;
const owner: Area = { holder: HOLDER, app: "codex", since: SINCE, phase: "active", log: [] };
const first = {
  area: "core",
  app: "codex",
  conversation: HOLDER,
  binding: { kind: "holder", since: SINCE, tenure: 7, revision: "old" },
} as const;
const second = {
  ...first,
  conversation: SECOND,
  binding: { kind: "direct", reference: "assignment-1" },
} as const;
const period = { pool: "one", plan: "standard", period: "week-4", revision: "reading-epoch-1" };
const exemption = {
  scope: "review-12",
  evidence: "instruction-1",
  effect: "exempt-from-pacing",
  startsAt: NOW,
  review: { kind: "period", ...period, expiresAt: NOW + 100 },
} as const;
const current = { ...period, observedAt: NOW, validUntil: NOW + 200, usable: true };
const appointment = {
  revision: "old",
  recipient: {
    area: "core",
    app: "codex",
    chat: "Core",
    holder: HOLDER,
    since: SINCE,
    tenure: 7,
  },
};
const facts: PriorityEvidence = {
  projectId: PROJECT,
  now: NOW,
  register: { core: owner, web: { ...owner, holder: COPY } },
  currentOwner: (project, area) =>
    project === PROJECT && area === "core" ? appointment : undefined,
  direct: [
    {
      ...second,
      projectId: PROJECT,
      scope: exemption.scope,
      verifiedAt: NOW,
      validUntil: NOW + 200,
    },
  ],
  periods: [current],
};
const work: WorkOffer = {
  ...first,
  projectId: PROJECT,
  scope: "review-12",
  eligibility: "eligible",
};
const tied: PriorityPolicy = {
  version: 2,
  projectId: PROJECT,
  groups: [{ areas: ["web", "core"], unresolved: ["awaiting confirmation"] }],
  excluded: [],
  chats: [
    { ...first, weight: 100 },
    { ...second, weight: 50 },
  ],
};
const policy: PriorityPolicy = { ...tied, chats: [{ ...first, exemption }] };

test("two verified conversations share one area even with a separate spending permission", () => {
  expect(previewPolicy(tied, facts)).toMatchObject({
    ranked: [["core", "web"]],
    unresolved: ["awaiting confirmation"],
    chats: [
      { verified: true, exemption: "none", fraction: 2 / 3 },
      { verified: true, exemption: "none", fraction: 1 / 3 },
    ],
  });
  expect(assessWork(tied, facts, { ...work, eligibility: "held" })).toEqual({
    eligibility: "held",
    pacing: "paced",
    weight: 100,
  });
  expect(previewPolicy(tied, { ...facts, direct: [] }).chats[1]).toMatchObject({
    verified: false,
    fraction: null,
  });
  expect(previewPolicy(tied, { ...facts, now: NOW + 200 }).chats[1]?.verified).toBe(false);
});

test("the operator's direction applies to one verified work scope and tenure", () => {
  expect(assessWork(policy, facts, { ...work, eligibility: "unknown" })).toEqual({
    eligibility: "unknown",
    pacing: "exempt",
    weight: null,
  });
  for (const changed of [
    { ...work, projectId: OTHER },
    { ...work, conversation: COPY },
    { ...work, app: "claude" as const },
    { ...work, area: "web" },
    {
      ...work,
      binding: {
        kind: "holder" as const,
        since: new Date(NOW).toISOString(),
        tenure: 7,
        revision: "old",
      },
    },
    { ...work, scope: "unrelated" },
  ])
    expect(assessWork(policy, facts, changed).pacing).toBe("paced");
  const invalidRegisters: PriorityEvidence["register"][] = [
    null,
    { core: { ...owner, holder: COPY } },
    { core: { ...owner, since: new Date(NOW).toISOString() } },
    { core: { ...owner, app: "claude" as const } },
    { core: { ...owner, phase: "preparing" as const, next: { id: COPY, app: "claude" as const } } },
    { core: owner, web: owner },
    { core: owner, web: { ...owner, holder: HOLDER.toUpperCase() } },
    { core: owner, web: { ...owner, holder: COPY, next: { id: HOLDER, app: "codex" as const } } },
  ];
  for (const register of invalidRegisters) {
    expect(assessWork(policy, { ...facts, register }, work).pacing).toBe("paced");
  }
  for (const current of [
    undefined,
    { ...appointment, revision: "new" },
    { ...appointment, recipient: { ...appointment.recipient, tenure: 8 } },
    { ...appointment, recipient: { ...appointment.recipient, holder: COPY } },
    { ...appointment, recipient: { ...appointment.recipient, app: "claude" } },
    {
      ...appointment,
      recipient: { ...appointment.recipient, since: new Date(NOW + 1).toISOString() },
    },
    { ...appointment, recipient: { ...appointment.recipient, area: "web" } },
  ]) {
    const evidence = { ...facts, currentOwner: () => current };
    expect(assessWork(policy, evidence, work).pacing).toBe("paced");
  }
  expect(() => previewPolicy(policy, { ...facts, projectId: OTHER })).toThrow();
});

test("review on a new period, plan, refill, exhaustion or stale observation", () => {
  expect(previewPolicy(policy, facts).chats[0]?.exemption).toBe("effective");
  for (const periods of [
    [],
    [current, current],
    [{ ...current, period: "week-5" }],
    [{ ...current, plan: "different" }],
    [{ ...current, revision: "after-refill" }],
    [{ ...current, usable: false }],
    [{ ...current, observedAt: NOW + 1 }],
    [{ ...current, validUntil: NOW }],
  ])
    expect(assessWork(policy, { ...facts, periods }, work).pacing).toBe("paced");
  // At NOW - 1 the original observation is still in the future. A pending
  // instruction needs a period confirmed at or before the preview clock.
  const before = { ...facts, now: NOW - 1 };
  expect(previewPolicy(policy, before).chats[0]?.exemption).toBe("unverified");
  const known = { ...before, periods: [{ ...current, observedAt: before.now }] };
  expect(previewPolicy(policy, known).chats[0]?.exemption).toBe("pending");
  expect(previewPolicy(policy, { ...facts, now: NOW + 100 }).chats[0]?.exemption).toBe("expired");
  const continuing: PriorityPolicy = {
    ...tied,
    chats: [{ ...first, exemption: { ...exemption, review: { kind: "until-superseded" } } }],
  };
  const later = { ...facts, periods: [], now: NOW + 500 };
  expect(assessWork(continuing, later, { ...work, eligibility: "held" })).toMatchObject({
    pacing: "exempt",
    eligibility: "held",
  });
  expect(assessWork(tied, later, work).pacing).toBe("paced");
});

test("no malformed, contradictory, duplicated or nonrepresentable direction enters a preview", () => {
  for (const chats of [
    [first],
    [{ ...first, weight: 0 }],
    [{ ...first, weight: 100, exempt: true }],
    [{ ...first, exemption: { ...exemption, evidence: "" } }],
    [{ ...first, exemption: { ...exemption, review: { ...exemption.review, expiresAt: NOW } } }],
    [
      { ...first, weight: 1 },
      { ...first, area: "web", weight: 1 },
    ],
    [
      { ...first, weight: Number.MIN_VALUE },
      { ...second, weight: 100 },
    ],
  ])
    expect(policySchema.safeParse({ ...tied, chats }).success).toBe(false);
  expect(policySchema.safeParse({ ...tied, excluded: ["core"] }).success).toBe(false);
  expect(policySchema.safeParse({ ...tied, groups: [], excluded: ["core"] }).success).toBe(false);
  // An unresolved label cannot verify a chat. The host must verify its own registered key.
  const unresolved = { ...tied, groups: [{ areas: [], unresolved: ["core"] }] };
  expect(
    canProposePolicy({ ...unresolved, chats: [] }, unresolved, { ...facts, register: null })
  ).toBe(false);
  expect(
    previewPolicy(unresolved, { ...facts, register: null }).chats.every((c) => !c.verified)
  ).toBe(true);
});

test("an independent registered key keeps its ordinary share despite an unresolved label", () => {
  const input = { ...tied, groups: [{ areas: ["web"], unresolved: ["core"] }] };
  const offers = [work, { ...work, ...second }, { ...work, ...second, scope: "unrelated" }];
  const ordinary = previewWorkShares({ ...input, chats: [] }, facts, offers);
  expect(ordinary.shares.map((s) => s.fraction)).toEqual([0.5, 0.5]);
  expect(canProposePolicy({ ...input, chats: [] }, input, facts)).toBe(true);
  const preview = previewPolicy(input, facts);
  expect(preview.ranked).toEqual([["web"], ["core"]]);
  expect(preview.unresolved).toEqual(["core"]);
  const weighted = previewWorkShares(input, facts, offers);
  expect(weighted.rows[2]?.verified).toBe(false);
  expect(weighted.shares.map((s) => s.fraction)).toEqual([1 / 3, 2 / 3]);
  expect(previewWorkShares(input, facts, [...offers].reverse()).shares).toEqual(weighted.shares);
});

test("a direct helper keeps only the requested work and returns to its own pause", () => {
  const helper = { ...work, ...second };
  const request = {
    projectId: PROJECT,
    requester: { ...first, active: true },
    helper: second,
    scope: helper.scope,
    reference: "support-1",
    priorPause: "independent-pause",
    returned: null,
  };
  const supported = { ...helper, support: request };
  expect(assessWork(policy, facts, supported)).toMatchObject({
    eligibility: "eligible",
    pacing: "paced",
    weight: null,
    support: { state: "scoped", priorPause: request.priorPause },
  });
  expect(assessWork(policy, facts, { ...supported, eligibility: "held" }).eligibility).toBe("held");
  for (const offer of [
    { ...supported, scope: "unrelated" },
    { ...supported, conversation: COPY },
    { ...supported, support: { ...request, requester: { ...first, active: false } } },
    { ...supported, support: { ...request, projectId: OTHER } },
    { ...supported, support: { ...request, returned: "support-1" } },
  ])
    expect(assessWork(policy, facts, offer)).toMatchObject({
      eligibility: "held",
      pacing: "paced",
      support: { state: "paused", priorPause: request.priorPause },
    });
});

test("effective exceptions never consume the remaining ordinary share in that area", () => {
  const mixed = { ...policy, chats: [...policy.chats, { ...second, weight: 100 }] };
  expect(previewPolicy(mixed, facts).chats).toMatchObject([
    { exemption: "effective", fraction: null },
    { exemption: "none", fraction: 1 },
  ]);
  expect(assessWork(mixed, facts, { ...work, ...second })).toMatchObject({
    pacing: "paced",
    weight: 100,
  });
  expect(assessWork(mixed, facts, { ...work, ...second, scope: "unrelated" })).toMatchObject({
    pacing: "paced",
    weight: null,
  });
  expect(assessWork(mixed, facts, { ...work, ...second, conversation: COPY })).toMatchObject({
    pacing: "paced",
    weight: null,
  });
});

test("an unrepresentable split with new competitors keeps every row and other areas", () => {
  const extra = ["4", "5", "6"].map((suffix) => ({
    ...second,
    projectId: PROJECT,
    area: suffix === "6" ? "web" : "core",
    conversation: `00000000-0000-4000-8000-00000000000${suffix}`,
    binding: { kind: "direct" as const, reference: `extra-${suffix}` },
    scope: work.scope,
    verifiedAt: NOW,
    validUntil: NOW + 100,
  }));
  const evidence = { ...facts, direct: [...facts.direct, ...extra] };
  const input = policySchema.parse({ ...tied, chats: [{ ...first, weight: Number.MIN_VALUE }] });
  const offers = [work, { ...work, ...second }, ...extra.map((d) => ({ ...work, ...d }))];
  const preview = previewWorkShares(input, evidence, offers);
  expect(preview.rows.map((r) => r.offer)).toEqual(offers);
  expect(preview.issues).toEqual([{ area: "core", reason: "unrepresentable-share" }]);
  expect(preview.shares).toEqual([
    { area: "web", conversation: "00000000-0000-4000-8000-000000000006", fraction: 1 },
  ]);
  const alone = previewWorkShares(input, evidence, [work]);
  expect(alone.issues).toEqual([]);
  expect(alone.shares).toEqual([{ area: "core", conversation: HOLDER, fraction: 1 }]);
});

test("one area share covers eligible chats and keeps all native usage even after a helper returns", () => {
  const third = {
    ...second,
    conversation: "00000000-0000-4000-8000-000000000004",
    binding: { kind: "direct" as const, reference: "third" },
  };
  const assignment = {
    ...third,
    projectId: PROJECT,
    scope: work.scope,
    verifiedAt: NOW,
    validUntil: NOW + 100,
  };
  const evidence = { ...facts, direct: [...facts.direct, assignment] };
  const mixed = { ...tied, chats: [...tied.chats, { ...third, exemption }] };
  const helper = {
    ...work,
    ...second,
    scope: "readback",
    support: {
      projectId: PROJECT,
      reference: "one",
      requester: { ...first, active: true },
      helper: second,
      scope: "readback",
      priorPause: "deferred",
      returned: "one",
    },
  };
  const blocked = {
    ...work,
    area: "web",
    conversation: COPY,
    eligibility: "held" as const,
  };
  const unknown = { ...work, area: "unmapped" };
  const offers = [work, { ...work, ...second }, { ...work, ...third }, blocked, unknown, helper];
  const measured = [0, 0, 3, 0, 1, 2];
  const { rows, shares } = previewWorkShares(mixed, evidence, offers);
  expect(shares).toEqual([
    { area: "core", conversation: SECOND, fraction: 1 / 3 },
    { area: "core", conversation: HOLDER, fraction: 2 / 3 },
  ]);
  expect(rows.map((r) => r.pacing)).toEqual([
    "paced",
    "paced",
    "exempt",
    "paced",
    "paced",
    "paced",
  ]);
  expect(rows[3]?.eligibility).toBe("held");
  expect(rows[4]?.verified).toBe(false);
  expect(rows[5]?.support?.state).toBe("paused");
  // Eligibility changes the prospective split. Account for every observed row,
  // including the unassigned work and the returned helper, in original order.
  expect(rows.map((r) => r.offer)).toEqual(offers);
  const left = 12 - rows.reduce((sum, _, i) => sum + (measured[i] ?? 0), 0);
  expect(shares.map((s) => left * s.fraction)).toEqual([2, 4]);
  for (const order of [offers, [...offers].reverse()]) {
    const repeated = previewWorkShares(mixed, evidence, [...order, work]);
    expect(repeated.shares).toEqual(shares);
    expect(repeated.rows).toHaveLength(offers.length + 1);
  }
});
