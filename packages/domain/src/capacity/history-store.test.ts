import { describe, expect, test } from "bun:test";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import {
  deriveSessionRef,
  prepareConsumption,
  prepareQuota,
  type QuotaObservation,
} from "./history-store";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";

const key = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
const quota: QuotaObservation = {
  provider: "openai",
  accountRef: "11111111-1111-4111-8111-111111111111",
  sessionRef: "33333333-3333-4333-8333-333333333333",
  source: CODEX_SESSION_LOG_SOURCE,
  scope: "none",
  limitId: "codex",
  durationMinutes: 300,
  usedPercent: 0,
  observedAt: 100,
  resetAt: null,
  receivedAt: null,
  share: null,
  epoch: null,
};
const cost = { at: 100, tokens: 0, cost: 0.0000001, costComplete: false, tokensComplete: true };

describe("quota history", () => {
  test("retains earliest real receipt regardless of order", () => {
    const later = { ...quota, receivedAt: 300, epoch: null };
    const earlier = { ...quota, receivedAt: 200 };
    const rows = [quota, later, earlier];
    const result = prepareQuota(rows);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ ...quota, receivedAt: 200, epoch: null });
    expect(prepareQuota(rows.reverse())).toEqual(result);
  });
  test("rejects conflicting attribution only when the same session measurement is identifiable", () => {
    const conflict = { ...quota, accountRef: "22222222-2222-4222-8222-222222222222" };
    expect(() => prepareQuota([quota, conflict])).toThrow("Conflicting quota attribution");
    expect(
      prepareQuota([
        { ...quota, sessionRef: null },
        { ...conflict, sessionRef: null },
      ])
    ).toHaveLength(2);
  });
  test("separates independent sessions and changes in measurement", () => {
    const other = "44444444-4444-4444-8444-444444444444";
    expect(
      prepareQuota([
        quota,
        { ...quota, sessionRef: other },
        { ...quota, sessionRef: null },
        { ...quota, usedPercent: null },
        { ...quota, resetAt: 400 },
      ])
    ).toHaveLength(5);
    expect(() => deriveSessionRef("", key)).toThrow();
    expect(() => deriveSessionRef("session", new Uint8Array(1))).toThrow();
  });
  test("rejects private fields, inconsistent identities and invalid measurements without echo", () => {
    for (const patch of [
      { prompt: "secret" },
      { accountRef: "secret" },
      { accountRef: null },
      { sessionRef: "secret" },
      { sessionRef: deriveSessionRef("session", key) },
      { accountRef: `oa_${"a".repeat(32)}` },
      { provider: "anthropic" },
      { scope: "all" },
      { limitId: "secret" },
      { source: CLAUDE_USAGE_SOURCE },
      { durationMinutes: 0 },
      { usedPercent: 101 },
      { share: 0 },
      { observedAt: null },
      { receivedAt: Infinity },
      { resetAt: -1 },
      { epoch: -1 },
      { epoch: 1, resetAt: 90 },
      { epoch: 0 },
    ]) {
      expect(() => prepareQuota([{ ...quota, ...patch } as QuotaObservation])).toThrow(
        /^Invalid quota history$/
      );
    }
  });
});
describe("consumption history", () => {
  test("preserves partial totals and sub-microdollar distinctions", () => {
    expect(
      prepareConsumption([
        cost,
        cost,
        { ...cost, cost: 0.0000002 },
        { ...cost, tokensComplete: false },
      ])
    ).toHaveLength(3);
    expect(prepareConsumption([cost])[0]).toMatchObject(cost);
  });
  test("rejects attribution, quota or invalid totals", () => {
    for (const patch of [
      { accountRef: "secret" },
      { accountRef: null },
      { usedPercent: 10 },
      { tokens: -1 },
      { cost: NaN },
      { at: 0.5 },
      { tokensComplete: 0 },
    ]) {
      expect(() => prepareConsumption([{ ...cost, ...patch } as typeof cost])).toThrow(
        /^Invalid consumption history$/
      );
    }
  });
});

describe("quota history — plan evidence (mt#5623)", () => {
  test("plan is not part of the event identity and fills a gap regardless of order", () => {
    const withPlan = { ...quota, planType: "pro" as const };
    const rows = [quota, withPlan];
    const result = prepareQuota(rows);
    expect(result).toHaveLength(1);
    expect(result[0]?.planType).toBe("pro");
    expect(prepareQuota(rows.reverse())).toEqual(result);
    expect(prepareQuota([quota])[0]?.id).toBe(prepareQuota([withPlan])[0]?.id as string);
  });

  test("contradicting plans on one measurement become unknown in every order", () => {
    const a = { ...quota, planType: "plus" as const };
    const b = { ...quota, planType: "pro" as const };
    for (const order of [
      [a, b],
      [b, a],
      [a, b, a],
      [b, a, b],
    ]) {
      expect(prepareQuota(order)[0]?.planType).toBeNull();
    }
  });

  test("rows without plan evidence still validate and an invalid plan is refused", () => {
    expect(() => prepareQuota([quota])).not.toThrow();
    expect(() => prepareQuota([{ ...quota, planType: null }])).not.toThrow();
    expect(() =>
      prepareQuota([{ ...quota, planType: "free text" } as unknown as QuotaObservation])
    ).toThrow("Invalid quota history");
  });
});
