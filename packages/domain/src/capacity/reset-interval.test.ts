import { describe, expect, test } from "bun:test";
import { LAST_READING_MAX_AGE_MS } from "@minsky/shared/constants";
import { matchResetInterval, type ResetFrame } from "./reset-interval";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

const ACCOUNT = "test-account";
const ANNOUNCED = Date.parse("2026-12-25T19:39:35Z");
const DEADLINE = Date.parse("2026-12-25T21:00:00Z");
const AFTER = Date.parse("2026-12-25T22:49:03Z");
const BY = Date.parse("2026-12-25T22:49:10.875Z");
const CONFIRMED = BY + 15_000;
const CUTOFF = CONFIRMED + 1_000;

// Dec 25 observation times and new expiry. The account, plan, old expiry, stable credit
// inventory and follow-up are synthetic. No public confirmation enters the calculation.
const old: ResetFrame = {
  accountRef: ACCOUNT,
  limitId: "codex",
  scope: "none",
  plan: "promax",
  durationMinutes: WEEK_MINUTES,
  observedAt: AFTER,
  receivedAt: AFTER,
  usedPercent: 73,
  resetAt: Date.parse("2026-12-29T02:00:00Z"),
  availableResetCredits: 1,
};
const first = {
  ...old,
  observedAt: BY,
  receivedAt: BY,
  usedPercent: 0,
  resetAt: 1_798_843_727_000,
};
const second = { ...first, observedAt: CONFIRMED, receivedAt: CONFIRMED, usedPercent: 1 };
const observed = {
  status: "observed" as const,
  after: AFTER,
  by: BY,
  earlyMs: 6_543_000,
  lateMs: 6_550_875,
};

function read(rows: readonly ResetFrame[], now = CUTOFF) {
  return matchResetInterval(rows, ACCOUNT, ANNOUNCED, DEADLINE, now);
}

describe("matchResetInterval", () => {
  test("brackets the account change with the last old and first new observation", () => {
    const earlier = { ...old, observedAt: AFTER - 1_000, usedPercent: 72 };

    expect(read([earlier, old, first, second])).toEqual(observed);
  });

  test("keeps signed offsets when the reset is early or straddles a deadline", () => {
    const rows = [old, first, second];
    const compare = (target: number) =>
      matchResetInterval(rows, ACCOUNT, ANNOUNCED, target, CUTOFF);

    expect(compare(CONFIRMED)).toEqual({ ...observed, earlyMs: -22_875, lateMs: -15_000 });
    expect(compare(BY - 1)).toEqual({ ...observed, earlyMs: -7_874, lateMs: 1 });
  });

  test("uses receipt time as a cutoff even when old readings arrive out of order", () => {
    const delayed = { ...old, receivedAt: BY + 1 };
    const rows = Object.freeze([second, delayed, first]);

    expect(read(rows, BY).status).toBe("unknown");
    expect(read(rows, CONFIRMED - 1).status).toBe("candidate");
    expect(read(rows, CONFIRMED)).toEqual(observed);
  });

  test("does not count a redelivery as a second observation", () => {
    const duplicate = { ...first, receivedAt: CONFIRMED };

    expect(read([old, first, duplicate]).status).toBe("candidate");
    expect(read([old, first, duplicate, second])).toEqual(observed);
  });

  test("rejects conflicting ties once received, regardless of input order", () => {
    const correction = { ...first, usedPercent: 73, receivedAt: CUTOFF };
    const rows = [old, first, second, correction];

    expect(read(rows, CUTOFF - 1)).toEqual(observed);
    expect(read(rows).status).toBe("conflict");
    expect(read(rows.toReversed()).status).toBe("conflict");
  });

  test("keeps other accounts and other durations out of both sides of the pair", () => {
    const other = { ...old, accountRef: "another" };
    const short = { ...old, durationMinutes: 300 };

    expect(read([other, short, first, second]).status).toBe("unknown");
    expect(read([old, { ...first, accountRef: other.accountRef }, second]).status).toBe(
      "candidate"
    );
    expect(read([old, first, short, second, other])).toEqual(observed);
  });

  test("requires a bound account without exposing the reference on refusal", () => {
    const anonymous = [old, first, second].map((row) => ({ ...row, accountRef: "" }));
    const result = matchResetInterval(anonymous, "", ANNOUNCED, DEADLINE, CUTOFF);

    expect(result.status).toBe("unknown");
    expect(JSON.stringify(read([old, first]))).not.toContain(ACCOUNT);
  });

  test("never borrows an earlier baseline or an earlier refill for a later promise", () => {
    const rows = [old, first, second];

    expect(matchResetInterval(rows, ACCOUNT, AFTER + 1, CUTOFF, CUTOFF).status).toBe("unknown");
    expect(matchResetInterval(rows, ACCOUNT, BY + 1, CUTOFF, CUTOFF).status).toBe("unknown");
  });

  test("distinguishes waiting on a known old week from a missing or overdue observation", () => {
    const baseline = { ...old, observedAt: DEADLINE - 1, receivedAt: DEADLINE - 1 };

    expect(read([], DEADLINE).status).toBe("unknown");
    expect(read([baseline], DEADLINE - 1).status).toBe("pending");
    expect(read([baseline], CUTOFF).status).toBe("unknown");
  });

  test("rejects two agreeing expiry times beyond a possible new weekly window", () => {
    const resetAt = BY + WEEK_MINUTES * 60_000 + SAME_RENEWAL_MS + 1;
    // Both values are present. A physically impossible horizon is conflicting evidence.
    expect(read([old, { ...first, resetAt }, { ...second, resetAt }]).status).toBe("conflict");
  });

  test("does not promote a meter correction or horizon change alone", () => {
    const unchanged = { ...first, resetAt: old.resetAt };
    const shifted = { ...first, usedPercent: old.usedPercent };

    expect(read([old, unchanged, { ...second, resetAt: old.resetAt }]).status).toBe("candidate");
    expect(read([old, shifted, { ...second, usedPercent: old.usedPercent }]).status).toBe(
      "candidate"
    );
    expect(read([old, { ...first, usedPercent: 12 }, { ...second, usedPercent: 13 }]).status).toBe(
      "candidate"
    );
  });

  test("accepts a low first reading with coherent subsequent use in the same new week", () => {
    expect(read([old, { ...first, usedPercent: 1 }, { ...second, usedPercent: 2 }])).toEqual(
      observed
    );
  });

  test("recognizes a naturally due refill including the meter's renewal tolerance", () => {
    for (const resetAt of [BY - 1, BY, BY + SAME_RENEWAL_MS]) {
      expect(read([{ ...old, resetAt }, first, second]).status).toBe("natural");
    }
  });

  test("retains possible manual use or a banked credit as separate evidence", () => {
    for (const availableResetCredits of [0, 2]) {
      const changed = { ...first, availableResetCredits };
      expect(read([old, changed, second]).status).toBe("credit");
      expect(read([old, first, { ...second, availableResetCredits }]).status).toBe("credit");
    }
  });

  test("does not bridge a plan change or a change back", () => {
    const changed = { ...first, plan: "pro" };

    expect(read([old, changed, second]).status).toBe("conflict");
    expect(read([old, first, { ...second, plan: changed.plan }]).status).toBe("conflict");
  });

  test("rejects a future observation, a stale receipt and a late confirmation", () => {
    const late = CONFIRMED + LAST_READING_MAX_AGE_MS;

    expect(read([old, { ...first, receivedAt: BY - 1 }, second]).status).toBe("conflict");
    expect(read([old, first, { ...second, receivedAt: late + 1 }], late + 1).status).toBe(
      "unknown"
    );
    expect(read([old, first, { ...second, observedAt: late, receivedAt: late }], late).status).toBe(
      "candidate"
    );
  });

  test("rejects inconsistent horizons and a return to the old period", () => {
    const different = { ...second, resetAt: first.resetAt + SAME_RENEWAL_MS + 1 };

    expect(read([old, first, different]).status).toBe("conflict");
    expect(read([old, first, { ...second, resetAt: old.resetAt }]).status).toBe("conflict");
    expect(read([old, first, { ...second, usedPercent: old.usedPercent }]).status).toBe("conflict");
  });

  test("requires the same verified shared Codex series for all three readings", () => {
    for (const other of [
      { limitId: "review" },
      { scope: "model-only" },
      { limitId: "" },
      { scope: "" },
    ]) {
      const high = { ...old, ...other };
      const low = { ...first, ...other };
      const next = { ...second, ...other };
      expect(read([high, first, second]).status).toBe("unknown");
      expect(read([old, low, next]).status).toBe("unknown");
      expect(read([old, first, next]).status).toBe("candidate");
      expect(read([high, low, next]).status).toBe("unknown");
      expect(read([old, high, first, second, next])).toEqual(observed);
    }
  });

  test("checks new evidence through the receipt cutoff after the confirming reading", () => {
    const later = { ...second, observedAt: CUTOFF, receivedAt: CUTOFF };
    const reverted = { ...later, resetAt: old.resetAt, usedPercent: old.usedPercent };
    expect(read([old, first, second, reverted]).status).toBe("conflict");
    expect(read([reverted, second, first, old], CONFIRMED)).toEqual(observed);
    expect(read([old, first, second, { ...later, plan: "plus" }]).status).toBe("conflict");
    expect(read([old, first, second, { ...later, availableResetCredits: 2 }]).status).toBe(
      "credit"
    );
    expect(read([old, first, second, { ...later, usedPercent: 0 }]).status).toBe("conflict");
    expect(read([old, first, second, { ...reverted, usedPercent: null }]).status).toBe("conflict");
    expect(read([old, first, second, { ...later, usedPercent: 74 }])).toEqual(observed);
    expect(read([old, first, second, later, { ...later, usedPercent: 2 }]).status).toBe("conflict");
  });

  test("later outages do not erase a completed interval, but a correction to the pair can", () => {
    const outage = { ...second, observedAt: CUTOFF, receivedAt: CUTOFF, usedPercent: null };
    const correction = { ...second, receivedAt: CUTOFF, availableResetCredits: 0 };

    expect(read([old, first, second, outage])).toEqual(observed);
    expect(read([old, first, second, correction]).status).toBe("conflict");
  });

  test("never uses a public schedule with invalid or unavailable times", () => {
    const rows = [old, first, second];

    expect(read(rows, ANNOUNCED - 1).status).toBe("unknown");
    expect(read(rows, Number.NaN).status).toBe("unknown");
    expect(matchResetInterval(rows, ACCOUNT, DEADLINE, ANNOUNCED, CUTOFF).status).toBe("conflict");
  });

  test("requires a genuinely new weekly horizon consistent with the bracket", () => {
    const tooEarly = first.resetAt - SAME_RENEWAL_MS;
    const tooLate = first.resetAt + 2 * SAME_RENEWAL_MS;

    for (const resetAt of [tooEarly, tooLate, BY + 2 * SAME_RENEWAL_MS]) {
      expect(read([old, { ...first, resetAt }]).status).toBe("conflict");
      expect(read([old, { ...first, resetAt }, { ...second, resetAt }]).status).toBe("conflict");
    }
  });

  test("leaves a sparse bracket or an already near-zero week unconfirmed", () => {
    const prior = AFTER - LAST_READING_MAX_AGE_MS;
    const sparse = { ...old, observedAt: prior, receivedAt: prior };

    expect(read([sparse, first, second]).status).toBe("candidate");
    expect(read([{ ...old, usedPercent: 1 }, first, second]).status).toBe("candidate");
  });

  test.each([
    { plan: null },
    { plan: "unknown" },
    { plan: " " },
    { usedPercent: null },
    { usedPercent: Number.NaN },
    { usedPercent: -1 },
    { usedPercent: 101 },
    { availableResetCredits: null },
    { availableResetCredits: -1 },
    { availableResetCredits: 0.5 },
    { resetAt: null },
    { resetAt: Number.POSITIVE_INFINITY },
    { resetAt: AFTER },
    { observedAt: Number.NaN },
    { receivedAt: Number.NaN },
  ])("does not infer missing or invalid evidence %# %j", (invalid) => {
    expect(read([{ ...old, ...invalid }, first, second]).status).toBe("unknown");
    expect(read([old, { ...first, ...invalid }, second]).status).toBe("unknown");
    expect(read([old, first, { ...second, ...invalid }]).status).toBe("unknown");
  });
});
