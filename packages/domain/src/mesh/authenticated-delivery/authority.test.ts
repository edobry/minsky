import { describe, expect, test } from "bun:test";
import { authorize, type Call, type Authority } from "./authority";
import {
  ATTEMPT,
  FROM,
  GENERATION,
  NOW,
  PROJECT,
  REQUEST,
  SINCE,
  TO,
  TURN,
  example,
  owner,
  register,
} from "./test-fixtures";
import { COUNTER } from "./types";

const original = example();
const { binding } = original;
const SEND: Call = { action: "send", threadId: FROM, turnId: TURN, requestId: REQUEST };
const read: Call = { ...SEND, action: "read", threadId: TO };
const check: Call = { ...SEND, action: "reconcile" };
const sendGrant = { action: "send", turnId: TURN, original };
const readGrant = { action: "read", binding };
const reconcileGrant = { action: "reconcile", binding, turnId: TURN };
const grants = [sendGrant, readGrant, reconcileGrant];

function view() {
  return {
    projectId: PROJECT,
    generation: GENERATION,
    revision: binding.revision,
    register: JSON.stringify(register()),
    tenures: { rules: 1, "tests-ci": 7 },
    grants,
  };
}
function control(current: unknown = view()): Authority {
  return {
    projectId: PROJECT,
    generation: GENERATION,
    sender: FROM,
    recipient: TO,
    maxOriginalBytes: new TextEncoder().encode(original.body).length,
    current: () => current,
  };
}

describe("independent delivery grants", () => {
  test("binds both current holder tenures and separates the three operations", () => {
    expect(authorize(control(), SEND, NOW)?.original).toEqual(original);
    expect(authorize(control(), read, NOW)?.binding).toEqual(binding);
    expect(authorize(control(), check, NOW)?.binding).toEqual(binding);
    const sendOnly = control({ ...view(), grants: [sendGrant] });
    expect(authorize(sendOnly, read, NOW)).toBeUndefined();
    expect(authorize(sendOnly, check, NOW)).toBeUndefined();
    expect(authorize(control({ ...view(), grants: [readGrant] }), SEND, NOW)).toBeUndefined();
    expect(authorize(control(), { ...read, threadId: FROM }, NOW)).toBeUndefined();
    expect(authorize(control(), { ...check, turnId: "another" }, NOW)).toBeUndefined();
  });

  test("refuses unknown, ambiguous, stale and pending ownership in either direction", () => {
    const next = { app: "codex", id: ATTEMPT };
    for (const rows of [
      {},
      { rules: owner(FROM) },
      { ...register(), other: owner(FROM) },
      { ...register(), rules: { ...owner(FROM), phase: "preparing", next } },
      { ...register(), rules: { ...owner(FROM), app: "claude" } },
      { ...register(), rules: owner(FROM, new Date(NOW - 1).toISOString()) },
      { ...register(), "tests-ci": owner(TO, new Date(NOW + 1).toISOString()) },
      { ...register(), "tests-ci": owner(TO, new Date(NOW - 1).toISOString()) },
      { ...register(), "tests-ci": owner(ATTEMPT, SINCE) },
      {
        ...register(),
        other: { ...owner(ATTEMPT), phase: "preparing", next: { ...next, id: TO } },
      },
    ]) {
      const source = control({ ...view(), register: JSON.stringify(rows) });
      for (const call of [SEND, read, check]) expect(authorize(source, call, NOW)).toBeUndefined();
    }
  });

  test("rejects another holder or nominee with the same UUID in a different case", () => {
    const sender = "a0101010-0000-4000-8000-000000000004";
    const alias = sender.toUpperCase();
    const address = { ...binding, sender: { ...binding.sender, holder: sender } };
    const permit = (rows: object) =>
      authorize(
        {
          ...control({
            ...view(),
            register: JSON.stringify({ ...register(), rules: owner(sender), ...rows }),
            grants: [{ ...readGrant, binding: address }],
          }),
          sender,
        },
        read,
        NOW
      );

    expect(permit({ other: owner(ATTEMPT) })?.binding).toEqual(address);
    expect(permit({ other: owner(alias) })).toBeUndefined();
    const next = { id: alias, app: "codex" };
    expect(permit({ other: { ...owner(ATTEMPT), phase: "preparing", next } })).toBeUndefined();
  });

  test("denies a worker, expired grant, wrong project, lost fence and ambiguous permission", () => {
    for (const state of [
      null,
      { ...view(), register: "broken" },
      { ...view(), generation: REQUEST },
      { ...view(), projectId: TO },
      { ...view(), revision: "new" },
      { ...view(), grants: [sendGrant, sendGrant] },
      { ...view(), grants: [{ ...sendGrant, senderVerified: true }] },
    ])
      expect(authorize(control(state), SEND, NOW)).toBeUndefined();
    for (const patch of [{ turnId: "other" }, { threadId: ATTEMPT }, { requestId: ATTEMPT }])
      expect(authorize(control(), { ...SEND, ...patch }, NOW)).toBeUndefined();
    for (const time of [Number.NaN, binding.expiresAtMs, NOW - 1]) {
      expect(authorize(control(), SEND, time)).toBeUndefined();
    }
    for (const patch of [
      { recipient: FROM },
      { sender: TO },
      { maxOriginalBytes: 0 },
      { maxOriginalBytes: control().maxOriginalBytes - 1 },
    ])
      expect(authorize({ ...control(), ...patch }, SEND, NOW)).toBeUndefined();
  });

  test("requires both independently sourced tenures even if the clock and holder repeat", () => {
    const after = { ...view(), tenures: { rules: 5, "tests-ci": 7 } };
    const renewed = { ...binding, sender: { ...binding.sender, tenure: 5 } };
    for (const tenures of [
      undefined,
      {},
      { rules: 1 },
      { "tests-ci": 7 },
      after.tenures,
      { rules: 1, "tests-ci": 8 },
      { rules: 1, "tests-ci": -2 },
    ]) {
      const state = control({ ...view(), tenures });
      for (const call of [SEND, read, check]) {
        expect(authorize(state, call, NOW)).toBeUndefined();
      }
    }
    const current = control({ ...after, grants: [{ ...readGrant, binding: renewed }] });
    expect(authorize(current, read, NOW)?.binding).toEqual(renewed);
  });

  test("requires an independent read grant for the exact reference before a compact send", () => {
    const compact = {
      ...sendGrant,
      original: { ...original, presentation: { kind: COUNTER, samples: [2, 2] } },
    };
    const permit = (extra: unknown[]) =>
      authorize(control({ ...view(), grants: [compact, ...extra] }), SEND, NOW);
    expect(permit([])).toBeUndefined();
    expect(permit([{ ...readGrant, binding: { ...binding, scope: "wrong" } }])).toBeUndefined();
    // Authority alone cannot attest the counter body. The encoder checks it before reservation.
    expect(permit([readGrant])?.binding).toEqual(binding);
  });
});
