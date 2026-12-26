import { describe, expect, test } from "bun:test";
import type { ResetNoticeState } from "./codex-reset-notice";
import { currentResetOffer, buildResetMeter } from "./reset-trigger";

const minute = 60_000;
const now = Date.parse("2026-12-26T01:08:00Z");
const deadline = now + 6 * minute;
const post = {
  id: "27",
  kind: "promise",
  sourceUrl: "https://x.com/thsottiaux/status/27",
  announcedAt: now - 2 * minute,
  firstSeenAt: now - minute,
  updatedAt: now - minute,
  status: "scheduled",
  deadline,
  zone: "PT",
  supersededBy: null,
} as const;
const active: ResetNoticeState = {
  source: "codex-resets.com",
  scope: "public-codex",
  confidence: "single-source",
  corroboratedUntil: now + minute,
  corroboration: "agreed",
  health: "ok",
  reason: null,
  cursor: now - 20_000,
  lastSuccessAt: now,
  checkedAt: now,
  nextCheckAt: now + minute,
  notice: post,
  archive: [],
  failures: 0,
};
const row = {
  planType: "promax",
  observedAt: now,
  receivedAt: now,
  durationMinutes: 10080,
  scope: "none",
  limitId: "codex",
  usedPercent: 34,
  resetAt: deadline + minute,
};
const tier = "promax";
const proof = {
  direct: [row],
  matched: true,
  plan: tier,
  localPlan: tier,
  availableResetCredits: 0,
};

describe("current public evidence", () => {
  test("keeps a verified promise and bounds its authority by both caches and the deadline", () => {
    const offer = currentResetOffer(active, now);
    expect(offer).toEqual({
      id: post.id,
      sourceUrl: post.sourceUrl,
      announcedAt: post.announcedAt,
      deadline,
      checkedAt: now,
      status: post.status,
      verifiedUntil: now + minute,
      forecast: null,
    });
    const almostOver = {
      ...active,
      notice: { ...post, announcedAt: now - 6 * minute },
      cursor: now - 5 * minute + 20,
      corroboratedUntil: deadline,
    };
    expect(currentResetOffer(almostOver, now)?.verifiedUntil).toBe(now + 20);
    expect(
      currentResetOffer({ ...active, notice: { ...post, deadline: now + 50 } }, now)?.verifiedUntil
    ).toBe(now + 50);
  });

  test("unverified, revoked and future reports cannot open the budget", () => {
    const uncertain: Partial<ResetNoticeState>[] = [
      { corroboration: "unavailable" },
      { cursor: now + 1 },
      { checkedAt: now + 1 },
      { cursor: null },
      { corroboratedUntil: now },
      { health: "conflict" },
      { health: "error" },
      { failures: 1 },
      { lastSuccessAt: now - minute },
      { cursor: now - 3 * minute },
      { notice: { ...post, status: "cancelled" } },
      { notice: { ...post, status: "confirmed" } },
      { notice: { ...post, supersededBy: "28" } },
      { notice: { ...post, disputedAt: now } },
    ];
    for (const patch of uncertain)
      expect(currentResetOffer({ ...active, ...patch }, now)?.verifiedUntil ?? null).toBeNull();
    expect(currentResetOffer(null, now)).toBeNull();
    expect(currentResetOffer({ ...active, notice: null }, now)).toBeNull();
    expect(
      currentResetOffer({ ...active, notice: { ...post, status: "cancelled" } }, now)?.status
    ).toBe("cancelled");
  });
});

describe("comparing the signed-in and passive reports", () => {
  test("takes one complete latest passive set, never an older short window", () => {
    const old = { ...row, durationMinutes: 300, observedAt: now - minute };
    const snapshot = buildResetMeter(proof, [old, row, { ...row, limitId: "other" }], now);
    expect(snapshot).toEqual({ ...proof, passive: [row] });
    expect(buildResetMeter(proof, [row, { ...old, observedAt: now }], now)?.passive).toEqual([
      row,
      { ...old, observedAt: now },
    ]);
  });

  test("rejects ambiguous instants, missing evidence and unverified account identity", () => {
    for (const history of [
      null,
      [],
      [row, row],
      [{ ...row, planType: "plus" }],
      [{ ...row, planType: null }],
      [{ ...row, planType: undefined }],
      [{ ...row, observedAt: now + 1 }],
      [{ ...row, receivedAt: now + 1 }],
    ])
      expect(buildResetMeter(proof, history, now)).toBeNull();
    expect(buildResetMeter({ ...proof, matched: false }, [row], now)).toBeNull();
    expect(buildResetMeter({ ...proof, localPlan: "plus" }, [row], now)).toBeNull();
  });
});

test("a lower sample cannot reopen a full shared window with the same renewal", () => {
  const exhausted = {
    ...row,
    usedPercent: 100,
    observedAt: now - minute,
    receivedAt: now - minute,
  };
  expect(buildResetMeter(proof, [exhausted, row], now)).toBeNull();
  expect(
    buildResetMeter(proof, [{ ...exhausted, resetAt: row.resetAt + 1000 }, row], now)
  ).toBeNull();
  expect(
    buildResetMeter(proof, [{ ...exhausted, resetAt: row.resetAt + 2 * minute }, row], now)?.passive
  ).toEqual([row]);
});
