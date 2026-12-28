import { describe, expect, test } from "bun:test";
import { checkResumption } from "./resume";

const since = "1970-01-01T00:00:00.010Z";
const thread = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const owner = (n: number) => ({
  holder: thread(n),
  since,
  app: "codex",
  phase: "active",
  log: [],
});
const register = { conductor: owner(1), lab: owner(2) };
const hold = "pause-a";
const release = { hold, id: "release-a", by: thread(1), since, at: 100 };
const coordinator = {
  area: "@coordinator",
  holder: thread(3),
  since: null,
  step: "check",
  suspended: true,
};
const lab = { area: "lab", holder: thread(2), since, step: "test", suspended: false };
const late = { area: "added", holder: thread(4), since: null, step: "check-new", suspended: false };

function eligible({ area, holder, since: tenure, step }: typeof lab | typeof coordinator) {
  return {
    area,
    holder,
    since: tenure,
    step,
    release: release.id,
    fresh: true,
    checkedAt: 150,
    proof: `verified-${area}`,
    contacts: [],
    state: "eligible",
    idle: true,
    noPending: true,
    noExecutor: true,
  };
}

const ledger = {
  hold,
  coordinator: coordinator.area,
  parked: [coordinator, lab],
  added: [late],
  release,
  attempts: [],
};
const snapshot = {
  hold,
  release: release.id,
  expected: [coordinator.area, lab.area, late.area],
  observations: [eligible(lab), eligible(late)],
};

function run(state: unknown = ledger, facts: unknown = snapshot, owners: unknown = register) {
  return checkResumption(JSON.stringify(owners), JSON.stringify(state), JSON.stringify(facts));
}

describe("release verification", () => {
  test("Conductor retains an absent coordinator and can still reach a late direct owner", () => {
    const result = run();
    expect(result.complete).toBe(false);
    expect(result.rows.map(({ area, decision }) => [area, decision])).toEqual([
      [coordinator.area, "review"],
      ["lab", "notify"],
      ["added", "notify"],
    ]);
  });
});

const seeing = (item: typeof lab | typeof coordinator) => {
  const { area, holder, since: tenure, step } = item;
  return {
    area,
    holder,
    since: tenure,
    step,
    release: release.id,
    fresh: true,
    checkedAt: 150,
    proof: `read-${area}`,
    contacts: [] as string[],
  };
};
const continued = (item: typeof lab | typeof coordinator) => ({
  ...seeing(item),
  state: "continued",
  first: { at: 120, proof: `first-${item.area}` },
  next: { at: 140, proof: `next-${item.area}` },
  ...(item.suspended ? { restored: "restored-wake" } : {}),
});
const sent = { area: lab.area, holder: lab.holder, release: release.id, id: "send-1", at: 110 };
const sentAgain = { ...sent, id: "send-2", at: 130 };
const sentOnce = { ...ledger, attempts: [sent] };
const twice = { ...ledger, attempts: [sent, sentAgain] };
const coordinatorWork = continued(coordinator);
const lateWork = continued(late);
const afterSend = { ...continued(lab), contacts: [sent.id] };
const missed = { ...eligible(lab), state: "missed", contacts: [sent.id] };

function inspect(row: unknown, state: unknown = sentOnce, owners: unknown = register) {
  const report = run(
    state,
    { ...snapshot, observations: [row, coordinatorWork, lateWork] },
    owners
  );
  return report.rows.find((r) => r.area === lab.area)?.decision;
}

describe("authority and scope", () => {
  test.each([
    ["no release", null],
    ["release of another hold", { ...release, hold: "pause-b" }],
    ["wrong issuer", { ...release, by: thread(5) }],
    ["old tenure", { ...release, since: "old" }],
    ["same identifier as hold", { ...release, id: hold }],
  ])("%s cannot release anyone", (_, issued) => {
    const result = run({ ...ledger, release: issued });
    expect(result.rows.map((r) => r.decision)).toEqual(["review", "review", "review"]);
    expect(result.complete).toBe(false);
  });

  test("a stale release packet cannot notify or clear a new hold", () => {
    for (const patch of [{ hold: "old" }, { release: "old" }]) {
      const out = run(ledger, { ...snapshot, ...patch });
      expect(out.rows.every((r) => r.decision === "review")).toBe(true);
    }
  });

  test("missing or conflicting recipients stay visible even with progress elsewhere", () => {
    const facts = { ...snapshot, observations: [continued(lab), coordinatorWork, lateWork] };
    expect(run(ledger, facts).complete).toBe(true);
    const lost = run({ ...ledger, added: [] }, facts);
    expect(lost.complete).toBe(false);
    expect(lost.rows).toContainEqual({ area: late.area, decision: "review" });
    expect(run(ledger, { ...facts, expected: ["lab", late.area] }).complete).toBe(false);
    const conflict = { ...ledger, added: [late, { ...lab, step: "new" }] };
    expect(inspect(eligible(lab), conflict)).toBe("review");
  });

  // An overlapping roster entry used to count as one. Even identical duplicates
  // must stay open until the issuer reconciles the independent lists.
  test.each([
    ["parked", { ...ledger, parked: [coordinator, lab, lab] }],
    ["added", { ...ledger, parked: [coordinator], added: [lab, late, lab] }],
    ["both lists", { ...ledger, added: [late, lab] }],
  ] as const)("duplicates in %s require review without delaying other areas", (_, record) => {
    expect(inspect(eligible(lab), record)).toBe("review");
    const result = run(record, {
      ...snapshot,
      observations: [continued(lab), coordinatorWork, lateWork],
    });
    expect(result.complete).toBe(false);
    expect(result.rows).toContainEqual({ area: lab.area, decision: "review" });
    expect(result.rows).toContainEqual({ area: late.area, decision: "continued" });
  });

  test("a missing coordinator in both roster lists remains an obligation", () => {
    const result = run(
      { ...ledger, parked: [lab] },
      {
        ...snapshot,
        expected: ["lab", late.area],
        observations: [continued(lab), lateWork],
      }
    );
    expect(result.complete).toBe(false);
    expect(result.rows).toContainEqual({ area: coordinator.area, decision: "review" });
  });

  test("fresh direct and registered assignments cannot alias each other", () => {
    const alias = { ...late, holder: lab.holder };
    const result = run(
      { ...ledger, added: [alias] },
      {
        ...snapshot,
        observations: [eligible(lab), eligible(alias)],
      }
    );
    expect(result.rows.every((r) => r.decision === "review")).toBe(true);
    const moved = { ...register, elsewhere: owner(4) };
    expect(run(ledger, snapshot, moved).rows).toContainEqual({
      area: late.area,
      decision: "review",
    });
  });

  test("stale, moving, unlisted or ambiguously held areas cannot use a registered claim", () => {
    const pending = { ...owner(2), phase: "preparing", next: { id: thread(9), app: "codex" } };
    for (const owners of [
      { ...register, lab: owner(8) },
      { ...register, lab: { ...owner(2), since: "new" } },
      { ...register, lab: pending },
      { ...register, second: owner(2) },
      { conductor: owner(1) },
    ])
      expect(inspect(eligible(lab), ledger, owners)).toBe("review");
  });

  test("different remaining hold and exhausted work are accounted separately", () => {
    const held = { ...seeing(lab), state: "held", otherHold: "safety" };
    const done = { ...seeing(late), state: "exhausted" };
    const facts = { ...snapshot, observations: [held, coordinatorWork, done] };
    expect(run(ledger, facts)).toMatchObject({
      complete: true,
      rows: [{ decision: "continued" }, { decision: "held" }, { decision: "exhausted" }],
    });
    expect(inspect({ ...held, otherHold: hold }, ledger)).toBe("review");
  });
});

describe("release contacts and verified work", () => {
  test("membership holds when one observation is unparseable or duplicated", () => {
    for (const extra of [eligible(lab), { area: lab.area, wrong: true }]) {
      const result = run(ledger, { ...snapshot, observations: [...snapshot.observations, extra] });
      expect(result.rows).toContainEqual({ area: lab.area, decision: "review" });
      expect(result.rows).toContainEqual({ area: late.area, decision: "notify" });
    }
  });

  test.each(["pending", "active"])("no duplicate launch for %s work", (state) => {
    expect(inspect({ ...seeing(lab), state, contacts: [sent.id] })).toBe("verify");
  });

  test("replay cannot lose an attempted contact or treat a receipt as pickup", () => {
    expect(inspect(eligible(lab))).toBe("review");
    expect(inspect({ ...eligible(lab), contacts: [sent.id] })).toBe("verify");
    expect(inspect({ ...missed, contacts: [] }, ledger)).toBe("review");
    expect(inspect(missed)).toBe("recover");
    const second = { ...missed, contacts: [sent.id, sentAgain.id] };
    expect(inspect(second, twice)).toBe("investigate");
    expect(inspect(second, twice)).toBe("investigate");
  });

  test("a busy, queued, uncertain or stale receiver never gets a recovery", () => {
    for (const patch of [
      { idle: false },
      { noPending: false },
      { noExecutor: false },
      { fresh: false },
      { checkedAt: sent.at },
      { contacts: ["wrong"] },
      { proof: "unknown" },
      { holder: thread(7) },
      { since: null },
      { release: "old" },
      { step: "other" },
    ])
      expect(inspect({ ...missed, ...patch })).toBe("review");
  });

  test("unbound and out-of-order sends cannot produce a recovery", () => {
    for (const patch of [{ at: release.at }, { holder: thread(7) }, { release: "old" }])
      expect(inspect(missed, { ...ledger, attempts: [{ ...sent, ...patch }] })).toBe("review");
    expect(inspect(missed, { ...ledger, attempts: [sent, sent] })).toBe("review");
    const reversed = { ...missed, contacts: [sentAgain.id, sent.id] };
    expect(inspect(reversed, twice)).toBe("review");
    expect(inspect(reversed, { ...ledger, attempts: [sentAgain, sent] })).toBe("review");
  });

  test("real work in the same turn counts only after the latest attempt", () => {
    expect(inspect(afterSend)).toBe("continued");
    expect(inspect({ ...afterSend, contacts: [sent.id, sentAgain.id] }, twice)).toBe("review");
    const first = afterSend.first;
    expect(inspect({ ...seeing(lab), contacts: [sent.id], state: "worked", first })).toBe(
      "follow-through"
    );
    for (const next of [
      first,
      { ...afterSend.next, at: first.at },
      { ...afterSend.next, at: 160 },
      { ...afterSend.next, proof: first.proof },
      { ...afterSend.next, proof: sent.id },
      { ...afterSend.next, proof: lateWork.next.proof },
    ])
      expect(inspect({ ...afterSend, next })).toBe("review");
  });

  test("suspended continuation needs separate restoration evidence", () => {
    const result = run(ledger, {
      ...snapshot,
      observations: [{ ...coordinatorWork, restored: undefined }, continued(lab), lateWork],
    });
    expect(result.complete).toBe(false);
    expect(result.rows[0]?.decision).toBe("follow-through");
  });

  test("ambiguous or malformed sources never silently become an empty plan", () => {
    const sources = [register, ledger, snapshot].map((value) => JSON.stringify(value));
    for (const index of [0, 1, 2]) {
      for (const invalid of ["{", "{}", '{"x":1,"x":2}', "[]"]) {
        const args = [...sources] as [string, string, string];
        args[index] = invalid;
        expect(() => checkResumption(...args)).toThrow("Cannot verify");
      }
    }
    const duplicate = JSON.stringify(ledger).replace("{", '{"ho\\u006cd":"other",');
    expect(() =>
      checkResumption(JSON.stringify(register), duplicate, JSON.stringify(snapshot))
    ).toThrow("Cannot verify");
  });
});

describe("release identity", () => {
  test("an issuer cannot be its own fallback coordinator", () => {
    const self = { ...coordinator, area: "conductor", holder: thread(1), since };
    const result = run(
      { ...ledger, coordinator: self.area, parked: [self, lab] },
      {
        ...snapshot,
        expected: [self.area, lab.area, late.area],
        observations: [eligible(self), eligible(lab), eligible(late)],
      }
    );
    expect(result.rows[0]?.decision).toBe("review");
    expect(result.rows[1]?.decision).toBe("notify");
  });

  test("a release that predates the issuing appointment cannot open a hold", () => {
    const earlier = { ...ledger, release: { ...release, at: 1 } };
    expect(inspect(eligible(lab), earlier)).toBe("review");
  });

  test("a placeholder is not a reason to stop", () => {
    expect(inspect({ ...seeing(lab), state: "held", otherHold: "unknown" }, ledger)).toBe("review");
  });

  test("a release ID reused as a contact ID is ambiguous", () => {
    expect(
      inspect(
        { ...missed, contacts: [release.id] },
        { ...ledger, attempts: [{ ...sent, id: release.id }] }
      )
    ).toBe("review");
  });

  test("a false appointment date can't authorize an assignment", () => {
    const invalid = { ...lab, since: "unexpected" };
    expect(
      inspect(
        eligible(invalid),
        { ...ledger, parked: [coordinator, invalid], added: [late] },
        { ...register, lab: { ...owner(2), since: invalid.since } }
      )
    ).toBe("review");
  });
});

describe("service restoration", () => {
  const serviceRecipients = [lab.area];
  const serviceLedger = { ...ledger, serviceRecipients };
  const held = { ...seeing(lab), state: "held", otherHold: "user-pause" };
  const facts = (row: unknown) => ({
    ...snapshot,
    serviceRecipients,
    observations: [row, coordinatorWork, lateWork],
  });

  // mt#6794: even a roster with zero attempted contacts could close the service release.
  test("an independent pause cannot account for an undelivered all-clear", () => {
    const report = run(serviceLedger, facts(held));
    expect(report.complete).toBe(false);
    expect(report.rows).toContainEqual({ area: lab.area, decision: "held", notice: "unverified" });
    expect(run(ledger, { ...facts(held), serviceRecipients: undefined }).complete).toBe(true);
  });

  function delivery(item: typeof lab | typeof coordinator, mode = "notice") {
    const id = `attempt-${item.area}`;
    const turn = `turn-${item.area}`;
    const service = { mode, since: item.since, returned: { target: item.holder, turn } };
    return {
      attempt: { ...sent, area: item.area, holder: item.holder, id, service },
      read: {
        contacts: [id],
        notice: {
          hold,
          release: release.id,
          attempt: id,
          turn,
          item: `message-${item.area}`,
          at: 115,
        },
      },
    };
  }

  // Direct service contacts need a dated appointment in both independently assembled records.
  const direct = { directSince: 20 };
  function datedDelivery(item: typeof lab | typeof coordinator, mode = "notice") {
    const { attempt, read } = delivery(item, mode);
    if (item.since !== null) return { attempt, read };
    return {
      attempt: { ...attempt, service: { ...attempt.service, ...direct } },
      read: { ...read, ...direct, notice: { ...read.notice, ...direct } },
    };
  }

  const { attempt, read } = delivery(lab);
  const recorded = { ...serviceLedger, attempts: [attempt] };
  const observed = { ...held, ...read };

  test("the returned turn alone cannot close a paused recipient", () => {
    const waiting = run(recorded, facts({ ...held, contacts: read.contacts }));
    expect(waiting.complete).toBe(false);
    expect(waiting.rows[1]).toEqual({ area: lab.area, decision: "held", notice: "unverified" });
    const result = run(recorded, facts(observed));
    expect(result.complete).toBe(true);
    expect(result.rows[1]).toEqual({ area: lab.area, decision: "held", notice: "verified" });
    expect(run(recorded, facts(observed))).toEqual(result);
  });

  test("a partial service release stays open only for the 14 affected held recipients", () => {
    // The outage covered 25 of 27 records. Two exhausted assignments were outside it.
    const extras = Array.from({ length: 24 }, (_, index) => ({
      ...late,
      area: `area-${index}`,
      holder: thread(index + 5),
    }));
    const all = [coordinator, lab, ...extras, late];
    const affected = [...all.slice(0, 24), late];
    const roster = affected.map((item) => item.area);
    const work = affected.slice(0, 11);
    const stopped = affected.slice(work.length);
    const holds = stopped.map((item, index) => ({
      ...seeing(item),
      ...direct,
      state: "held",
      otherHold:
        index < 7 ? "queue" : index < 10 ? "quota-o" : index < 13 ? "quota-n" : "discretionary",
    }));
    const combined = work.map((item) => datedDelivery(item, "combined"));
    const notices = stopped.map((item) => datedDelivery(item));
    const reconcile = (count: number) =>
      run(
        {
          ...ledger,
          parked: all
            .slice(0, -1)
            .map((item) =>
              item.since === null && roster.includes(item.area) ? { ...item, ...direct } : item
            ),
          added: [{ ...late, ...direct }],
          serviceRecipients: roster,
          attempts: [...combined, ...notices.slice(0, count)].map((d) => d.attempt),
        },
        {
          ...snapshot,
          expected: all.map((item) => item.area),
          serviceRecipients: [...roster].reverse(),
          observations: [
            ...work.map((item, i) => ({ ...continued(item), ...combined[i]?.read })),
            ...holds.map((row, i) => (i < count ? { ...row, ...notices[i]?.read } : row)),
            ...all.slice(24, 26).map((item) => ({ ...seeing(item), state: "exhausted" })),
          ],
        }
      );
    const partial = reconcile(0);
    expect(partial.complete).toBe(false);
    expect(partial.rows.filter((r) => r.notice === "unverified").map((r) => r.area)).toEqual(
      stopped.map((item) => item.area)
    );
    expect(reconcile(13).complete).toBe(false);
    const complete = reconcile(14);
    expect(complete.complete).toBe(true);
    expect(complete.rows.filter((r) => r.notice === "verified")).toHaveLength(25);
    expect(complete.rows.filter((r) => r.decision === "held")).toHaveLength(14);
    expect(complete.rows.filter((r) => r.decision === "exhausted")).toHaveLength(2);
  });

  test("service scope cannot shrink, repeat or acquire an unaccounted recipient", () => {
    const input = facts(observed);
    for (const roster of [undefined, [lab.area, lab.area], [lab.area, late.area], ["unknown"]]) {
      expect(run(recorded, { ...input, serviceRecipients: roster }).complete).toBe(false);
      expect(run({ ...recorded, serviceRecipients: roster }, input).complete).toBe(false);
    }
    expect(run(serviceLedger, snapshot).complete).toBe(false);
    expect(run(ledger, input).complete).toBe(false);
    const unrelated = { ...recorded, serviceRecipients: undefined };
    expect(run(unrelated, { ...input, serviceRecipients: undefined }).complete).toBe(false);
  });

  test("the attempted send, returned destination and independent observation must agree", () => {
    const service = attempt.service;
    for (const patch of [
      { release: "other-release" },
      { area: late.area },
      { holder: thread(8) },
      { at: release.at },
      { at: observed.checkedAt },
      { service: undefined },
      { service: { ...service, since: null } },
      { service: { ...service, returned: undefined } },
      { service: { ...service, returned: { ...service.returned, target: thread(8) } } },
    ]) {
      const log = { ...recorded, attempts: [{ ...attempt, ...patch }] };
      expect(run(log, facts(observed)).complete).toBe(false);
    }
    for (const patch of [
      { attempt: "old-attempt" },
      { turn: "other-turn" },
      { item: read.notice.turn },
      { item: lab.holder },
      { item: release.by },
      { item: attempt.id },
      { item: held.proof },
      { item: coordinatorWork.first.proof },
      { item: held.otherHold },
      { item: "unknown" },
      { at: attempt.at - 1 },
      { at: held.checkedAt + 1 },
    ]) {
      const row = { ...observed, notice: { ...read.notice, ...patch } };
      expect(run(recorded, facts(row)).complete).toBe(false);
    }
  });

  test("an attempt or a turn is neither a separate restriction nor proof of work", () => {
    for (const otherHold of [read.notice.turn, attempt.id, read.notice.item]) {
      expect(run(recorded, facts({ ...observed, otherHold })).complete).toBe(false);
    }
    const work = { ...continued(lab), ...read };
    const first = { ...work.first, proof: read.notice.turn };
    expect(run(recorded, facts({ ...work, first })).complete).toBe(false);
    const notice = { ...read.notice, turn: attempt.id };
    const returned = { target: lab.holder, turn: attempt.id };
    const send = { ...attempt, service: { ...attempt.service, returned } };
    expect(run({ ...recorded, attempts: [send] }, facts({ ...observed, notice })).complete).toBe(
      false
    );
  });

  test("two service sends to the same turn remain ambiguous even with one matching receipt", () => {
    const second = { ...attempt, id: "second-notice", at: 130 };
    const log = { ...serviceLedger, attempts: [attempt, second] };
    const row = { ...observed, contacts: [attempt.id, second.id] };
    const result = run(log, facts(row));
    expect(result.complete).toBe(false);
    expect(result.rows[1]?.notice).toBe("unverified");
    expect(result.rows[1]?.decision).toBe("held");
  });

  test("two separate areas cannot share the same observed message", () => {
    const other = datedDelivery(late);
    const roster = [lab.area, late.area];
    const input = {
      ...snapshot,
      serviceRecipients: roster,
      observations: [
        observed,
        coordinatorWork,
        { ...lateWork, ...other.read, notice: { ...other.read.notice, item: read.notice.item } },
      ],
    };
    const log = {
      ...recorded,
      added: [{ ...late, ...direct }],
      serviceRecipients: roster,
      attempts: [attempt, other.attempt],
    };
    const separate = [observed, coordinatorWork, { ...lateWork, ...other.read }];
    expect(run(log, { ...input, observations: separate }).complete).toBe(true);
    expect(run(log, input).complete).toBe(false);
  });

  test("an otherwise matching item must name this hold and release in the message", () => {
    for (const named of [{ hold: "prior-hold" }, { release: "prior-release" }]) {
      const row = { ...observed, notice: { ...read.notice, ...named } };
      expect(run(recorded, facts(row)).complete).toBe(false);
    }
  });

  test("combined work needs a verified receipt before crediting continuation", () => {
    const combined = delivery(lab, "combined");
    const log = { ...serviceLedger, attempts: [combined.attempt] };
    const work = { ...continued(lab), ...combined.read };
    expect(run(log, facts(work)).complete).toBe(true);
    for (const notice of [
      undefined,
      { ...work.notice, turn: "another" },
      { ...work.notice, at: 108 },
    ]) {
      const report = run(log, facts({ ...work, notice }));
      expect(report.complete).toBe(false);
      expect(report.rows[1]).toEqual({ area: lab.area, decision: "review", notice: "unverified" });
    }
  });

  test.each([2, 8])("a successor keeps closed prior contacts for holder %i", (next) => {
    const started = "1970-01-01T00:00:00.125Z";
    const current = { ...lab, holder: thread(next), since: started };
    const owners = { ...register, lab: { ...owner(next), since: started } };
    const transfer = {
      attempt: attempt.id,
      holder: lab.holder,
      since,
      endedAt: 120,
      outcome: "delivered",
      proof: "verified-transfer",
      notice: read.notice,
    };
    const target = { target: current.holder, turn: "current-turn" };
    const nextSend = {
      ...attempt,
      id: "current-attempt",
      at: 130,
      holder: current.holder,
      service: { ...attempt.service, since: started, returned: target },
    };
    const currentItem = {
      ...read.notice,
      attempt: nextSend.id,
      turn: target.turn,
      item: "current-item",
      at: 135,
    };
    const row = {
      ...held,
      ...seeing(current),
      contacts: [attempt.id, nextSend.id],
      previous: [transfer],
      notice: currentItem,
    };
    const log = { ...serviceLedger, parked: [coordinator, current], attempts: [attempt, nextSend] };
    const check = (changes: object) => run(log, facts({ ...row, ...changes }), owners);
    expect(check({}).complete).toBe(true);
    expect(check({}).rows[1]).toEqual({ area: lab.area, decision: "held", notice: "verified" });
    // A missing transport return alone cannot settle an earlier attempt.
    const noReturn = { ...attempt, service: { ...attempt.service, returned: undefined } };
    const uncertain = { ...log, attempts: [noReturn, nextSend] };
    const missedOld = { ...transfer, notice: undefined, outcome: "not-delivered" };
    const confirmed = { ...row, previous: [missedOld] };
    expect(run(uncertain, facts(row), owners).complete).toBe(false);
    expect(run(log, facts(confirmed), owners).complete).toBe(false);
    expect(run(uncertain, facts(confirmed), owners).complete).toBe(true);
    const earlier = { ...sent, id: "old-work", at: 103 };
    const workLog = { ...log, attempts: [earlier, attempt, nextSend] };
    const pastWork = {
      ...transfer,
      attempt: earlier.id,
      proof: "checked-old-work",
      notice: undefined,
    };
    const all = {
      ...row,
      previous: [pastWork, transfer],
      contacts: [earlier.id, ...row.contacts],
    };
    expect(run(workLog, facts(all), owners).complete).toBe(true);
    const conflicting = { ...all, previous: [{ ...pastWork, endedAt: 118 }, transfer] };
    expect(run(workLog, facts(conflicting), owners).complete).toBe(false);
    for (const patch of [
      { previous: undefined },
      { contacts: [nextSend.id] },
      { notice: read.notice },
      { notice: { ...currentItem, item: transfer.notice.item } },
      { notice: undefined },
    ])
      expect(check(patch).complete).toBe(false);
    for (const patch of [
      { holder: thread(7) },
      { since: started },
      { endedAt: 108 },
      { endedAt: 127 },
      { proof: currentItem.item },
      { outcome: "pending" },
      { outcome: "not-delivered" },
      { notice: undefined },
      { notice: { ...read.notice, turn: "wrong" } },
    ])
      expect(check({ previous: [{ ...transfer, ...patch }] }).complete).toBe(false);
  });

  test("an undated direct appointment cannot reuse a former receipt after a return", () => {
    // The same holder can leave and return without a send to the intervening holder.
    const { attempt: first, read: firstRead } = delivery(late);
    const roster = [late.area];
    const log = { ...ledger, serviceRecipients: roster, attempts: [first] };
    const row = { ...seeing(late), ...firstRead, state: "held", otherHold: "queue" };
    const check = (current: object) =>
      run(log, {
        ...snapshot,
        serviceRecipients: roster,
        observations: [coordinatorWork, continued(lab), current],
      });
    expect(check(row).complete).toBe(false);
  });

  test("the returning direct holder must reconcile the former receipt and receive a new one", () => {
    const roster = [late.area];
    const old = delivery(late);
    const first = { ...old.attempt, service: { ...old.attempt.service, directSince: 20 } };
    const initial = { ...old.read.notice, directSince: 20 };
    const current = { ...late, directSince: 125 };
    const start = { ...seeing(late), directSince: 125, state: "held", otherHold: "queue" };
    const log = { ...ledger, serviceRecipients: roster, added: [current] };
    const input = (row: unknown) => ({
      ...snapshot,
      serviceRecipients: roster,
      observations: [coordinatorWork, continued(lab), row],
    });
    const oldOnly = { ...start, notice: initial, contacts: [first.id] };
    expect(run({ ...log, attempts: [first] }, input(oldOnly)).complete).toBe(false);
    const previous = {
      attempt: first.id,
      holder: late.holder,
      since: null,
      directSince: 20,
      endedAt: 120,
      outcome: "delivered",
      proof: "direct-transfer",
      notice: initial,
    };
    const second = {
      ...first,
      id: "direct-again",
      at: 130,
      service: { ...first.service, directSince: 125 },
    };
    const notice = { ...initial, directSince: 125, attempt: second.id, item: "new-item", at: 135 };
    const record = { ...log, attempts: [first, second] };
    const row = { ...start, contacts: [first.id, second.id], previous: [previous], notice };
    const ok = run(record, input(row));
    expect(ok.complete).toBe(true);
    expect(ok.rows).toContainEqual({ area: late.area, decision: "held", notice: "verified" });
    for (const delta of [
      { directSince: undefined },
      { directSince: 20 },
      { previous: undefined },
      { previous: [{ ...previous, directSince: 125 }] },
      { previous: [{ ...previous, endedAt: 126 }] },
      { notice: { ...notice, directSince: 20 } },
    ])
      expect(run(record, input({ ...row, ...delta })).complete).toBe(false);
    const early = { ...second, at: current.directSince };
    expect(run({ ...log, attempts: [first, early] }, input(row)).complete).toBe(false);
    const wrong = { ...second, service: { ...second.service, directSince: 20 } };
    expect(run({ ...log, attempts: [first, wrong] }, input(row)).complete).toBe(false);
  });

  test("a new tenure for the same holder cannot reuse the former service send", () => {
    const tenure = "1970-01-01T00:00:00.020Z";
    const log = { ...recorded, parked: [coordinator, { ...lab, since: tenure }] };
    const owners = { ...register, lab: { ...owner(2), since: tenure } };
    expect(run(log, facts({ ...observed, since: tenure }), owners).complete).toBe(false);
  });

  test("an unresolved service notice cannot trigger a start or a resend", () => {
    for (const [log, row] of [
      [serviceLedger, eligible(lab)],
      [sentOnce, missed],
      [recorded, { ...missed, ...read }],
      [recorded, { ...eligible(lab), ...read }],
      [recorded, { ...seeing(lab), ...read, state: "pending" }],
      [recorded, { ...seeing(lab), ...read, state: "active" }],
    ] as const) {
      const report = run({ ...log, serviceRecipients }, facts(row));
      expect(report.complete).toBe(false);
      expect(["review", "verify"]).toContain(report.rows[1]?.decision);
    }
  });

  test("a later work attempt cannot hide delayed delivery of a combined release", () => {
    const combined = { ...attempt, service: { ...attempt.service, mode: "combined" } };
    const followUp = { ...sentAgain, at: 117 };
    const log = { ...serviceLedger, attempts: [combined, followUp] };
    const work = { ...continued(lab), ...read, contacts: [attempt.id, followUp.id] };
    expect(run(log, facts(work)).complete).toBe(true);
    const delayed = { ...work, notice: { ...read.notice, at: 130 } };
    const result = run(log, facts(delayed));
    expect(result.complete).toBe(false);
    expect(result.rows[1]).toEqual({ area: lab.area, decision: "review", notice: "verified" });
  });

  test("a notice does not stand for work or invalidate prior independent work", () => {
    for (const row of [
      continued(lab),
      { ...seeing(lab), state: "exhausted" },
      { ...seeing(lab), state: "active" },
    ])
      expect(run(serviceLedger, facts(row)).complete).toBe(false);
    const row = { ...continued(lab), ...read };
    const observedLater = { ...row, notice: { ...read.notice, at: 145 } };
    const sentLater = { ...attempt, at: 142 };
    const log = { ...serviceLedger, attempts: [sentLater] };
    expect(run(log, facts(observedLater)).complete).toBe(true);
    const withWork = { ...sentLater, service: { ...attempt.service, mode: "combined" } };
    const combined = run({ ...log, attempts: [withWork] }, facts(observedLater));
    expect(combined.complete).toBe(false);
    expect(combined.rows[1]).toEqual({ area: lab.area, decision: "review", notice: "verified" });
    expect(run(recorded, facts({ ...row, first: undefined })).complete).toBe(false);
  });
});
