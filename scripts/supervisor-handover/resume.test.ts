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
