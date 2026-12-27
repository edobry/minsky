/**
 * Tests for next-eligible-check reporting (mt#5583).
 *
 * Time is a plain number argument, so every case uses fixed clocks. The
 * consistency tests replay the reported times through `decideRefresh`, so a
 * change to the refresh policy that this module does not follow fails here.
 */
import { describe, expect, test } from "bun:test";
import { DAY_LIMIT, DAY_MS, decideRefresh, idleInterval } from "./claude-refresh";
import { automaticChecksOf, nextCheckOf, type RefreshPolicyState } from "./refresh-eligibility";

const UNEXPECTED = "unexpected-command" as const;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60_000;
const ACCOUNT = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";

function policy(overrides: Partial<RefreshPolicyState> = {}): RefreshPolicyState {
  return {
    enabled: true,
    halted: null,
    account: ACCOUNT,
    attempts: [],
    failures: 0,
    checkedAt: NOW - MINUTE,
    observedAt: NOW - 2 * DAY_MS,
    ...overrides,
  };
}

const check = (state: RefreshPolicyState | "unreadable" | null, observedAt = NOW - 10 * MINUTE) =>
  nextCheckOf({ state, accountRef: ACCOUNT, observedAt, now: NOW, liveEvidence: true });

describe("nextCheckOf — a check that is waiting", () => {
  test("ten minutes after a reading, activity could allow a check now but idle waits for the heartbeat", () => {
    expect(check(policy())).toEqual({
      kind: "waiting",
      gate: "wait",
      earliestIfActiveAt: NOW,
      heartbeatAt: NOW + 50 * MINUTE,
      failures: 0,
    });
  });

  test("one minute after a reading both times are in the future", () => {
    const result = check(policy(), NOW - MINUTE);
    expect(result).toMatchObject({
      kind: "waiting",
      earliestIfActiveAt: NOW + 9 * MINUTE,
      heartbeatAt: NOW + 59 * MINUTE,
    });
  });

  test("failures push the activity time out by the backoff, never past the heartbeat", () => {
    const two = check(policy({ failures: 2 }), NOW - MINUTE);
    expect(two).toMatchObject({ earliestIfActiveAt: NOW - MINUTE + 20 * MINUTE, failures: 2 });
    const many = check(policy({ failures: 10 }), NOW - MINUTE);
    expect(many).toMatchObject({
      earliestIfActiveAt: NOW - MINUTE + idleInterval,
      heartbeatAt: NOW - MINUTE + idleInterval,
    });
  });

  test("the daily cap defers both times to when the oldest attempt leaves the window", () => {
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => NOW - DAY_MS + 1 + i * 5 * MINUTE);
    const leavesAt = (attempts[0] as number) + DAY_MS;
    const result = check(policy({ attempts }), NOW - 2 * DAY_MS);
    expect(result).toMatchObject({
      kind: "waiting",
      gate: "cap",
      earliestIfActiveAt: leavesAt,
      heartbeatAt: leavesAt,
    });
  });

  test("attempts older than a day do not count toward the cap", () => {
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => NOW - DAY_MS - 1 - i);
    expect(check(policy({ attempts }), NOW - 2 * DAY_MS)).toMatchObject({ kind: "eligible" });
  });
});

describe("nextCheckOf — a check that is eligible", () => {
  test("an hour after the last reading the heartbeat is eligible without activity", () => {
    expect(check(policy(), NOW - idleInterval)).toEqual({ kind: "eligible", basis: "heartbeat" });
  });

  test("a recent attempt counts as the previous check, not only the reading", () => {
    const result = check(policy({ attempts: [NOW - MINUTE] }), NOW - 3 * idleInterval);
    expect(result).toMatchObject({ kind: "waiting", heartbeatAt: NOW - MINUTE + idleInterval });
  });
});

describe("nextCheckOf — a check that cannot be scheduled", () => {
  test("no ledger means the refresh is not enrolled", () => {
    expect(check(null)).toEqual({ kind: "unavailable", reason: "not-enrolled" });
  });

  test("an unreadable ledger is named as such, never treated as fresh budget", () => {
    expect(check("unreadable")).toEqual({ kind: "unavailable", reason: "state-unreadable" });
  });

  test("a disabled or halted refresh reports no next check", () => {
    expect(check(policy({ enabled: false }))).toEqual({ kind: "unavailable", reason: "disabled" });
    expect(check(policy({ halted: "auth" }))).toEqual({
      kind: "unavailable",
      reason: "halted",
      halt: "auth",
    });
  });

  test("a ledger bound to another account says nothing about this one", () => {
    const other = policy({ account: "0193a3b4-5c6d-7e8f-9a0b-000000000000" });
    expect(check(other)).toEqual({ kind: "unavailable", reason: "account-mismatch" });
  });

  test("another account's halted ledger exposes no halt code", () => {
    const other = policy({ account: "0193a3b4-5c6d-7e8f-9a0b-000000000000", halted: "auth" });
    expect(check(other)).toEqual({ kind: "unavailable", reason: "account-mismatch" });
  });

  test("saved readings alone never authorize eligibility or a schedule", () => {
    const fallback = nextCheckOf({
      state: policy({ observedAt: NOW - 2 * 60 * MINUTE }),
      accountRef: ACCOUNT,
      observedAt: NOW - 2 * 60 * MINUTE,
      now: NOW,
      liveEvidence: false,
    });
    expect(fallback).toEqual({ kind: "unavailable", reason: "unverified-cache" });
  });

  test("a clock behind the ledger or behind the last check is not reasoned about", () => {
    expect(check(policy({ checkedAt: NOW + 1 }))).toEqual({
      kind: "unavailable",
      reason: "clock",
    });
    expect(check(policy({ attempts: [NOW + 1] }))).toEqual({
      kind: "unavailable",
      reason: "clock",
    });
  });

  test("the account is compared case-insensitively and never echoed", () => {
    const result = nextCheckOf({
      state: policy({ account: ACCOUNT.toUpperCase() }),
      accountRef: ACCOUNT,
      observedAt: NOW - 10 * MINUTE,
      now: NOW,
      liveEvidence: true,
    });
    expect(result.kind).toBe("waiting");
    expect(JSON.stringify(result)).not.toContain(ACCOUNT);
  });
});

describe("nextCheckOf — agreement with decideRefresh", () => {
  const cases: ReadonlyArray<[string, RefreshPolicyState, number]> = [
    ["recent reading", policy(), NOW - MINUTE],
    ["with backoff", policy({ failures: 3 }), NOW - MINUTE],
    [
      "at the cap",
      policy({
        attempts: Array.from({ length: DAY_LIMIT }, (_, i) => NOW - DAY_MS + 1 + i * 5 * MINUTE),
      }),
      NOW - 2 * DAY_MS,
    ],
  ];

  for (const [name, state, observedAt] of cases) {
    test(`${name}: the heartbeat time is the first idle moment decideRefresh allows`, () => {
      const result = nextCheckOf({
        state,
        accountRef: ACCOUNT,
        observedAt,
        now: NOW,
        liveEvidence: true,
      });
      if (result.kind !== "waiting") throw new Error("expected waiting");
      const fetched = Math.max(observedAt, state.observedAt);
      const at = (t: number) => decideRefresh(state, fetched, 0, t);
      expect(["wait", "cap"]).toContain(at(result.heartbeatAt - 1));
      expect(at(result.heartbeatAt)).toBe("heartbeat");
    });

    test(`${name}: the activity time is the first moment decideRefresh allows with activity`, () => {
      const result = nextCheckOf({
        state,
        accountRef: ACCOUNT,
        observedAt,
        now: NOW,
        liveEvidence: true,
      });
      if (result.kind !== "waiting") throw new Error("expected waiting");
      const fetched = Math.max(observedAt, state.observedAt);
      const previous = Math.max(fetched, ...state.attempts);
      const at = (t: number) => decideRefresh(state, fetched, previous + 1, t);
      expect(["wait", "backoff", "cap"]).toContain(at(result.earliestIfActiveAt - 1));
      expect(at(result.earliestIfActiveAt)).toBe("activity");
    });
  }
});

describe("automaticChecksOf — owner-bound automatic check state", () => {
  const enrolled = (over: Partial<RefreshPolicyState> = {}) => policy({ enrolled: true, ...over });

  test("halted reads stopped even when the last outcome was a success", () => {
    // The ledger's outcome is not part of the state: a halt alone decides.
    expect(automaticChecksOf(enrolled({ halted: UNEXPECTED }), ACCOUNT)).toBe("stopped");
    expect(automaticChecksOf(enrolled({ halted: "incomplete" }), ACCOUNT)).toBe("stopped");
  });

  test("disabled reads stopped for the verified owner", () => {
    expect(automaticChecksOf(enrolled({ enabled: false }), ACCOUNT)).toBe("stopped");
  });

  test("enabled with stale evidence still reads enabled: it says nothing about freshness", () => {
    const stale = enrolled({ observedAt: NOW - 3 * DAY_MS, attempts: [] });
    expect(automaticChecksOf(stale, ACCOUNT)).toBe("enabled");
    expect(automaticChecksOf(stale, ACCOUNT.toUpperCase())).toBe("enabled");
  });

  test("missing, corrupt, another owner's, unverified enrollment or no signed-in account is unknown", () => {
    expect(automaticChecksOf(null, ACCOUNT)).toBe("unknown");
    expect(automaticChecksOf("unreadable", ACCOUNT)).toBe("unknown");
    const other = "0193a3b4-5c6d-7e8f-9a0b-0000000000ff";
    // Another owner's halted or disabled ledger never reads as stopped.
    expect(automaticChecksOf(enrolled({ halted: "auth" }), other)).toBe("unknown");
    expect(automaticChecksOf(enrolled({ enabled: false }), other)).toBe("unknown");
    expect(automaticChecksOf(policy(), ACCOUNT)).toBe("unknown");
    expect(automaticChecksOf(enrolled({ enrolled: false }), ACCOUNT)).toBe("unknown");
    expect(automaticChecksOf(enrolled(), null)).toBe("unknown");
    expect(automaticChecksOf(enrolled(), "")).toBe("unknown");
  });

  test("a halted next check carries the recorded diagnosis categories", () => {
    const diagnosis = {
      source: "check" as const,
      termination: "timeout" as const,
      output: "empty" as const,
      fields: [],
      cache: "advanced" as const,
    };
    expect(check(policy({ halted: UNEXPECTED, diagnosis }))).toEqual({
      kind: "unavailable",
      reason: "halted",
      halt: UNEXPECTED,
      diagnosis,
    });
  });
});

describe("nextCheckOf — near the weekly limit", () => {
  const near = (observedAt: number) =>
    nextCheckOf({
      state: policy(),
      accountRef: ACCOUNT,
      observedAt,
      now: NOW,
      liveEvidence: true,
      nearLimit: true,
    });

  test("the heartbeat is named ten minutes after the reading, as the checker will run it", () => {
    const observedAt = NOW - 4 * MINUTE;
    const usual = check(policy(), observedAt);
    const close = near(observedAt);
    expect(usual).toMatchObject({ kind: "waiting", heartbeatAt: observedAt + 60 * MINUTE });
    expect(close).toMatchObject({ kind: "waiting", heartbeatAt: observedAt + 10 * MINUTE });
  });

  test("twelve minutes after a reading a check is due without any activity", () => {
    expect(check(policy(), NOW - 12 * MINUTE)).toMatchObject({ kind: "waiting" });
    expect(near(NOW - 12 * MINUTE)).toEqual({ kind: "eligible", basis: "heartbeat" });
  });
});
