import { expect, test } from "bun:test";
import { reconcileUses, type ExemptUse, type MeterCharge } from "./fleet-ledger";
import type { WorkOffer } from "./chat-priorities";

const resetAt = Date.UTC(2027, 0, 1);
const work: WorkOffer = {
  app: "codex",
  area: "build",
  conversation: "eec83086-ea31-46fe-bf37-c631fc98c297",
  projectId: "a732958b-cb9c-49cf-a491-ad11d0b32b12",
  binding: { kind: "direct", reference: "verified-assignment" },
  eligibility: "eligible",
  scope: "bounded-build",
};
const charge: MeterCharge = { useId: "run", reserved: 5, metered: 2, work };
const charged: ExemptUse = { kind: "charge", useId: "run", work };
const future: ExemptUse = {
  kind: "additional",
  useId: "future",
  work,
  points: { lower: 3, value: 5, upper: 6 },
};
function ledger(charges: readonly MeterCharge[] | null, exemptions: readonly ExemptUse[] | null) {
  return reconcileUses({ resetAt, charges, exemptions }, (item) => item === work);
}

test("a matching use ID does not attest an exempt assignment", () => {
  for (const entry of [
    { useId: "run", reserved: 5, metered: 2 },
    { ...charge, work: { ...work, scope: "different" } },
    { ...charge, work: { ...work, binding: { ...work.binding, reference: "previous" } } },
  ]) {
    expect(ledger([entry], [charged])).toMatchObject({ committedPoints: 3, exempt: null });
  }
});

test("the remaining reservation and additional exempt demand are charged once per use", () => {
  const read = ledger(
    [charge, { ...charge }, { useId: "unmapped", reserved: 2, metered: 1 }],
    [charged, future, { ...future }]
  );
  expect(read).toEqual({
    committedPoints: 4,
    commitments: [
      { id: "run", resetAt, reserved: 5, metered: 2, includedInExempt: 3 },
      { id: "unmapped", resetAt, reserved: 2, metered: 1, includedInExempt: 0 },
    ],
    coveredUses: [
      { useId: "run", points: 3, reflectedIn: "commitment" },
      { useId: "unmapped", points: 1, reflectedIn: "commitment" },
    ],
    exempt: { lower: 6, value: 8, upper: 9 },
    uses: [
      { useId: "run", points: 3, reflectedIn: "commitment" },
      { useId: "future", points: 6, reflectedIn: "neither" },
    ],
  });
});

test("unknown coverage, a genuine empty census and disputed balances stay distinct", () => {
  expect(ledger(null, [])).toBeNull();
  expect(ledger([], null)).toMatchObject({ committedPoints: 0, exempt: null, uses: null });
  expect(ledger([], [])).toMatchObject({
    committedPoints: 0,
    exempt: { lower: 0, value: 0, upper: 0 },
    uses: [],
  });
  for (const invalid of [
    { ...charge, metered: 1 },
    { ...charge, useId: " " },
    { ...charge, useId: "other", reserved: -1 },
    { ...charge, useId: "other", metered: NaN },
    { ...charge, useId: "other", reserved: Infinity },
  ])
    expect(ledger([charge, invalid], [])).toBeNull();
  expect(
    ledger(
      [
        { ...charge, reserved: Number.MAX_VALUE },
        { ...charge, reserved: Number.MAX_VALUE, useId: "other" },
      ],
      []
    )
  ).toBeNull();
});

test("a disputed exemption cannot erase physical commitments or imply zero exempt use", () => {
  for (const exemptions of [
    [charged, { ...future, useId: "run" }],
    [future, { ...future, points: { lower: 3, value: 4, upper: 6 } }],
    [{ ...future, points: { lower: 0, value: 9, upper: 8 } }],
    [{ ...future, points: { lower: 0, value: 8, upper: Infinity } }],
    [{ ...charged, work: { ...work, scope: "another" } }],
    [{ ...charged, useId: "missing" }],
    [{ ...future, useId: "run" }],
  ])
    expect(ledger([charge], exemptions)).toMatchObject({
      committedPoints: 3,
      exempt: null,
      uses: null,
    });
});

test("the same use incurs independent costs and overage never creates a credit", () => {
  const short = ledger([{ ...charge, metered: 7 }], [charged]);
  const week = ledger([charge], [charged]);
  expect(short).toMatchObject({
    commitments: [{ metered: 7, reserved: 5, includedInExempt: 0 }],
    committedPoints: 0,
    exempt: { lower: 0, value: 0, upper: 0 },
    uses: [{ useId: "run", points: 5, reflectedIn: "meter" }],
  });
  expect(week).toMatchObject({ committedPoints: 3, exempt: { lower: 3, value: 3, upper: 3 } });
});
