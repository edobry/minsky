/**
 * Unit tests for frame normalization (mt#5501).
 *
 * The cases worth pinning are the ones where a plausible normalizer keys by the
 * provider's slot instead of the window, fills a missing observation time from
 * receipt time, or lets part of a malformed frame through.
 */
import { describe, expect, test } from "bun:test";
import { normalizeFrame } from "./normalize";
import {
  SECOND,
  T0,
  WEEK_MINUTES,
  claudeFrame,
  claudeFull,
  claudeReading,
  codexWeeklyOnly,
  itemAt,
  resetEvidence,
} from "./fixtures";
import type { AccountRef, ProviderFrame, RawReading } from "./types";

function accepted(frame: ProviderFrame) {
  const result = normalizeFrame(frame);
  if (result.kind !== "accepted") throw new Error(`expected accepted, got ${result.kind}`);
  return result.frame;
}

describe("normalizeFrame — Codex weekly-only", () => {
  test("keys both sources by duration, not slot, and yields no five-hour window", () => {
    const frame = accepted(codexWeeklyOnly());
    expect(frame.account).toEqual({ provider: "openai", accountRef: "acct-A" });
    expect(frame.observations).toHaveLength(2);
    for (const obs of frame.observations) {
      expect(obs.key).toEqual({
        provider: "openai",
        accountRef: "acct-A",
        limitId: "codex",
        scope: "none",
        durationMinutes: WEEK_MINUTES,
      });
      expect(obs.usedPercent).toBe(1);
    }
    expect(frame.observations.map((o) => o.source)).toEqual(["codex-native", "codex-cli"]);
    expect(frame.observations.map((o) => o.observedAt)).toEqual([T0, T0 + SECOND]);
    expect(frame.observations.some((o) => o.key.durationMinutes === 300)).toBe(false);
  });

  test("a slot-only reading with no stated window is rejected as unverified", () => {
    const base = codexWeeklyOnly();
    const slotOnly: RawReading = { ...itemAt(base.readings, 1), durationMinutes: null };
    const result = normalizeFrame({ ...base, readings: [itemAt(base.readings, 0), slotOnly] });
    expect(result).toEqual({
      kind: "rejected",
      reason: "unverified-window",
      account: { provider: "openai", accountRef: "acct-A" },
    });
  });
});

describe("normalizeFrame — Claude", () => {
  test("keeps the scoped Fable allowance distinct from weekly all and carries its share", () => {
    const frame = accepted(claudeFull());
    const byScope = new Map(
      frame.observations.map((o) => [`${o.key.scope}/${o.key.durationMinutes}`, o])
    );
    expect(byScope.get("all/300")?.usedPercent).toBe(46.8);
    expect(byScope.get(`all/${WEEK_MINUTES}`)?.usedPercent).toBe(46.9);
    expect(byScope.get(`model:fable/${WEEK_MINUTES}`)?.usedPercent).toBe(63.6);
    expect(byScope.get(`model:fable/${WEEK_MINUTES}`)?.share).toBe(0.5);
    expect(byScope.get(`all/${WEEK_MINUTES}`)?.share).toBeNull();
  });

  test("a missing observation time stays null rather than taking receipt time", () => {
    const frame = accepted(
      claudeFrame([claudeReading({ limit: "session", usedPercent: 46.8, observedAt: null })], T0)
    );
    const [only] = frame.observations;
    expect(only?.observedAt).toBeNull();
    expect(only?.receivedAt).toBe(T0);
  });
});

describe("normalizeFrame — identity", () => {
  test("anonymous and unbound frames are quarantined", () => {
    expect(normalizeFrame({ ...claudeFull(), account: { kind: "anonymous" } })).toEqual({
      kind: "quarantined",
      reason: "anonymous",
    });
    expect(normalizeFrame({ ...codexWeeklyOnly(), account: { kind: "unbound" } })).toEqual({
      kind: "quarantined",
      reason: "unbound",
    });
  });

  test("a blank account reference is treated as unbound", () => {
    expect(
      normalizeFrame({ ...claudeFull(), account: { kind: "bound", accountRef: " " } })
    ).toEqual({ kind: "quarantined", reason: "unbound" });
  });
});

describe("normalizeFrame — rejection is whole-frame", () => {
  const account: AccountRef = { provider: "anthropic", accountRef: "acct-A" };

  test("an incomplete frame is rejected as truncated", () => {
    expect(normalizeFrame({ ...claudeFull(), complete: false })).toEqual({
      kind: "rejected",
      reason: "truncated",
      account,
    });
  });

  test.each([
    ["usedPercent above 100", { usedPercent: 140 }],
    ["negative usedPercent", { usedPercent: -1 }],
    ["non-finite observedAt", { observedAt: Number.NaN }],
    ["empty scope", { scope: "" }],
    ["non-integer duration", { durationMinutes: 1.5 }],
    ["share outside (0, 1]", { share: 2 }],
  ])("one malformed reading (%s) rejects the whole frame", (_label, patch) => {
    const full = claudeFull();
    const readings: RawReading[] = [
      itemAt(full.readings, 0),
      { ...itemAt(full.readings, 1), ...patch },
      itemAt(full.readings, 2),
    ];
    expect(normalizeFrame({ ...full, readings })).toEqual({
      kind: "rejected",
      reason: "malformed-reading",
      account,
    });
  });

  test("two readings from one source for one key are ambiguous and rejected", () => {
    const full = claudeFull();
    expect(
      normalizeFrame({ ...full, readings: [itemAt(full.readings, 0), itemAt(full.readings, 0)] })
    ).toMatchObject({ kind: "rejected", reason: "duplicate-reading" });
  });

  test("reset evidence without a confirmation time is rejected", () => {
    const frame = claudeFrame([], T0, {
      resets: [{ limitId: "claude", scope: "all", durationMinutes: 300, confirmedAt: null }],
    });
    expect(normalizeFrame(frame)).toMatchObject({ kind: "rejected", reason: "malformed-reset" });
  });

  test("an offline frame carrying readings is rejected", () => {
    expect(normalizeFrame({ ...claudeFull(), status: "offline" })).toMatchObject({
      kind: "rejected",
      reason: "offline-with-readings",
    });
  });

  test("a non-finite receipt time is a malformed frame with no account attribution", () => {
    expect(normalizeFrame({ ...claudeFull(), receivedAt: Number.NaN })).toEqual({
      kind: "rejected",
      reason: "malformed-frame",
      account: null,
    });
  });

  // Untyped collectors can hand over values outside the declared unions; Object.assign
  // models that JS boundary without a cast.
  test.each([
    ["unknown provider", Object.assign({}, claudeFull(), { provider: "other" })],
    ["unknown status", Object.assign({}, claudeFull(), { status: "paused" })],
  ])("%s is a malformed frame with no account attribution", (_label, frame) => {
    expect(normalizeFrame(frame)).toEqual({
      kind: "rejected",
      reason: "malformed-frame",
      account: null,
    });
  });

  test.each([
    ["non-finite confirmation time", { confirmedAt: Number.POSITIVE_INFINITY }],
    ["zero duration", { durationMinutes: 0 }],
    ["empty limit", { limitId: "" }],
  ])("malformed reset evidence (%s) rejects the frame and its valid readings", (_label, patch) => {
    const frame = {
      ...claudeFull(),
      resets: [resetEvidence("weekly"), { ...resetEvidence("fable"), ...patch }],
    };
    expect(normalizeFrame(frame)).toEqual({ kind: "rejected", reason: "malformed-reset", account });
  });

  test("a frame that is both truncated and malformed reports truncation", () => {
    const full = claudeFull();
    const readings: RawReading[] = [{ ...itemAt(full.readings, 0), usedPercent: 400 }];
    expect(normalizeFrame({ ...full, readings, complete: false })).toEqual({
      kind: "rejected",
      reason: "truncated",
      account,
    });
  });
});
