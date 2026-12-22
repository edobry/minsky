import { describe, test, expect, beforeEach } from "bun:test";
import {
  __resetPgRetryCountersForTests,
  getPgRetryCounters,
  isPgPoolExhaustionError,
  isPgRetryableConnectionError,
  isPgStaleConnectionError,
  withPgPoolRetry,
} from "./postgres-retry";

// Supavisor's saturation message — duplicated in real error paths, so tests
// centralize it here rather than repeating the literal string per case.
const SUPAVISOR_SATURATION_MESSAGE = "max clients reached";
const SUPAVISOR_CODE = "XX000";
const SESSION_LIMIT = { code: SUPAVISOR_CODE, message: "Max client connections reached" };

// Stale-connection literals — mt#1831. Centralized to satisfy the
// no-magic-string-duplication lint rule and keep all references in one place.
const CONNECTION_TERMINATED_MESSAGE = "Connection terminated unexpectedly";
const CONNECTION_CLOSED_CODE = "CONNECTION_CLOSED";

describe("isPgPoolExhaustionError", () => {
  test("matches PG SQLSTATE 53300", () => {
    expect(isPgPoolExhaustionError({ code: "53300", message: "too_many_connections" })).toBe(true);
  });

  test("matches Supavisor 'max clients reached' with XX000", () => {
    expect(
      isPgPoolExhaustionError({
        code: SUPAVISOR_CODE,
        message: `${SUPAVISOR_SATURATION_MESSAGE} in session mode — max clients are limited to pool_size: 15`,
      })
    ).toBe(true);
  });

  // mt#5725: Supavisor 1.1.56 rejects the eleventh login at a ten-client limit.
  test("matches the session limit with postgres-js's non-enumerable pre-send query", () => {
    const rejection = Object.defineProperty({ ...SESSION_LIMIT }, "query", { value: undefined });

    expect(isPgPoolExhaustionError(rejection)).toBe(true);
  });

  test.each([
    ["unrelated server fault", { ...SESSION_LIMIT, message: "internal error", query: undefined }],
    [
      "partial message",
      { ...SESSION_LIMIT, message: `${SESSION_LIMIT.message} later`, query: undefined },
    ],
    ["different SQLSTATE", { ...SESSION_LIMIT, code: "P0001", query: undefined }],
    ["missing SQLSTATE", { message: SESSION_LIMIT.message, query: undefined }],
    ["missing query", SESSION_LIMIT],
    ["inherited query", Object.assign(Object.create({ query: undefined }), SESSION_LIMIT)],
    ["redacted query", { ...SESSION_LIMIT, query: null }],
    ["empty query", { ...SESSION_LIMIT, query: "" }],
    ["unexpected query type", { ...SESSION_LIMIT, query: false }],
  ] as const)("rejects a session limit lookalike with %s", (_reason, error) => {
    expect(isPgRetryableConnectionError(error)).toBe(false);
  });

  test("matches 'max clients reached' without code", () => {
    expect(isPgPoolExhaustionError(new Error(SUPAVISOR_SATURATION_MESSAGE))).toBe(true);
  });

  test("matches 'too_many_connections' string", () => {
    expect(isPgPoolExhaustionError(new Error("FATAL: too_many_connections"))).toBe(true);
  });

  test("rejects unrelated errors", () => {
    expect(isPgPoolExhaustionError(new Error("syntax error"))).toBe(false);
    expect(isPgPoolExhaustionError({ code: "42601" })).toBe(false);
    expect(isPgPoolExhaustionError(null)).toBe(false);
    expect(isPgPoolExhaustionError(undefined)).toBe(false);
    expect(isPgPoolExhaustionError("string error")).toBe(false);
  });

  test("rejects errors with a non-undefined `query` value (query already reached server)", () => {
    // postgres-js attaches `query` as a defined string when the query was
    // transmitted to the server — retrying could double-apply mutations.
    // Must be rejected even if the message matches.
    expect(
      isPgPoolExhaustionError({
        code: SUPAVISOR_CODE,
        message: SUPAVISOR_SATURATION_MESSAGE,
        query: "SELECT 1",
      })
    ).toBe(false);
  });

  test("matches PgBouncer 'sorry, too many clients already'", () => {
    expect(isPgPoolExhaustionError(new Error("FATAL: sorry, too many clients already"))).toBe(true);
  });

  test("rejects errors with empty-string `query` field (defense against ambiguous wrapper output)", () => {
    // A wrapper that sets `query: ""` (e.g. sanitization) is ambiguous about
    // whether the query reached the server. The conservative guard rejects
    // anything other than `undefined`, so empty string falls through to false.
    expect(
      isPgPoolExhaustionError({
        code: "53300",
        message: SUPAVISOR_SATURATION_MESSAGE,
        query: "",
      })
    ).toBe(false);
  });

  test("matches errors with `query: undefined` (postgres-js connection-acquisition shape, mt#1461 regression test)", () => {
    // postgres-js attaches `query` as an own-property to ALL `PostgresError`
    // instances, with value `undefined` for pre-send errors (connection
    // acquisition failures, including pool saturation). The original mt#1193
    // logic used `"query" in e` (presence check), which returned true here
    // and silently rejected every real PostgresError. mt#1461 corrects to
    // `hasOwnProperty("query") && e.query !== undefined` so undefined passes
    // through to the code/message check while non-undefined values still get
    // rejected as ambiguous.
    expect(
      isPgPoolExhaustionError({
        code: "53300",
        message: "sorry, too many clients already",
        query: undefined,
      })
    ).toBe(true);
  });

  test("ignores prototype-chain `query` (own-property check guards against pollution)", () => {
    // Defense against accidental Error.prototype mutation. The original
    // mt#1193 used `"query" in e` which traverses the prototype chain;
    // if anything set Error.prototype.query, all errors would be silently
    // rejected. mt#1461 uses Object.prototype.hasOwnProperty.call(e, "query")
    // which only inspects own-properties. This test pins that behavior.
    const original = (Error.prototype as unknown as { query?: unknown }).query;
    try {
      (Error.prototype as unknown as { query: string }).query = "SELECT 1";
      // A plain Error with the saturation message should still match — its
      // own-property `query` does not exist, only the prototype's does.
      expect(isPgPoolExhaustionError(new Error(SUPAVISOR_SATURATION_MESSAGE))).toBe(true);
    } finally {
      if (original === undefined) {
        delete (Error.prototype as unknown as { query?: unknown }).query;
      } else {
        (Error.prototype as unknown as { query: unknown }).query = original;
      }
    }
  });

  test("rejects errors with `query: null` (ambiguous; could be wrapper-redacted post-send)", () => {
    // PR #893 reviewer raised this: a wrapper could redact the SQL of a
    // post-send error to `null`, and treating `null` as pre-send would
    // create a double-apply hazard for mutating callers. The conservative
    // guard only accepts the concrete postgres-js pre-send shape
    // (`query === undefined`); anything else, including `null`, is rejected.
    expect(
      isPgPoolExhaustionError({
        code: SUPAVISOR_CODE,
        message: SUPAVISOR_SATURATION_MESSAGE,
        query: null,
      })
    ).toBe(false);
  });
});

describe("isPgStaleConnectionError (mt#1831)", () => {
  test("matches ECONNRESET code", () => {
    expect(isPgStaleConnectionError({ code: "ECONNRESET", message: "socket hang up" })).toBe(true);
  });

  test("matches CONNECTION_CLOSED code", () => {
    expect(
      isPgStaleConnectionError({ code: CONNECTION_CLOSED_CODE, message: "write after end" })
    ).toBe(true);
  });

  test("matches CONNECTION_ENDED code", () => {
    expect(
      isPgStaleConnectionError({ code: "CONNECTION_ENDED", message: "Connection ended" })
    ).toBe(true);
  });

  test("matches 'Connection terminated' message with postgres-js pre-send shape (query: undefined own-property)", () => {
    // PR #1113 R1 BLOCKING: message-only matches require positive pre-send
    // evidence (query own-property === undefined). Wrappers that drop query
    // entirely are ambiguous and rejected.
    expect(
      isPgStaleConnectionError(
        Object.assign(new Error(CONNECTION_TERMINATED_MESSAGE), { query: undefined })
      )
    ).toBe(true);
  });

  test("matches 'socket hang up' message with postgres-js pre-send shape", () => {
    expect(
      isPgStaleConnectionError(Object.assign(new Error("socket hang up"), { query: undefined }))
    ).toBe(true);
  });

  test("rejects message-only matches when `query` is absent entirely (PR #1113 R1 BLOCKING)", () => {
    // A plain Error with no `query` own-property could be a post-send error
    // from a wrapper that dropped properties. Without positive pre-send
    // evidence, message-only matching is unsafe — retrying could
    // double-apply a mutation. Strong code-based signals remain accepted.
    expect(isPgStaleConnectionError(new Error(CONNECTION_TERMINATED_MESSAGE))).toBe(false);
    expect(isPgStaleConnectionError(new Error("socket hang up"))).toBe(false);
  });

  test("matches EPIPE (broken pipe on writes to dead socket) — strong code path", () => {
    expect(isPgStaleConnectionError({ code: "EPIPE", message: "write EPIPE" })).toBe(true);
  });

  test("strong code path is accepted even without `query` own-property", () => {
    // PR #1113 R1: codes in PG_RETRYABLE_CONNECTION_CODES are emitted only
    // on transport-layer failures before the query reaches the server, so
    // they're safe to retry whether or not `query` is set.
    expect(isPgStaleConnectionError({ code: "ECONNRESET", message: "socket hang up" })).toBe(true);
    expect(isPgStaleConnectionError({ code: CONNECTION_CLOSED_CODE })).toBe(true);
  });

  test("rejects unrelated errors (non-connection failure classes)", () => {
    expect(isPgStaleConnectionError(new Error("syntax error"))).toBe(false);
    expect(isPgStaleConnectionError({ code: "42601" })).toBe(false);
    expect(isPgStaleConnectionError(null)).toBe(false);
    expect(isPgStaleConnectionError(undefined)).toBe(false);
    expect(isPgStaleConnectionError("string error")).toBe(false);
  });

  test("rejects post-send errors via the shared query-shape guard (query is a SQL string)", () => {
    // Same protection as isPgPoolExhaustionError: if `query` is a SQL string,
    // the query reached the server; retrying could double-apply mutations.
    expect(
      isPgStaleConnectionError({
        code: "ECONNRESET",
        message: "socket hang up",
        query: "UPDATE memories SET ...",
      })
    ).toBe(false);
  });

  test("accepts pre-send shape (query: undefined own-property) with code", () => {
    // postgres-js attaches `query: undefined` to connection-acquisition
    // failures. Both strong code AND pre-send shape are present — accepted.
    expect(
      isPgStaleConnectionError({
        code: "ECONNRESET",
        message: "socket hang up",
        query: undefined,
      })
    ).toBe(true);
  });
});

describe("isPgRetryableConnectionError (union)", () => {
  test("fires on pool-exhaustion shapes", () => {
    expect(isPgRetryableConnectionError({ code: "53300", message: "too_many_connections" })).toBe(
      true
    );
  });

  test("fires on stale-connection shapes", () => {
    expect(isPgRetryableConnectionError({ code: "ECONNRESET", message: "socket hang up" })).toBe(
      true
    );
  });

  test("rejects errors that are neither pool-exhaustion nor stale-connection", () => {
    expect(isPgRetryableConnectionError(new Error("syntax error"))).toBe(false);
    expect(isPgRetryableConnectionError(null)).toBe(false);
  });
});

describe("withPgPoolRetry", () => {
  test("returns result on first success without retrying", async () => {
    let calls = 0;
    const result = await withPgPoolRetry(async () => {
      calls += 1;
      return 42;
    }, "test.first-success");
    expect(result).toBe(42);
    expect(calls).toBe(1);
  });

  test("retries on pool-exhaustion error then succeeds", async () => {
    let calls = 0;
    const result = await withPgPoolRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          const err = new Error(SUPAVISOR_SATURATION_MESSAGE) as Error & { code: string };
          err.code = SUPAVISOR_CODE;
          throw err;
        }
        return "ok";
      },
      "test.retry-then-succeed",
      { initialDelayMs: 1, maxDelayMs: 4 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  test("does not replay a sent mutation that raises the same session limit error", async () => {
    const failure = { ...SESSION_LIMIT, query: "INSERT INTO events DEFAULT VALUES" };
    let attempts = 0;

    const result = withPgPoolRetry(
      async () => {
        attempts++;
        throw failure;
      },
      "test.sent-mutation",
      { initialDelayMs: 1 }
    );

    await expect(result).rejects.toBe(failure);
    expect(attempts).toBe(1);
  });

  test("does not retry non-pool errors", async () => {
    let calls = 0;
    await expect(
      withPgPoolRetry(
        async () => {
          calls += 1;
          throw new Error("unrelated");
        },
        "test.no-retry",
        { initialDelayMs: 1 }
      )
    ).rejects.toThrow("unrelated");
    expect(calls).toBe(1);
  });

  test("gives up after maxAttempts and rethrows", async () => {
    let calls = 0;
    await expect(
      withPgPoolRetry(
        async () => {
          calls += 1;
          throw new Error(SUPAVISOR_SATURATION_MESSAGE);
        },
        "test.exhaust",
        { maxAttempts: 2, initialDelayMs: 1 }
      )
    ).rejects.toThrow(SUPAVISOR_SATURATION_MESSAGE);
    expect(calls).toBe(2);
  });

  test("retries stale-connection errors then succeeds (mt#1831)", async () => {
    // End-to-end: a stale postgres-js client surfaces as ECONNRESET on first
    // use. The retry loop must absorb the transient — the second attempt
    // gets a fresh client and succeeds.
    let calls = 0;
    const result = await withPgPoolRetry(
      async () => {
        calls += 1;
        if (calls < 2) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return "ok";
      },
      "test.mt1831-stale-connection-retry",
      { initialDelayMs: 1, maxDelayMs: 4 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  test("retries 'Connection terminated' errors (postgres-js shape, mt#1831)", async () => {
    // The exact shape observed in the mt#1831 originating incident.
    let calls = 0;
    const result = await withPgPoolRetry(
      async () => {
        calls += 1;
        if (calls < 2) {
          throw Object.assign(new Error(CONNECTION_TERMINATED_MESSAGE), {
            code: CONNECTION_CLOSED_CODE,
            query: undefined, // postgres-js pre-send shape
          });
        }
        return "ok";
      },
      "test.mt1831-connection-terminated",
      { initialDelayMs: 1, maxDelayMs: 4 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  test("retries postgres-js-shaped errors with `query: undefined` (mt#1461 regression)", async () => {
    // End-to-end check that the guard fix flows into the retry loop:
    // a synthetic postgres-js-shaped error (with `query: undefined` as an
    // own-property, matching the real shape captured during the mt#1461
    // incident) must trigger retries, not the silent no-op of the prior bug.
    let calls = 0;
    const result = await withPgPoolRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          const err = Object.assign(new Error("sorry, too many clients already"), {
            code: "53300",
            query: undefined,
          });
          throw err;
        }
        return "ok";
      },
      "test.mt1461-regression",
      { initialDelayMs: 1, maxDelayMs: 4 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });
});

describe("withPgPoolRetry backoff timing", () => {
  test("jitter=0 produces delay at 0.8× base", async () => {
    const delays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    // Capture setTimeout delay arguments without actually waiting
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: () => void,
      ms: number
    ) => {
      delays.push(ms);
      return originalSetTimeout(fn, 0);
    }) as typeof setTimeout;

    try {
      let calls = 0;
      await withPgPoolRetry(
        async () => {
          calls += 1;
          if (calls < 2) throw new Error(SUPAVISOR_SATURATION_MESSAGE);
          return "ok";
        },
        "test.jitter-low",
        { initialDelayMs: 100, maxDelayMs: 1000, jitter: () => 0 }
      );
      // base = 100 * 2^0 = 100; multiplier = 0.8 + 0 * 0.4 = 0.8 → delay = 80
      expect(delays[0]).toBe(80);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("jitter=0.9999 produces delay near 1.2× base", async () => {
    const delays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: () => void,
      ms: number
    ) => {
      delays.push(ms);
      return originalSetTimeout(fn, 0);
    }) as typeof setTimeout;

    try {
      let calls = 0;
      await withPgPoolRetry(
        async () => {
          calls += 1;
          if (calls < 2) throw new Error(SUPAVISOR_SATURATION_MESSAGE);
          return "ok";
        },
        "test.jitter-high",
        { initialDelayMs: 100, maxDelayMs: 1000, jitter: () => 0.9999 }
      );
      // base = 100; multiplier ≈ 0.8 + 0.9999 * 0.4 ≈ 1.19996 → delay ≈ 120
      expect(delays[0]).toBeGreaterThanOrEqual(119);
      expect(delays[0]).toBeLessThanOrEqual(120);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});

// ---------------------------------------------------------------------------
// mt#4562 — retry outcome counters
// ---------------------------------------------------------------------------

describe("retry counters (mt#4562)", () => {
  beforeEach(() => {
    __resetPgRetryCountersForTests();
  });

  const saturationError = () => ({
    code: "53300",
    message: SUPAVISOR_SATURATION_MESSAGE,
    query: undefined,
  });
  const staleError = () => ({
    code: CONNECTION_CLOSED_CODE,
    message: CONNECTION_TERMINATED_MESSAGE,
    query: undefined,
  });
  /** No `query` own-property and no retryable code/message — never retried. */
  const nonRetryableError = () => new Error('syntax error at or near "SLECT"');

  test("a zeroed process reports all counters at zero", () => {
    expect(getPgRetryCounters()).toEqual({
      saturationRetries: 0,
      staleConnectionRetries: 0,
      retriesExhausted: 0,
      lastRetryAt: null,
    });
  });

  test("a saturation retry increments ONLY the saturation counter", async () => {
    let calls = 0;
    await withPgPoolRetry(
      async () => {
        calls++;
        if (calls === 1) throw saturationError();
        return "ok";
      },
      "test.saturation",
      { initialDelayMs: 1, jitter: () => 0 }
    );

    const counters = getPgRetryCounters();
    expect(counters.saturationRetries).toBe(1);
    expect(counters.staleConnectionRetries).toBe(0);
    expect(counters.retriesExhausted).toBe(0);
    expect(counters.lastRetryAt).not.toBeNull();
  });

  test("a stale-connection retry increments ONLY the stale counter", async () => {
    let calls = 0;
    await withPgPoolRetry(
      async () => {
        calls++;
        if (calls === 1) throw staleError();
        return "ok";
      },
      "test.stale",
      { initialDelayMs: 1, jitter: () => 0 }
    );

    const counters = getPgRetryCounters();
    expect(counters.staleConnectionRetries).toBe(1);
    expect(counters.saturationRetries).toBe(0);
    expect(counters.retriesExhausted).toBe(0);
  });

  test("exhausting the budget increments retriesExhausted", async () => {
    await expect(
      withPgPoolRetry(
        async () => {
          throw staleError();
        },
        "test.exhausted",
        { maxAttempts: 2, initialDelayMs: 1, jitter: () => 0 }
      )
    ).rejects.toMatchObject({ code: CONNECTION_CLOSED_CODE });

    const counters = getPgRetryCounters();
    expect(counters.retriesExhausted).toBe(1);
    // 2 attempts = 1 retry wait, so exactly one class increment.
    expect(counters.staleConnectionRetries).toBe(1);
  });

  test("a NON-retryable error increments nothing, including retriesExhausted", async () => {
    // The guard clause shares one branch with budget exhaustion, so the obvious
    // implementation counts both. A non-retryable error never engaged the retry
    // mechanism at all — counting it would make the fault signal rise on errors
    // retry was never going to absorb.
    await expect(
      withPgPoolRetry(
        async () => {
          throw nonRetryableError();
        },
        "test.non-retryable",
        { initialDelayMs: 1, jitter: () => 0 }
      )
    ).rejects.toThrow("syntax error");

    expect(getPgRetryCounters()).toEqual({
      saturationRetries: 0,
      staleConnectionRetries: 0,
      retriesExhausted: 0,
      lastRetryAt: null,
    });
  });

  test("a call that succeeds first try increments nothing", async () => {
    await withPgPoolRetry(async () => "ok", "test.clean");

    expect(getPgRetryCounters().lastRetryAt).toBeNull();
  });
});
