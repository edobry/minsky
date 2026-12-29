import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { noticeOutbox } from "./notice-outbox";
import { recipientJournal } from "./pace-recipient-journal";

const countChangesSql = "SELECT total_changes() AS n";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const origin = {
  reference: id(1),
  scope: "host",
  reason: "recovery",
  operation: "pickup",
  at: Date.UTC(2026, 11, 29, 3, 23),
};
const release = {
  kind: "release" as const,
  reference: id(2),
  at: origin.at + 60_000,
  expiresAt: origin.at + 180_000,
  hold: origin,
};

function target(index: number) {
  const conversation = id(index + 10);
  return {
    conversation,
    appointment: {
      revision: `revision-${index}`,
      recipient: {
        area: `area-${index}`,
        app: "codex",
        holder: conversation,
        chat: `Original ${index}`,
        since: new Date(origin.at - 1_000).toISOString(),
        tenure: 1,
      },
    },
  };
}
const original = Array.from({ length: 6 }, (_, i) => target(i));

test("the original six survive reopening before release and the issued six keep their IDs after a second restart", () => {
  let serial = 100;
  let copy: Uint8Array;
  {
    using db = new Database(":memory:");
    noticeOutbox(db);
    const journal = recipientJournal(db, () => id(serial++));
    journal.hold(origin, original);
    copy = db.serialize();
  }
  const first = (() => {
    using db = Database.deserialize(copy);
    const journal = recipientJournal(db, () => id(serial++));
    expect(() => journal.hold(origin, original.slice(0, 4))).toThrow();
    const duties = journal.release(release);
    expect(duties.map((d) => d.conversation)).toEqual(original.map((t) => t.conversation));
    expect(duties.every((d) => d.intent.hold.reason === origin.reason)).toBe(true);
    copy = db.serialize();
    return duties;
  })();
  using reopened = Database.deserialize(copy);
  const journal = recipientJournal(reopened, () => id(serial++));
  const changes = () => reopened.query(countChangesSql).get();
  const before = changes();
  expect(journal.release(release)).toEqual(first);
  expect(changes()).toEqual(before);
  expect(serial).toBe(106);
  expect(() => journal.release({ ...release, expiresAt: release.expiresAt + 1 })).toThrow();
  expect(() => journal.release({ ...release, hold: { ...origin, at: origin.at - 1 } })).toThrow();
});

test("one invalid request ID rolls back the complete group and a missing appointment remains visible", () => {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const broken = recipientJournal(db, () => id(88));
  const unpinned = { conversation: id(77), appointment: null };
  broken.hold(origin, [target(0), unpinned]);
  expect(() => broken.release(release)).toThrow();
  let serial = 88;
  const restored = recipientJournal(db, () => id(serial++));
  const duties = restored.release(release);
  expect(duties.map((d) => d.requestId)).toEqual([id(88), id(89)]);
  expect(duties[1]).toMatchObject(unpinned);
});

test("an unrelated or invalid hold cannot supply a recipient", () => {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const journal = recipientJournal(db, () => id(75));
  expect(() => journal.release(release)).toThrow();
  expect(() => journal.hold(origin, [target(0), target(0)])).toThrow();
  expect(() =>
    journal.hold(origin, [{ ...target(0), appointment: target(1).appointment }])
  ).toThrow();
  expect(() => journal.hold(origin, [])).toThrow();
  journal.hold(origin, [target(0)]);
  expect(() =>
    journal.release({ ...release, hold: { ...origin, operation: "testing" } })
  ).toThrow();
  expect(() => journal.release({ ...release, at: origin.at })).toThrow();
});

const window = {
  program: "antigravity" as const,
  subject: id(41),
  limitId: "antigravity",
  scope: "gemini",
  durationMinutes: 300,
  resetAt: origin.at + 5 * 3_600_000,
};
const guidance = {
  kind: "guidance" as const,
  reference: id(25),
  at: release.at,
  expiresAt: release.expiresAt,
  operation: "worker-advice",
  scope: "subscription",
  window,
  decisionRevision: 3,
};
const audience = {
  now: guidance.at + 5,
  intent: guidance,
  evidence: {
    window,
    changeReference: guidance.reference,
    observedAt: guidance.at,
    confirmed: true,
    expiresAt: guidance.at + 500,
    eligibility: "included" as const,
  },
};
function candidate(index: number) {
  return {
    ...target(index),
    active: true,
    holds: [],
    cost: "included" as const,
    window,
    workload: "eligible" as const,
    revision: 3,
  };
}

test("persist each eligible conversation once, including late arrivals after restart", () => {
  let serial = 130;
  let copy: Uint8Array;
  const one = candidate(1);
  const two = candidate(2);
  const paid = { ...candidate(3), cost: "paid" as const };
  {
    using db = new Database(":memory:");
    noticeOutbox(db);
    const journal = recipientJournal(db, () => id(serial++));
    const first = journal.guidance({
      ...audience,
      candidates: [one, { ...two, holds: ["manual"] }, paid],
    });
    expect(first.entries.map((e) => e.disposition)).toEqual(["advise", "held", "billing"]);
    expect(first.duties.map((d) => d.requestId)).toEqual([id(130)]);
    copy = db.serialize();
  }
  using db = Database.deserialize(copy);
  const journal = recipientJournal(db, () => id(serial++));
  const next = { ...audience, now: audience.now + 1, candidates: [one, two, paid, candidate(4)] };
  const current = journal.guidance(next);
  expect(current.duties.map((d) => d.requestId)).toEqual([id(130), id(131), id(132)]);
  const before = db.query(countChangesSql).get();
  expect(journal.guidance({ ...next, candidates: [...next.candidates].reverse() })).toEqual(
    current
  );
  expect(db.query(countChangesSql).get()).toEqual(before);
  expect(() => journal.guidance({ ...next, candidates: [one, one] })).toThrow();
  expect(() =>
    journal.guidance({ ...next, intent: { ...guidance, decisionRevision: 4 } })
  ).toThrow();
  expect(serial).toBe(133);
  const fewer = journal.guidance({ ...next, candidates: [one] });
  expect(fewer.duties).toEqual(current.duties);
  expect(fewer.entries.map((e) => e.disposition)).toEqual(["advise", "absent", "absent", "absent"]);
});

test("reopening a waiting decision cannot retarget an area or reappoint a conversation", () => {
  const one = candidate(1);
  let copy: Uint8Array;
  {
    using db = new Database(":memory:");
    noticeOutbox(db);
    const journal = recipientJournal(db, () => id(160));
    journal.guidance({ ...audience, candidates: [one] });
    copy = db.serialize();
  }
  using db = Database.deserialize(copy);
  const journal = recipientJournal(db, () => {
    throw new Error("must not retarget");
  });
  const next = candidate(5);
  next.appointment.recipient.area = one.appointment.recipient.area;
  const updated = journal.guidance({ ...audience, candidates: [next] });
  expect(updated.entries.map((e) => e.disposition)).toEqual(["absent", "transfer"]);
  expect(updated.duties).toEqual([
    {
      conversation: one.conversation,
      appointment: one.appointment,
      intent: guidance,
      requestId: id(160),
    },
  ]);
  const changed = candidate(1);
  changed.appointment.recipient.tenure++;
  const restored = journal.guidance({ ...audience, candidates: [changed] });
  expect(restored.entries[0]?.disposition).toBe("transfer");
  expect(restored.duties).toEqual(updated.duties);
});

test("late Desktop arrivals can be UUIDv7 while request IDs remain UUIDv4", () => {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const late = candidate(7);
  late.conversation = "01999999-1234-7abc-8000-000000000017";
  late.appointment.recipient.holder = late.conversation;
  const journal = recipientJournal(db, () => id(904));
  const target = { conversation: late.conversation, appointment: late.appointment };
  expect(() => journal.hold(origin, [target])).not.toThrow();
  expect(journal.release(release)[0]?.conversation).toBe(late.conversation);
  const active = recipientJournal(db, () => id(905)).guidance({ ...audience, candidates: [late] });
  expect(active.duties.map((d) => d.conversation)).toEqual([late.conversation]);
  expect(() =>
    recipientJournal(db, () => late.conversation).guidance({
      ...audience,
      intent: { ...guidance, reference: id(906) },
      evidence: { ...audience.evidence, changeReference: id(906) },
      candidates: [late],
    })
  ).toThrow();
});

test("two transfers and a restart cannot leave the original area open to a third holder", () => {
  const first = candidate(1);
  const second = candidate(2);
  const third = candidate(3);
  const area = first.appointment.recipient.area;
  second.appointment.recipient.area = area;
  third.appointment.recipient.area = area;
  let serial = 400;
  let copy: Uint8Array;
  {
    using db = new Database(":memory:");
    noticeOutbox(db);
    const journal = recipientJournal(db, () => id(serial++));
    journal.guidance({ ...audience, candidates: [first] });
    journal.guidance({ ...audience, candidates: [second] });
    const reappointed = candidate(1);
    reappointed.appointment.recipient.tenure++;
    journal.guidance({ ...audience, candidates: [reappointed] });
    copy = db.serialize();
  }
  using db = Database.deserialize(copy);
  const journal = recipientJournal(db, () => id(serial++));
  const after = journal.guidance({ ...audience, candidates: [third] });
  expect(after.entries.map((e) => e.disposition)).toEqual(["transfer", "transfer", "transfer"]);
  expect(after.duties.map((d) => d.conversation)).toEqual([first.conversation]);
  expect(serial).toBe(401);
  // A different authorized decision is a separate obligation for the registered successor.
  const fresh = { ...guidance, reference: id(450), decisionRevision: 4 };
  const later = journal.guidance({
    ...audience,
    intent: fresh,
    evidence: { ...audience.evidence, changeReference: fresh.reference },
    candidates: [{ ...third, revision: 4 }],
  });
  expect(later.duties.map((d) => d.conversation)).toEqual([third.conversation]);
});

test("a verified late hold adds one release after restart without shrinking the original roster", () => {
  let serial = 500;
  using db = new Database(":memory:");
  noticeOutbox(db);
  const initial = recipientJournal(db, () => id(serial++));
  initial.hold(origin, original);
  const first = initial.release(release);
  const additional = { evidenceId: id(630), hold: origin, target: target(6) };
  using copy = Database.deserialize(db.serialize());
  const journal = recipientJournal(copy, () => id(serial++), { additions: () => [additional] });
  const all = journal.release(release);
  expect(all).toHaveLength(7);
  expect(all.slice(0, 6)).toEqual(first);
  expect(all[6]).toMatchObject({ ...target(6), requestId: id(506) });
  const count = copy.query(countChangesSql).get();
  expect(journal.release(release)).toEqual(all);
  expect(copy.query(countChangesSql).get()).toEqual(count);
  for (const bad of [
    { ...additional, hold: { ...origin, scope: "other" } },
    { ...additional, target: target(7) },
    {
      ...additional,
      evidenceId: id(631),
      target: {
        ...target(8),
        appointment: {
          ...target(8).appointment,
          recipient: {
            ...target(8).appointment.recipient,
            area: target(0).appointment.recipient.area,
          },
        },
      },
    },
  ]) {
    expect(() =>
      recipientJournal(copy, () => id(serial++), { additions: () => [bad] }).release(release)
    ).toThrow();
  }
  using reopened = Database.deserialize(copy.serialize());
  expect(recipientJournal(reopened, () => id(serial++)).release(release)).toEqual(all);
  expect(serial).toBe(507);
});

test("a verified successor needs a fresh release and separate settlement of the exact original", () => {
  let serial = 600;
  using db = new Database(":memory:");
  noticeOutbox(db);
  const first = recipientJournal(db, () => id(serial++));
  first.hold(origin, [target(0), target(1)]);
  const [prior, other] = first.release(release);
  if (!prior || !prior.appointment) throw new Error("missing prior");
  const next = { ...release, reference: id(701), at: release.at + 5_000 };
  const successor = target(7);
  successor.appointment.recipient.area = prior.appointment.recipient.area;
  successor.appointment.recipient.tenure = 2;
  successor.appointment.recipient.since = new Date(release.at + 1_000).toISOString();
  const proof = {
    prior,
    intent: next,
    successor,
    evidenceId: id(702),
    resolution: "never-submitted" as const,
  };
  expect(() => first.release(next)).toThrow();
  for (const invalid of [
    { ...proof, resolution: "uncertain" as const },
    { ...proof, prior: { ...prior, requestId: id(900) } },
    { ...proof, successor: target(8) },
    { ...proof, intent: release },
  ]) {
    expect(() =>
      recipientJournal(db, () => id(serial++), { transfer: () => invalid }).release(next)
    ).toThrow();
  }
  const authorized = recipientJournal(db, () => id(serial++), { transfer: () => proof });
  const replacement = authorized.release(next);
  expect(replacement).toEqual([{ ...successor, requestId: id(602), intent: next }]);
  using copy = Database.deserialize(db.serialize());
  const reopened = recipientJournal(copy, () => id(serial++));
  if (!replacement[0] || !other) throw new Error("missing expected release recipient");
  expect(reopened.release(release)).toEqual([replacement[0], other]);
  expect(reopened.release(next)).toEqual(replacement);
  expect(reopened.history(origin)).toEqual([proof]);
  expect(serial).toBe(603);
});
