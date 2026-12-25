import { describe, expect, test } from "bun:test";
import {
  DAY_LIMIT,
  DAY_MS,
  REFRESH_DEADLINES,
  REFRESH_HOST_RESERVE_MS,
  REFRESH_MIN_USAGE_MS,
  REFRESH_TICK_BUDGET_MS,
  REFRESH_TICK_WATCHDOG_MS,
  REFRESH_WATCHDOG_MARGIN_MS,
  classifyCommand,
  parseRefreshUsageMs,
  refreshTickPlan,
  refreshWatchdogMs,
} from "./claude-refresh";
import {
  DIAGNOSIS_LIMIT,
  DIAGNOSIS_SPACING_MS,
  diagnoseOutput,
  diagnosisGate,
  diagnosisOf,
  parseDiagnosticLog,
  recordDiagnostic,
  rearmVerified,
  statusOf,
  clearPending,
  type DiagnosticLog,
} from "./refresh-diagnostic";

const UNEXPECTED = "unexpected-command" as const;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const local = {
  type: "result",
  subtype: "success",
  local_command: "usage",
  is_error: false,
  num_turns: 0,
  total_cost_usd: 0,
  duration_api_ms: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
  modelUsage: {},
  result: "fixture-private rendered usage text",
  session_id: "fixture-private-session",
};

describe("diagnoseOutput: allowlisted categories only", () => {
  test("a zero-turn local result is local, matching the attestation exactly", () => {
    expect(diagnoseOutput(bytes(local))).toEqual({ output: "local", fields: [] });
    expect(classifyCommand(local)).toBe("local");
  });

  test("nonzero model activity is distinguished from schema drift", () => {
    const turns = { ...local, num_turns: 1 };
    expect(diagnoseOutput(bytes(turns))).toEqual({ output: "activity", fields: ["num_turns"] });
    const models = { ...local, modelUsage: { "fixture-private-model": {} } };
    expect(diagnoseOutput(bytes(models))).toEqual({ output: "activity", fields: ["modelUsage"] });
    const tokens = { ...local, usage: { input_tokens: 3, output_tokens: 0 } };
    expect(diagnoseOutput(bytes(tokens))).toEqual({ output: "activity", fields: ["usage"] });
    for (const value of [turns, models, tokens]) expect(classifyCommand(value)).not.toBe("local");
  });

  test("an error result and a renamed field are reported by field name, never by value", () => {
    const error = { ...local, subtype: "error_during_execution", is_error: true };
    expect(diagnoseOutput(bytes(error))).toEqual({
      output: "error-result",
      fields: ["subtype", "is_error"],
    });
    const { local_command: _drop, ...drifted } = local;
    const result = diagnoseOutput(bytes({ ...drifted, localCommand: "usage" }));
    expect(result).toEqual({ output: "schema", fields: ["local_command"] });
    expect(JSON.stringify(result)).not.toContain("fixture-private");
  });

  test("non-JSON, empty and absent output", () => {
    expect(diagnoseOutput(new TextEncoder().encode("fixture-private text"))).toEqual({
      output: "not-json",
      fields: [],
    });
    expect(diagnoseOutput(Uint8Array.of(255, 10))).toEqual({ output: "not-json", fields: [] });
    expect(diagnoseOutput(new Uint8Array())).toEqual({ output: "empty", fields: [] });
    expect(diagnoseOutput(null)).toEqual({ output: "none", fields: [] });
    expect(diagnoseOutput(bytes([1, 2]))).toEqual({
      output: "schema",
      fields: [
        "type",
        "subtype",
        "local_command",
        "is_error",
        "num_turns",
        "total_cost_usd",
        "duration_api_ms",
        "usage",
        "modelUsage",
      ],
    });
  });
});

const T = 1_800_000_000_000;
const MIN = 60_000;
function record(
  at: number,
  over: Partial<DiagnosticLog["records"][number]> = {}
): DiagnosticLog["records"][number] {
  return {
    at,
    source: "check",
    termination: "timeout",
    output: "empty",
    fields: [],
    cache: "unchanged",
    ...over,
  };
}

describe("diagnosisGate: budgeted, unexpected-command only", () => {
  const ledger = (over: Record<string, unknown> = {}) => ({
    enabled: true,
    halted: UNEXPECTED,
    attempts: [T - 60 * MIN],
    clientPid: undefined,
    ...over,
  });

  test("allowed once spacing and budget permit", () => {
    expect(diagnosisGate(ledger(), null, T)).toEqual({ kind: "allowed" });
  });

  test("refuses any other halt and a running ledger", () => {
    expect(diagnosisGate(ledger({ halted: "auth" }), null, T)).toEqual({
      kind: "refused",
      reason: "not-unexpected-command",
    });
    expect(diagnosisGate(ledger({ halted: null }), null, T)).toEqual({
      kind: "refused",
      reason: "not-unexpected-command",
    });
  });

  test("a disabled halted ledger may still be diagnosed: it is the explicit way back", () => {
    expect(diagnosisGate(ledger({ enabled: false }), null, T)).toEqual({ kind: "allowed" });
  });

  test("minimum spacing after the latest attempt of any kind", () => {
    const recent = ledger({ attempts: [T - DIAGNOSIS_SPACING_MS + 1] });
    expect(diagnosisGate(recent, null, T)).toEqual({
      kind: "waiting",
      reason: "spacing",
      earliestAt: T + 1,
    });
  });

  test("at most DIAGNOSIS_LIMIT diagnoses per rolling day", () => {
    const records = Array.from({ length: DIAGNOSIS_LIMIT }, (_, i) =>
      record(T - DAY_MS + (i + 1) * 60 * MIN, { source: "diagnosis" })
    );
    const gate = diagnosisGate(ledger(), { records }, T);
    expect(gate).toEqual({
      kind: "waiting",
      reason: "diagnosis-limit",
      earliestAt: (records[0] as { at: number }).at + DAY_MS,
    });
  });

  // Literal counts on purpose: written with the constant, these would pass at any number.
  const priorDiagnoses = (count: number) => ({
    records: Array.from({ length: count }, (_, i) =>
      record(T - (count - i) * 60 * MIN, { source: "diagnosis" })
    ),
  });

  test.each([3, 4, 5, 6, 7])("after %i diagnoses in a day, one more is allowed", (count) => {
    expect(diagnosisGate(ledger(), priorDiagnoses(count), T)).toEqual({ kind: "allowed" });
  });

  test("a ninth diagnosis in a day waits for the oldest to leave the window", () => {
    expect(diagnosisGate(ledger(), priorDiagnoses(8), T)).toEqual({
      kind: "waiting",
      reason: "diagnosis-limit",
      earliestAt: T - 8 * 60 * MIN + DAY_MS,
    });
  });

  test("spacing still holds after one diagnosis ten minutes ago", () => {
    const at = T - 10 * MIN;
    const log = { records: [record(at, { source: "diagnosis" })] };
    expect(diagnosisGate(ledger({ attempts: [at] }), log, T)).toEqual({
      kind: "waiting",
      reason: "spacing",
      earliestAt: at + 15 * MIN,
    });
  });

  test("the shared daily cap still applies", () => {
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => T - DAY_MS + (i + 1) * 5000);
    expect(diagnosisGate(ledger({ attempts }), null, T)).toMatchObject({
      kind: "waiting",
      reason: "cap",
    });
  });

  test("a backwards clock refuses", () => {
    expect(diagnosisGate(ledger({ attempts: [T + 1] }), null, T)).toEqual({
      kind: "refused",
      reason: "clock",
    });
  });
});

describe("records, status and rearm", () => {
  test("recordDiagnostic keeps a bounded recent log and parse rejects anything else", () => {
    let log: DiagnosticLog | null = null;
    for (let i = 0; i < 40; i++) log = recordDiagnostic(log, record(T + i), T + 40);
    expect(log?.records.length).toBe(16);
    expect(parseDiagnosticLog(JSON.stringify(log))).toEqual(log);
    expect(parseDiagnosticLog(JSON.stringify({ records: [{ ...record(T), raw: "x" }] }))).toBe(
      "unreadable"
    );
    expect(parseDiagnosticLog("{")).toBe("unreadable");
    expect(parseDiagnosticLog(null)).toBeNull();
    // Old entries leave the log; the newest always stays.
    const aged = recordDiagnostic({ records: [record(T - 2 * DAY_MS)] }, record(T), T);
    expect(aged.records.map((r) => r.at)).toEqual([T]);
  });

  test("diagnosisOf matches only the ledger's latest attempt", () => {
    const log = { records: [record(T - MIN), record(T, { source: "diagnosis", output: "local" })] };
    expect(diagnosisOf(log, [T - MIN, T])?.at).toBe(T);
    expect(diagnosisOf(log, [T - MIN, T, T + MIN])).toBeNull();
    expect(diagnosisOf(null, [T])).toBeNull();
    expect(diagnosisOf("unreadable", [T])).toBeNull();
  });

  test("rearm from unexpected-command needs a verified latest diagnosis", () => {
    const ok = record(T, { source: "diagnosis", termination: "exit-0", output: "local" });
    expect(rearmVerified(UNEXPECTED, { records: [ok] }, [T])).toBe(true);
    // A refreshed cache alone is not an attestation of zero model turns.
    const cacheOnly = record(T, { source: "diagnosis", cache: "advanced" });
    expect(rearmVerified(UNEXPECTED, { records: [cacheOnly] }, [T])).toBe(false);
    // A passing check that is not a diagnosis does not count.
    const check = record(T, { termination: "exit-0", output: "local" });
    expect(rearmVerified(UNEXPECTED, { records: [check] }, [T])).toBe(false);
    // A later attempt supersedes it.
    expect(rearmVerified(UNEXPECTED, { records: [ok] }, [T, T + MIN])).toBe(false);
    expect(rearmVerified(UNEXPECTED, null, [T])).toBe(false);
    // Other halts keep the existing explicit rearm procedure.
    expect(rearmVerified("auth", null, [T])).toBe(true);
    expect(rearmVerified(null, null, [])).toBe(true);
  });

  test("status never presents an earlier refreshed outcome as current while halted", () => {
    const halted = statusOf(
      {
        enabled: true,
        halted: UNEXPECTED,
        outcome: "refreshed",
        gate: "none",
        checkedAt: T,
        observedAt: T - 1351,
        attempts: [T],
      },
      { records: [record(T, { termination: "exit-nonzero", output: "error-result" })] },
      T + MIN
    );
    expect(halted).toEqual({
      checks: "stopped",
      enabled: true,
      halted: UNEXPECTED,
      priorOutcome: "refreshed",
      gate: "none",
      checkedAt: T,
      observedAt: T - 1351,
      attempts24h: 1,
      diagnoses24h: 0,
      rearm: "requires-diagnosis",
      lastFailure: {
        source: "check",
        termination: "exit-nonzero",
        output: "error-result",
        fields: [],
        cache: "unchanged",
      },
    });
    expect(halted).not.toHaveProperty("outcome");
    const running = statusOf(
      {
        enabled: true,
        halted: null,
        outcome: "refreshed",
        gate: "wait",
        checkedAt: T,
        observedAt: T,
        attempts: [T],
      },
      null,
      T
    );
    expect(running).toMatchObject({ checks: "enabled", outcome: "refreshed" });
    expect(running).not.toHaveProperty("priorOutcome");
    expect(running).not.toHaveProperty("lastFailure");
    const disabled = statusOf(
      {
        enabled: false,
        halted: null,
        outcome: "enabled",
        gate: "none",
        checkedAt: T,
        observedAt: T,
        attempts: [],
      },
      null,
      T
    );
    expect(disabled).toMatchObject({ checks: "stopped" });
  });

  test("an unreadable diagnostic log is reported as such, never as no failure", () => {
    const status = statusOf(
      {
        enabled: true,
        halted: UNEXPECTED,
        outcome: "refreshed",
        gate: "none",
        checkedAt: T,
        observedAt: T,
        attempts: [T],
      },
      "unreadable",
      T
    );
    expect(status).toMatchObject({ diagnostics: "unreadable", rearm: "requires-diagnosis" });
  });
});

describe("one diagnosis is one row and one budget slot", () => {
  const reservation = (at: number) =>
    record(at, {
      source: "diagnosis",
      termination: "not-run",
      output: "none",
      cache: "unverified",
    });
  const verified = (at: number) =>
    record(at, { source: "diagnosis", termination: "exit-0", output: "local" });

  test("the result replaces its own reservation instead of adding a row", () => {
    const reserved = recordDiagnostic(null, reservation(T), T);
    const done = recordDiagnostic(reserved, verified(T), T);
    expect(done.records).toEqual([verified(T)]);
  });

  test("rows already written twice for one timestamp count once", () => {
    // The shape a helper without the fix left on disk: reservation, then result.
    const legacy = { records: [reservation(T - MIN), verified(T - MIN)] };
    expect(
      diagnosisGate({ enabled: true, halted: UNEXPECTED, attempts: [T - 20 * MIN] }, legacy, T)
    ).toEqual({ kind: "allowed" });
    const status = statusOf(
      {
        enabled: true,
        halted: UNEXPECTED,
        outcome: "refreshed",
        gate: "none",
        checkedAt: T - MIN,
        observedAt: T - MIN,
        attempts: [T - MIN],
      },
      legacy,
      T
    );
    expect(status).toMatchObject({ diagnoses24h: 1, rearm: "allowed" });
    // Distinct diagnoses still count separately, up to the limit.
    const full = {
      records: Array.from({ length: DIAGNOSIS_LIMIT }, (_, i) =>
        verified(T - (DIAGNOSIS_LIMIT - i) * 60 * MIN)
      ),
    };
    expect(
      diagnosisGate({ enabled: true, halted: UNEXPECTED, attempts: [T - 60 * MIN] }, full, T)
    ).toMatchObject({ kind: "waiting", reason: "diagnosis-limit" });
  });

  test("a verified diagnosis is reported as a diagnosis, never as a failure", () => {
    const status = statusOf(
      {
        enabled: true,
        halted: UNEXPECTED,
        outcome: "refreshed",
        gate: "none",
        checkedAt: T,
        observedAt: T,
        attempts: [T],
      },
      { records: [verified(T)] },
      T
    );
    expect(status).not.toHaveProperty("lastFailure");
    expect(status).toMatchObject({
      checks: "stopped",
      rearm: "allowed",
      lastDiagnosis: { termination: "exit-0", output: "local", verified: true },
    });
    const failed = statusOf(
      {
        enabled: true,
        halted: UNEXPECTED,
        outcome: "refreshed",
        gate: "none",
        checkedAt: T,
        observedAt: T,
        attempts: [T],
      },
      { records: [record(T, { source: "diagnosis", termination: "exit-delay" })] },
      T
    );
    expect(failed).not.toHaveProperty("lastDiagnosis");
    expect(failed).toMatchObject({ lastFailure: { termination: "exit-delay" } });
  });
});

describe("deadlines", () => {
  test("the Ops watchdog covers every inner deadline of one tick", () => {
    const inner =
      3 * REFRESH_DEADLINES.identityMs +
      REFRESH_DEADLINES.loginMs +
      REFRESH_DEADLINES.authMs +
      REFRESH_DEADLINES.usageMs +
      REFRESH_DEADLINES.exitGraceMs;
    expect(REFRESH_TICK_WATCHDOG_MS).toBeGreaterThan(inner);
    // A tick must finish before the next minute's scheduled tick.
    expect(REFRESH_TICK_WATCHDOG_MS).toBeLessThan(60_000);
  });

  test("first output gets the rest of the tick budget after every other wait and the margin", () => {
    const others =
      3 * REFRESH_DEADLINES.identityMs +
      REFRESH_DEADLINES.loginMs +
      REFRESH_DEADLINES.authMs +
      REFRESH_DEADLINES.exitGraceMs;
    // The loop host claims a fixed one-minute tick up to one second early.
    expect(REFRESH_TICK_BUDGET_MS).toBe(60_000 - 1_000);
    // The host's outcome record after the helper exits is inside the budget too.
    expect(REFRESH_HOST_RESERVE_MS).toBeGreaterThan(0);
    expect(REFRESH_TICK_WATCHDOG_MS).toBe(REFRESH_TICK_BUDGET_MS - REFRESH_HOST_RESERVE_MS);
    expect(REFRESH_DEADLINES.usageMs).toBe(
      REFRESH_TICK_BUDGET_MS - REFRESH_HOST_RESERVE_MS - others - REFRESH_WATCHDOG_MARGIN_MS
    );
    expect(REFRESH_WATCHDOG_MARGIN_MS).toBeGreaterThan(0);
  });

  test("output after the prior 15 s cutoff is inside the deadline", () => {
    // 27.2 s was a whole completed tick, auth and identity reads included, so its
    // first output came earlier; the longest first-output wait is now 27 s.
    expect(REFRESH_DEADLINES.usageMs).toBe(27_000);
    expect(REFRESH_DEADLINES.usageMs).toBeGreaterThan(REFRESH_MIN_USAGE_MS);
    expect(REFRESH_MIN_USAGE_MS).toBe(15_000);
    // The deadline only grew: the exit grace and every other wait are unchanged.
    expect(REFRESH_DEADLINES).toMatchObject({
      identityMs: 3_000,
      loginMs: 2_000,
      authMs: 5_000,
      exitGraceMs: 10_000,
    });
  });

  test("setup time after the claim comes out of the usage wait, never the margin", () => {
    const claim = 1_000_000;
    // No setup: the full wait, and a tick that still ends inside the budget.
    expect(refreshTickPlan(claim, claim)).toEqual({
      usageMs: REFRESH_DEADLINES.usageMs,
      watchdogMs: REFRESH_TICK_WATCHDOG_MS,
    });
    // A 2 s container build, as in the review's example: 2 s less to wait.
    const delayed = refreshTickPlan(claim, claim + 2_000);
    expect(delayed).toEqual({
      usageMs: REFRESH_DEADLINES.usageMs - 2_000,
      watchdogMs: refreshWatchdogMs(REFRESH_DEADLINES.usageMs - 2_000),
    });
    for (const setup of [0, 1, 2_000, 9_999, 12_000]) {
      const plan = refreshTickPlan(claim, claim + setup);
      if (!plan) throw new Error(`no plan for ${setup}`);
      // Setup, the watchdog and the host's outcome record all fit the tick budget.
      expect(setup + plan.watchdogMs + REFRESH_HOST_RESERVE_MS).toBeLessThanOrEqual(
        REFRESH_TICK_BUDGET_MS
      );
      // The inner deadlines plus the whole margin, so the helper's own kills come first.
      expect(plan.watchdogMs).toBe(refreshWatchdogMs(plan.usageMs));
    }
  });

  test("too little left after setup, or a clock that ran backwards, starts nothing", () => {
    const claim = 1_000_000;
    const lastSetup = REFRESH_DEADLINES.usageMs - REFRESH_MIN_USAGE_MS;
    expect(refreshTickPlan(claim, claim + lastSetup)?.usageMs).toBe(REFRESH_MIN_USAGE_MS);
    expect(refreshTickPlan(claim, claim + lastSetup + 1)).toBeNull();
    expect(refreshTickPlan(claim, claim + 60_000)).toBeNull();
    expect(refreshTickPlan(claim, claim - 1)).toBeNull();
    expect(refreshTickPlan(claim, Number.NaN)).toBeNull();
  });

  test("the helper's environment can only shorten the usage wait", () => {
    expect(parseRefreshUsageMs(undefined)).toBe(REFRESH_DEADLINES.usageMs);
    expect(parseRefreshUsageMs("20000")).toBe(20_000);
    expect(parseRefreshUsageMs(String(REFRESH_MIN_USAGE_MS))).toBe(REFRESH_MIN_USAGE_MS);
    expect(parseRefreshUsageMs("600000")).toBe(REFRESH_DEADLINES.usageMs);
    for (const bad of ["", "abc", "-1", "0", "14999", "1e5", "20000.5", " 20000", "9".repeat(20)]) {
      expect(parseRefreshUsageMs(bad)).toBeNull();
    }
  });

  test("an exit after the grace is its own category and fails the attestation path", () => {
    const parsed = parseDiagnosticLog(
      JSON.stringify({ records: [record(T, { termination: "exit-delay", output: "local" })] })
    );
    expect(parsed).not.toBe("unreadable");
    expect(rearmVerified(UNEXPECTED, parsed, [T])).toBe(false);
  });
});

describe("the zero-turn requirement survives failed, interrupted and foreign diagnoses", () => {
  const pendingLog = (records: DiagnosticLog["records"] = []): DiagnosticLog => ({
    records,
    pending: T - 60 * MIN,
  });
  const verified = (at: number, over: Partial<DiagnosticLog["records"][number]> = {}) =>
    record(at, { source: "diagnosis", termination: "exit-0", output: "local", ...over });

  test("a diagnosis that failed its preflight leaves another halt code but still needs a diagnosis", () => {
    for (const halted of [
      "auth",
      "client-changed",
      "account-changed",
      "invalid-cache",
      "incomplete",
    ]) {
      expect(rearmVerified(halted, pendingLog(), [T])).toBe(false);
      expect(
        diagnosisGate({ enabled: true, halted, attempts: [T - 20 * MIN] }, pendingLog(), T)
      ).toEqual({ kind: "allowed" });
    }
    // Without a pending requirement, other halts keep the existing procedure.
    expect(rearmVerified("auth", { records: [] }, [T])).toBe(true);
  });

  test("an interrupted diagnosis (reservation only) does not verify", () => {
    const reservation = record(T, {
      source: "diagnosis",
      termination: "not-run",
      output: "none",
      cache: "unverified",
    });
    expect(rearmVerified("incomplete", pendingLog([reservation]), [T])).toBe(false);
  });

  test("a passing command without a matching post-command identity does not verify", () => {
    const foreign = verified(T, { cache: "unverified" });
    expect(rearmVerified(UNEXPECTED, pendingLog([foreign]), [T])).toBe(false);
    expect(rearmVerified(UNEXPECTED, pendingLog([verified(T, { cache: "unchanged" })]), [T])).toBe(
      true
    );
    expect(rearmVerified("auth", pendingLog([verified(T, { cache: "advanced" })]), [T])).toBe(true);
  });

  test("an unreadable log never lifts the requirement", () => {
    expect(rearmVerified(UNEXPECTED, "unreadable", [T])).toBe(false);
    expect(rearmVerified("auth", "unreadable", [T])).toBe(false);
    expect(
      diagnosisGate(
        { enabled: true, halted: UNEXPECTED, attempts: [T - 20 * MIN] },
        "unreadable",
        T
      )
    ).toEqual({ kind: "refused", reason: "diagnostics" });
  });

  test("recording keeps the requirement, setting it is explicit, and clearing is separate", () => {
    const kept = recordDiagnostic(pendingLog(), verified(T), T);
    expect(kept.pending).toBe(T - 60 * MIN);
    const set = recordDiagnostic(null, record(T), T, { pending: T });
    expect(set.pending).toBe(T);
    expect(clearPending(kept)).toEqual({ records: kept.records });
    expect(parseDiagnosticLog(JSON.stringify(kept))).toEqual(kept);
  });
});
