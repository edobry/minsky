/** Entirely invented. Both models draw from the same weekly meter. */
const START = Date.UTC(2026, 11, 23);
const HOUR = 3_600_000;
const MINUTE = 60_000;
const WEEK = 10_080;
const RESET = START + WEEK * MINUTE;
const ACCOUNT = "example-private";
const EPOCH = "example-epoch";
const SUBSCRIPTION = "example-private-subscription";
const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const ALLOWANCE = { limitId: "primary", scope: "all", durationMinutes: WEEK };
const WORKLOAD = { kind: "implementation", size: "m" } as const;
const TOKENS = { input: 1_200, cacheWrite: 300, cacheRead: 4_000, output: 850 };

export function exampleDemandReplay() {
  let used = 60;
  const rows = Array.from({ length: 10 }, (_, i) => {
    const decisionAt = START + i * HOUR;
    const before = { observedAt: decisionAt, usedPercent: used, planEpoch: EPOCH, resetAt: RESET };
    const model = i % 2 === 0 ? OPUS : SONNET;
    used += model === OPUS ? 6 : 2;
    const after = { ...before, observedAt: decisionAt + 11 * MINUTE, usedPercent: used };
    const outcome = {
      outcomeId: `row-${i}`,
      workUnit: `unit-${i}`,
      subscription: SUBSCRIPTION,
      provider: "anthropic",
      model,
      ...ALLOWANCE,
      ...WORKLOAD,
      startedAt: decisionAt + MINUTE,
      endedAt: decisionAt + 10 * MINUTE,
      concurrency: "isolated",
      before,
      after,
    };
    return { outcome, promotion: false, complete: true };
  });
  const decisions = rows.map(({ outcome }, i) => {
    const at = outcome.before.observedAt;
    const pin = i === 9 ? { account: ACCOUNT, model: SONNET } : undefined;
    const options = (pin ? [SONNET] : [OPUS, SONNET]).map((model) => ({
      account: ACCOUNT,
      subscription: SUBSCRIPTION,
      provider: "anthropic",
      planEpoch: EPOCH,
      model,
      preferred: false,
      windows: [
        {
          ...ALLOWANCE,
          observedAt: at,
          expiresAt: at + MINUTE,
          resetAt: RESET,
          usedPercent: outcome.before.usedPercent,
        },
      ],
    }));
    return {
      id: `decision-${i}`,
      at,
      workload: WORKLOAD,
      options,
      pin,
      durationMinutes: 10,
      roomOnly: { nearlyFullPoints: 1 },
      ...(i === 8
        ? { demand: { [`all/${WEEK}`]: { kind: "range", low: 5, high: 6, basis: "manual" } } }
        : {}),
      observed: {
        kind: "ran",
        account: ACCOUNT,
        model: outcome.model,
        workUnit: outcome.workUnit,
        accepted: i !== 9,
        retried: i === 9,
        intervened: i === 8,
      },
      tokenPlan: { ...TOKENS, knownAt: at - MINUTE },
      tokenReceipt: { ...TOKENS, knownAt: outcome.after.observedAt },
      recentPace: { [`${ACCOUNT}|all/${WEEK}`]: 18 },
    };
  });
  return { now: START + 11 * HOUR, rows, decisions };
}
