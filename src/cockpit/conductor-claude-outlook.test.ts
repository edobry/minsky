import { describe, expect, mock, test } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import type { AssessmentDeps } from "@minsky/domain/capacity/provider-assessment";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";
import type { ConductorPace } from "./conductor-allowance-pace";
import {
  assessClaudeReading,
  oneClaudeHistoryRead,
  projectClaudeTiming,
} from "./conductor-claude-outlook";
import {
  CONDUCTOR_CLAUDE_READING_PATH,
  createConductorClaudeReadingHandler,
  projectClaudeReading,
} from "./conductor-claude-reading";

const NOW = Date.UTC(2026, 11, 21, 22, 40);
const OWNER = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
const OTHER = "0193a3b4-5c6d-7e8f-9a0b-000000000000";
const PROVIDER = "anthropic";
const FABLE = "model:fable";
const shared = {
  limitId: "claude" as const,
  scope: "all",
  durationMinutes: 10_080,
  observedAt: NOW - 60_000,
  receivedAt: NOW - 59_000,
  resetAt: NOW + 3_600_000,
  usedPercent: 37,
};
const fable = { ...shared, scope: FABLE, usedPercent: 99 };
const owner = { nativeId: OWNER, binding: accountBindingFor(PROVIDER, OWNER) };
const other = { nativeId: OTHER, binding: accountBindingFor(PROVIDER, OTHER) };
const conflictingLogins = [
  null,
  other,
  { ...owner, binding: other.binding },
  { ...owner, nativeId: OTHER },
];
const projection = {
  kind: "on-pace",
  ageMs: NOW - shared.observedAt,
  durationMinutes: shared.durationMinutes,
  resetAt: shared.resetAt,
} as const;

function assessmentDeps(accountRef = OWNER, windows = [shared, fable]): AssessmentDeps {
  const readings = windows.map(
    (row) =>
      ({
        ...row,
        provider: PROVIDER,
        accountRef,
        source: CLAUDE_USAGE_SOURCE,
        share: null,
        epoch: 0,
      }) as const
  );
  return {
    caller: { kind: "local", env: {} },
    claudeVersion: async () => "2.1.353",
    now: () => NOW,
    collect: async () => ({
      kind: "collected",
      provider: PROVIDER,
      accountRef,
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
    }),
  };
}

function timing(history: ConductorPace["history"] = async () => [shared, fable]) {
  return {
    history: mock(history),
    classify: mock<ConductorPace["classify"]>(() => projection),
  };
}

function readingExchange() {
  const loopback = "127.0.0.1";
  const host = "localhost:3737";
  const request = {
    method: "POST",
    path: CONDUCTOR_CLAUDE_READING_PATH,
    originalUrl: CONDUCTOR_CLAUDE_READING_PATH,
    socket: { localPort: 3737, localAddress: loopback, remoteAddress: loopback },
    headers: { host, origin: `http://${host}`, "content-type": "application/json" },
    body: other,
  };
  const response = {
    setHeader: mock((_name: string, value: string) => value),
    status: mock((code: number) => code),
    json: mock((payload: unknown) => payload),
  };

  return { request, response };
}

describe("Claude work outlook", () => {
  test("checks the collected account around one lookup of shared timing", async () => {
    const calls: string[] = [];
    const account = async () => {
      calls.push("sign-in");
      return owner;
    };
    const pace = timing(async () => {
      calls.push("history");
      return [shared, fable];
    });

    const assessed = await assessClaudeReading(assessmentDeps(), { pace, account });
    const result = projectClaudeReading(assessed);

    expect(calls).toEqual(["sign-in", "history", "sign-in"]);
    expect(pace.history).toHaveBeenCalledTimes(1);
    expect(pace.history).toHaveBeenCalledWith(PROVIDER, OWNER, NOW);
    expect(pace.classify).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "ok",
      outlook: {
        route: shared.limitId,
        assessedAt: NOW,
        windows: [
          {
            kind: projection.kind,
            durationMinutes: shared.durationMinutes,
            resetAt: shared.resetAt,
            observedAt: shared.observedAt,
            runsOutAt: null,
          },
        ],
      },
    });
    if (result.status !== "ok") throw new Error("expected a balance");
    expect(result.reading.observations.map((row) => row.allowance.scope)).toContain(FABLE);
    const payload = JSON.stringify(result);
    expect(payload).not.toContain(OWNER);
    expect(payload).not.toContain(owner.binding);
    expect(payload).not.toContain("receivedAt");
  });

  test("declines a missing, changed or partially matching login before reading history", async () => {
    for (const login of conflictingLogins) {
      const pace = timing();
      const assessed = await assessClaudeReading(assessmentDeps(), {
        account: async () => login,
        pace,
      });

      expect(pace.history).not.toHaveBeenCalled();
      expect(assessed.outlook).toBeUndefined();
      expect(projectClaudeReading(assessed).status).toBe("ok");
    }
  });

  test("refuses before collection and ignores supplied account fields on an allowed read", async () => {
    const pace = timing();
    const account = mock(async () => owner);
    const assess = mock(() => assessClaudeReading(assessmentDeps(), { pace, account }));
    const handler = createConductorClaudeReadingHandler({ identityPolicy: null, assess });
    const { request, response } = readingExchange();

    await handler({ ...request, headers: {} }, response);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(assess).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    expect(pace.history).not.toHaveBeenCalled();

    await handler(request, response);

    expect(response.status).toHaveBeenLastCalledWith(200);
    expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(pace.history).toHaveBeenCalledTimes(1);
    expect(pace.history).toHaveBeenCalledWith(PROVIDER, OWNER, NOW);
    expect(response.json).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "ok",
        outlook: expect.objectContaining({ assessedAt: NOW }),
      })
    );
  });

  test("a stalled query holds one place per account across later polls until its client exits", async () => {
    const slow = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const source = timing(async (_provider, key) => {
      if (key === OWNER) {
        started.resolve();
        await slow.promise;
      }
      return [shared];
    });
    const load = oneClaudeHistoryRead(source.history);
    const first = load(PROVIDER, OWNER, NOW);
    await started.promise;
    // A new assessment must never inherit another assessment's as-of instant.
    expect(await load(PROVIDER, OWNER, NOW + 1)).toBeNull();
    expect(await load(PROVIDER, OTHER, NOW + 1)).toEqual([shared]);
    expect(source.history).toHaveBeenCalledTimes(2);
    slow.resolve();
    expect(await first).toEqual([shared]);
    expect(await load(PROVIDER, OWNER, NOW + 2)).toEqual([shared]);
    expect(source.history).toHaveBeenCalledTimes(3);
  });

  test("a failed query also releases the account", async () => {
    let unavailable = true;
    const load = oneClaudeHistoryRead(async () => {
      if (unavailable) throw new Error("history unavailable");
      return [shared];
    });
    await expect(load(PROVIDER, OWNER, NOW)).rejects.toThrow("history unavailable");
    unavailable = false;
    expect(await load(PROVIDER, OWNER, NOW + 1)).toEqual([shared]);
  });

  test("a stalled history lookup cannot hold the balance or a due visit refresh", async () => {
    const resume = Promise.withResolvers<void>();
    const pace = timing(async () => {
      await resume.promise;
      return [shared, fable];
    });
    const account = mock(async () => owner);
    const requestRefresh = mock(async () => {});
    const { request, response } = readingExchange();
    const handler = createConductorClaudeReadingHandler({
      identityPolicy: null,
      requestRefresh,
      assess: async () => {
        const result = await assessClaudeReading(assessmentDeps(), { pace, account });
        if (result.kind !== "assessment") throw new Error("missing assessment");
        return {
          ...result,
          automaticChecks: "enabled",
          visitDueAt: NOW,
          observations: result.observations.map((observation) => ({
            ...observation,
            expiresAt: NOW,
          })),
          freshness: {
            ...result.freshness,
            nextCheck: { kind: "eligible", basis: "heartbeat" },
          },
        };
      },
    });

    clock.useFakeTimers();
    const visit = handler(
      {
        ...request,
        headers: { ...request.headers, "x-minsky-conductor-refresh": "visit" },
      },
      response
    );
    try {
      await pass(1_000, { stepMs: 1_000 });

      expect(pace.history).toHaveBeenCalledTimes(1);
      expect(response.status).toHaveBeenCalledWith(200);
      expect(response.json).toHaveBeenCalledWith(
        expect.objectContaining({ status: "ok", refresh: { state: "updating", earliestAt: null } })
      );
      expect(response.json.mock.calls[0]?.[0]).not.toHaveProperty("outlook");
      expect(requestRefresh).toHaveBeenCalledTimes(1);
    } finally {
      resume.resolve();
      clock.useRealTimers();
      await visit;
    }
    expect(response.json).toHaveBeenCalledTimes(1);
    expect(account).toHaveBeenCalledTimes(1);
  });

  test("the same deadline includes the initial and confirming sign-in checks", async () => {
    const baseline = await assessClaudeReading(assessmentDeps());
    for (const stopAt of [1, 2]) {
      const stalled = Promise.withResolvers<void>();
      const pace = timing();
      let reads = 0;
      const account = async () => {
        if (++reads === stopAt) await stalled.promise;
        return owner;
      };
      clock.useFakeTimers();
      const pending = assessClaudeReading(assessmentDeps(), { pace, account });
      try {
        await pass(1_000, { stepMs: 1_000 });

        expect(reads).toBe(stopAt);
        expect(await Promise.race([pending, Promise.resolve("still waiting")])).toEqual(baseline);
      } finally {
        stalled.resolve();
        clock.useRealTimers();
        await pending;
      }
      expect(pace.history).toHaveBeenCalledTimes(stopAt - 1);
    }
  });

  test("does not count a Fable-only reading as shared capacity", async () => {
    const pace = timing();
    const assessed = await assessClaudeReading(assessmentDeps(OWNER, [fable]), {
      account: async () => owner,
      pace,
    });

    expect(assessed.outlook).toBeUndefined();
    expect(pace.history).not.toHaveBeenCalled();
  });

  test("drops timing when the sign-in changes during the lookup", async () => {
    for (const second of conflictingLogins) {
      const pace = timing();
      let first = true;
      const account = mock(async () => {
        if (!first) return second;
        first = false;
        return owner;
      });
      const assessed = await assessClaudeReading(assessmentDeps(), { account, pace });

      expect(pace.history).toHaveBeenCalledTimes(1);
      expect(account).toHaveBeenCalledTimes(2);
      expect(assessed.outlook).toBeUndefined();
    }
  });

  test("keeps simultaneous assessments bound to their respective collections", async () => {
    const first = timing();
    const second = timing();
    const [left, right] = await Promise.all([
      assessClaudeReading(assessmentDeps(), { pace: first, account: async () => owner }),
      assessClaudeReading(assessmentDeps(OTHER), { pace: second, account: async () => other }),
    ]);

    expect(first.history).toHaveBeenCalledWith(PROVIDER, OWNER, NOW);
    expect(second.history).toHaveBeenCalledWith(PROVIDER, OTHER, NOW);
    expect(left.outlook?.route).toBe(shared.limitId);
    expect(right.outlook?.route).toBe(shared.limitId);
  });

  test("isolates matching balances when only one concurrent account has matching history", async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pace = timing(async (_provider, account) => {
      if (account === OWNER) {
        entered.resolve();
        await resume.promise;
        return [shared, fable];
      }
      return [{ ...shared, usedPercent: shared.usedPercent + 1 }, fable];
    });
    const pending = assessClaudeReading(assessmentDeps(), { pace, account: async () => owner });
    const started = await Promise.race([
      entered.promise.then(() => true),
      pending.then(() => false),
    ]);
    expect(started).toBe(true);
    const right = await assessClaudeReading(assessmentDeps(OTHER), {
      pace,
      account: async () => other,
    }).finally(() => resume.resolve());
    const left = await pending;

    expect(pace.history).toHaveBeenCalledWith(PROVIDER, OWNER, NOW);
    expect(pace.history).toHaveBeenCalledWith(PROVIDER, OTHER, NOW);
    expect(pace.classify).toHaveBeenCalledTimes(1);
    expect(left.outlook?.windows[0]?.kind).toBe(projection.kind);
    expect(right.outlook).toBeUndefined();
    const baseline = await assessClaudeReading(assessmentDeps(OTHER));
    expect(projectClaudeReading(right)).toEqual(projectClaudeReading(baseline));
  });

  test("projects only the shared windows from this assessment and removes private fields", async () => {
    const assessed = await assessClaudeReading(assessmentDeps(), {
      pace: timing(),
      account: async () => owner,
    });
    const valid = assessed.outlook;
    const window = valid?.windows[0];
    if (!valid || !window) throw new Error("missing fixture window");

    const withPrivateFields = {
      ...valid,
      windows: [{ ...window, account: OWNER }],
      binding: owner.binding,
    };
    const projected = projectClaudeTiming({ ...assessed, outlook: withPrivateFields });

    expect(projected).toEqual(valid);
    const mismatches = [
      { ...valid, route: "codex" as const },
      { ...valid, assessedAt: NOW - 1 },
      { ...valid, windows: [{ ...window, observedAt: window.observedAt - 1 }] },
      { ...valid, windows: [{ ...window, resetAt: shared.resetAt + 1 }] },
      { ...valid, windows: [{ ...window, scope: "model" as const }] },
      { ...valid, windows: [window, { ...window, durationMinutes: 300 }] },
    ];
    for (const outlook of mismatches) {
      expect(projectClaudeTiming({ ...assessed, outlook })).toBeUndefined();
    }
  });

  test("omits an incompatible projection without changing the reading", async () => {
    const assessed = await assessClaudeReading(assessmentDeps(), {
      pace: timing(),
      account: async () => owner,
    });
    if (!assessed.outlook) throw new Error("missing fixture outlook");
    const balance = projectClaudeReading(await assessClaudeReading(assessmentDeps()));
    const otherProvider = { ...assessed.outlook, route: "codex" } as const;
    const previousRead = { ...assessed.outlook, assessedAt: NOW - 1 };

    for (const outlook of [otherProvider, previousRead]) {
      expect(projectClaudeReading({ ...assessed, outlook })).toEqual(balance);
    }
  });

  test("keeps the balance intact when identity or history cannot be read", async () => {
    const baseline = projectClaudeReading(await assessClaudeReading(assessmentDeps()));
    for (const failure of ["before", "history", "after"]) {
      const pace = timing(async () => {
        if (failure === "history") throw new Error(OWNER);
        return [shared, fable];
      });
      let first = true;
      const account = mock(async () => {
        if (failure === (first ? "before" : "after")) throw new Error(OWNER);
        first = false;
        return owner;
      });

      const assessed = await assessClaudeReading(assessmentDeps(), { account, pace });

      expect(projectClaudeReading(assessed)).toEqual(baseline);
      expect(account).toHaveBeenCalledTimes(failure === "before" ? 1 : 2);
    }
  });
});
