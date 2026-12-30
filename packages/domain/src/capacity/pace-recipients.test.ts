import { expect, test } from "bun:test";
import type { InterchatAppointment, InterchatResult } from "../mesh/interchat/contract";
import {
  classifyGuidance,
  type GuidanceCandidate,
  type RecipientWindow,
  reconcileRecipients,
  type RecipientDuty,
  type RecipientEvidence,
} from "./pace-recipients";

const start = Date.UTC(2026, 11, 29, 3, 23);
const now = start + 120_000;
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const original = {
  reference: uuid(1),
  reason: "recovery",
  operation: "service-pickup",
  scope: "mac",
  at: start,
};
const release = {
  kind: "release" as const,
  reference: uuid(2),
  hold: original,
  at: start + 60_000,
  expiresAt: now + 60_000,
};

function appointment(i: number): InterchatAppointment {
  return {
    revision: `rev-${i}`,
    recipient: {
      area: `team-${i}`,
      app: "codex",
      chat: `Registered ${i}`,
      holder: uuid(i + 10),
      since: new Date(start - 1_000).toISOString(),
      tenure: 1,
    },
  };
}

function duty(i: number): RecipientDuty {
  const pin = appointment(i);
  return {
    requestId: uuid(i + 100),
    intent: release,
    conversation: pin.recipient.holder,
    appointment: pin,
  };
}

function proof(i: number): RecipientEvidence {
  const requestId = duty(i).requestId;
  const attempt = {
    ...appointment(i),
    attemptId: uuid(i + 500),
    currentness: "current" as const,
    receipt: { turnId: `delivery-${i}`, itemId: `item-${i}` },
  };
  const delivery: InterchatResult = {
    state: "recorded",
    requestId,
    delivery: "inserted",
    attempt,
    acknowledgment: { turnId: `ack-${i}`, itemId: `reply-${i}` },
  };
  return {
    requestId,
    delivery,
    decision: {
      requestId,
      attemptId: attempt.attemptId,
      appointment: appointment(i),
      receipt: attempt.receipt,
      intent: release,
      at: now - 1_000,
      outcome: "applied",
    },
  };
}

test("four matching releases leave two of the six original holds open even after their chats go idle", () => {
  const duties = Array.from({ length: 6 }, (_, i) => duty(i));
  const four = [0, 1, 2, 3];
  const current = four.map(appointment);
  const evidence = four.map(proof);
  const unrelated = { ...original, reference: uuid(3), reason: "separate" };
  const result = reconcileRecipients({
    now,
    duties,
    current,
    evidence,
    holds: duties.flatMap(({ conversation }) =>
      [original, unrelated].map((hold) => ({ conversation, hold }))
    ),
  });
  // The release audience can be accounted for before work returns. Count those gaps separately.
  expect(result.unresolved).toEqual(duties.map((d) => d.requestId));
  expect(result.gaps.action).toEqual(four.map((i) => duty(i).requestId));
  expect(result.gaps.delivery).toEqual([duty(4).requestId, duty(5).requestId]);
  expect(result.gaps.release).toEqual([duty(4).requestId, duty(5).requestId]);
  expect(result.recipients.map((r) => r.released)).toEqual([true, true, true, true, false, false]);
  expect(result.recipients[0]?.holds).toEqual([unrelated]);
  expect(result.recipients[4]?.holds).toEqual([original, unrelated]);
  expect(result.recipients.every((r) => !r.worked && !r.returned)).toBe(true);
});

test("an acknowledgment cannot release a different scope, operation, reason, or appointment", () => {
  const d = duty(0);
  const p = proof(0);
  if (!p.decision) throw new Error("missing fixture decision");
  const valid = p.decision;
  const other = appointment(0);
  other.recipient.tenure++;
  for (const decision of [
    undefined,
    { ...p.decision, appointment: other },
    { ...p.decision, at: release.at - 1 },
    { ...p.decision, attemptId: uuid(99) },
    ...[{ reason: "other" }, { scope: "other" }, { operation: "other" }].map((change) => ({
      ...valid,
      intent: { ...release, hold: { ...original, ...change } },
    })),
  ]) {
    const result = reconcileRecipients({
      now,
      duties: [d],
      current: [appointment(0)],
      evidence: [{ ...p, decision }],
      holds: [{ conversation: d.conversation, hold: original }],
    });
    expect(result.unresolved).toEqual([d.requestId]);
    expect(result.recipients[0]).toMatchObject({
      acknowledged: true,
      released: false,
      holds: [original],
    });
  }
});

test("only distinct, ordered work and return proofs for the accepted release count", () => {
  const d = duty(0);
  const p = proof(0);
  const decision = p.decision;
  if (!decision) throw new Error("missing decision");
  const started = {
    requestId: d.requestId,
    attemptId: decision.attemptId,
    appointment: decision.appointment,
    operation: original.operation,
    workId: uuid(700),
    evidenceId: uuid(701),
    at: now - 500,
    kind: "started" as const,
  };
  const returned = { ...started, kind: "returned" as const, at: now, evidenceId: uuid(702) };
  const read = (work: RecipientEvidence["work"]) =>
    reconcileRecipients({
      now,
      duties: [d],
      current: [appointment(0)],
      evidence: [{ ...p, work }],
      holds: [{ conversation: d.conversation, hold: original }],
    }).recipients[0];
  expect(read([started, returned])).toMatchObject({ decided: true, worked: true, returned: true });
  expect(read([returned])).toMatchObject({ worked: false, returned: false });
  for (const mismatch of [
    { at: started.at },
    { at: now + 1 },
    { workId: uuid(703) },
    { operation: "other" },
    { attemptId: uuid(704) },
    { evidenceId: started.evidenceId },
    { appointment: appointment(1) },
  ]) {
    expect(read([started, { ...returned, ...mismatch }])).toMatchObject({
      worked: true,
      returned: false,
    });
  }
});

test("a repeated request, reused receipt or conflicting original cannot close another obligation", () => {
  const one = duty(0);
  const two = duty(1);
  const first = proof(0);
  const second = proof(1);
  const current = [appointment(0), appointment(1)];
  const holds = [one, two].map(({ conversation }) => ({ conversation, hold: original }));
  const result = reconcileRecipients({
    now,
    duties: [one, one],
    evidence: [first],
    current,
    holds,
  });
  expect(result.recipients.every((r) => !r.released)).toBe(true);
  const duplicate = reconcileRecipients({
    now,
    duties: [one],
    evidence: [first],
    current,
    holds: [...holds, { conversation: one.conversation, hold: { ...original, reason: "other" } }],
  });
  expect(duplicate.unresolved).toEqual([one.requestId]);
  if (
    second.delivery.state !== "recorded" ||
    !second.delivery.attempt ||
    !first.decision ||
    !second.decision
  ) {
    throw new Error("missing fixtures");
  }
  const receipt = first.decision.receipt;
  const reused = {
    ...second,
    delivery: { ...second.delivery, attempt: { ...second.delivery.attempt, receipt } },
    decision: { ...second.decision, receipt },
  };
  const both = reconcileRecipients({
    now,
    duties: [one, two],
    evidence: [first, reused],
    current,
    holds,
  });
  expect(both.unresolved).toEqual([one.requestId, two.requestId]);
});

test("a renewal applies only to a verified matching allowance and does not lift other holds", () => {
  const current = [appointment(0), appointment(1), appointment(2), appointment(3)];
  const weekly: RecipientWindow = {
    program: "antigravity" as const,
    limitId: "antigravity",
    subject: uuid(990),
    scope: "gemini",
    durationMinutes: 10_080,
    resetAt: now + 5 * 86_400_000,
  };
  const intent = {
    kind: "guidance" as const,
    reference: uuid(991),
    at: start,
    expiresAt: now + 60_000,
    operation: "worker-advice",
    scope: "subscription",
    window: weekly,
    decisionRevision: 7,
  };
  const evidence = {
    window: weekly,
    changeReference: intent.reference,
    observedAt: now - 10_000,
    expiresAt: now + 60_000,
    confirmed: true,
    eligibility: "included" as const,
  };
  const candidates: GuidanceCandidate[] = current.map((pin, index) => ({
    conversation: pin.recipient.holder,
    appointment: pin,
    window: weekly,
    revision: 7,
    active: true,
    workload: "eligible" as const,
    holds: index === 1 ? ["host"] : [],
    cost: index === 2 ? ("paid" as const) : ("included" as const),
  }));
  const last = candidates[3];
  if (!last) throw new Error("missing candidate");
  candidates[3] = { ...last, window: { ...weekly, durationMinutes: 300 } };
  const plan = classifyGuidance({ now, intent, evidence, candidates });
  expect(plan.map((r) => r.disposition)).toEqual(["advise", "held", "billing", "different-window"]);
  for (const variant of [
    { confirmed: false },
    { observedAt: now + 1 },
    { expiresAt: now },
    { window: { ...weekly, subject: uuid(989) } },
    { window: { ...weekly, resetAt: weekly.resetAt - 1 } },
    { eligibility: "expired" as const },
  ]) {
    expect(
      classifyGuidance({ now, intent, evidence: { ...evidence, ...variant }, candidates }).some(
        (r) => r.disposition === "advise"
      )
    ).toBe(false);
  }
});

test("each verified provider window advances separately and a paid or late route stays closed", () => {
  const pin = appointment(0);
  const cases: RecipientWindow[] = [
    {
      program: "codex",
      limitId: "codex",
      subject: uuid(700),
      scope: "none",
      durationMinutes: 10_080,
      resetAt: now + 86_400_000,
    },
    {
      program: "claude",
      limitId: "claude",
      subject: uuid(701),
      scope: "all",
      durationMinutes: 10_080,
      resetAt: now + 86_400_000,
    },
    {
      program: "antigravity",
      limitId: "antigravity",
      subject: uuid(702),
      scope: "gemini",
      durationMinutes: 300,
      resetAt: now + 7_200_000,
    },
    {
      program: "grok",
      limitId: "grok",
      subject: uuid(703),
      scope: "all",
      durationMinutes: 10_080,
      resetAt: now + 86_400_000,
    },
  ];
  for (const window of cases) {
    const intent = {
      kind: "guidance" as const,
      reference: uuid(999),
      at: start,
      expiresAt: now + 60_000,
      operation: "worker-advice",
      scope: "subscription",
      window,
      decisionRevision: 7,
    };
    const evidence = {
      window,
      changeReference: intent.reference,
      observedAt: now - 10_000,
      expiresAt: now + 60_000,
      confirmed: true,
      eligibility: "included" as const,
    };
    const candidate: GuidanceCandidate = {
      appointment: pin,
      conversation: pin.recipient.holder,
      revision: 7,
      window,
      active: true,
      workload: "eligible",
      cost: "included",
      holds: [],
    };
    function disposition(c: GuidanceCandidate) {
      return classifyGuidance({ now, intent, evidence, candidates: [c] })[0]?.disposition;
    }
    expect(disposition(candidate)).toBe("advise");
    expect(disposition({ ...candidate, window: { ...window, limitId: "sibling" } })).toBe(
      "different-window"
    );
    expect(disposition({ ...candidate, appointment: null })).toBe("unaddressed");
    expect(disposition({ ...candidate, cost: "paid" })).toBe("billing");
    expect(disposition({ ...candidate, revision: 6 })).toBe("unverified");
    expect(disposition({ ...candidate, holds: ["pause"] })).toBe("held");
    expect(disposition({ ...candidate, active: false })).toBe("inactive");
    expect(disposition({ ...candidate, workload: "unknown" })).toBe("workload");
    expect(
      classifyGuidance({ now: intent.expiresAt, intent, evidence, candidates: [candidate] })[0]
        ?.disposition
    ).toBe("unverified");
  }
});

test("neither an unnamed allowance nor a future owner can receive a previously authorized change", () => {
  const pin = appointment(0);
  const window: RecipientWindow = {
    program: "claude",
    subject: uuid(990),
    scope: "all",
    limitId: "shared",
    durationMinutes: 10_080,
    resetAt: now + 86_400_000,
  };
  const candidate = {
    conversation: pin.recipient.holder,
    appointment: pin,
    window,
    revision: 3,
    active: true,
    workload: "eligible" as const,
    holds: [],
    cost: "included" as const,
  };
  function eligibility(limitId: string, since: number) {
    const period = { ...window, limitId };
    const evidence = {
      window: period,
      changeReference: uuid(991),
      observedAt: now - 1,
      expiresAt: now + 100,
      confirmed: true,
      eligibility: "included" as const,
    };
    return classifyGuidance({
      now,
      evidence,
      intent: {
        kind: "guidance",
        reference: uuid(991),
        at: start,
        expiresAt: now + 60_000,
        operation: "worker-advice",
        scope: "subscription",
        window: period,
        decisionRevision: 3,
      },
      candidates: [
        {
          ...candidate,
          window: period,
          appointment: {
            ...pin,
            recipient: { ...pin.recipient, since: new Date(since).toISOString() },
          },
        },
      ],
    })[0]?.disposition;
  }
  expect(eligibility("shared", now)).toBe("advise");
  expect(eligibility(" ", now)).toBe("unverified");
  expect(eligibility("shared", now + 1)).toBe("unaddressed");
});

test("a matching release still needs independently observed action and return or a justified hold", () => {
  const d = duty(0);
  const p = proof(0);
  const decision = p.decision;
  if (!decision) throw new Error("missing decision");
  const other = { ...original, reference: uuid(12), reason: "maintenance" };
  const read = (entry: RecipientEvidence, extra: (typeof original)[] = []) =>
    reconcileRecipients({
      now,
      duties: [d],
      current: [appointment(0)],
      evidence: [entry],
      holds: [original, ...extra].map((hold) => ({ conversation: d.conversation, hold })),
    });
  const missing = read(p);
  expect(missing.unresolved).toEqual([d.requestId]);
  expect(missing.gaps).toEqual({
    delivery: [],
    acknowledgment: [],
    decision: [],
    release: [],
    action: [d.requestId],
    return: [],
  });
  const startProof = {
    kind: "started" as const,
    operation: original.operation,
    workId: uuid(801),
    evidenceId: uuid(802),
    requestId: d.requestId,
    appointment: decision.appointment,
    attemptId: decision.attemptId,
    at: now - 100,
  };
  const started = read({ ...p, work: [startProof] });
  expect(started.gaps.return).toEqual([d.requestId]);
  expect(started.unresolved).toEqual([d.requestId]);
  expect(
    read({
      ...p,
      work: [startProof, { ...startProof, kind: "returned", evidenceId: uuid(803), at: now }],
    }).unresolved
  ).toEqual([]);
  const stay = { ...decision, outcome: "held" as const, retainedHold: other };
  expect(read({ ...p, decision: stay }).unresolved).toEqual([d.requestId]);
  expect(read({ ...p, decision: { ...stay, retainedHold: original } }).unresolved).toEqual([
    d.requestId,
  ]);
  const held = read({ ...p, decision: stay }, [other]);
  expect(held.unresolved).toEqual([]);
  expect(held.recipients[0]).toMatchObject({
    held: true,
    worked: false,
    returned: false,
    released: false,
    holds: [original, other],
  });
});

test("an unexpired observation still has to confirm this change at or after its occurrence", () => {
  const window = {
    program: "codex" as const,
    limitId: "codex",
    subject: uuid(980),
    scope: "none",
    durationMinutes: 10_080,
    resetAt: now + 3_600_000,
  };
  const intent = {
    kind: "guidance" as const,
    operation: "worker-advice",
    scope: "subscription",
    window,
    reference: uuid(981),
    decisionRevision: 4,
    at: start,
    expiresAt: now + 60_000,
  };
  const pin = appointment(0);
  const read = (observedAt: number, changeReference: string) =>
    classifyGuidance({
      now,
      intent,
      candidates: [
        {
          active: true,
          conversation: pin.recipient.holder,
          appointment: pin,
          window,
          revision: 4,
          workload: "eligible",
          cost: "included",
          holds: [],
        },
      ],
      evidence: {
        observedAt,
        changeReference,
        window,
        expiresAt: intent.expiresAt,
        confirmed: true,
        eligibility: "included",
      },
    })[0]?.disposition;
  expect(read(start - 1, intent.reference)).toBe("unverified");
  expect(read(start, uuid(982))).toBe("unverified");
  expect(read(start, intent.reference)).toBe("advise");
});
