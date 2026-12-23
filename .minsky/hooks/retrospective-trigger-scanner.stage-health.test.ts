/**
 * mt#5448 — a learned stage whose provider is dead is surfaced, and carries the cause.
 *
 * Split out of `retrospective-trigger-scanner.test.ts`, which sits at its `max-lines` budget.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CONFIRM_HEALTH_GUARD,
  NOMINATION_HEALTH_GUARD,
  NOMINATION_EXEMPLARS,
  detectTriggerPhrasesForHook,
  detectTriggerPhrasesWithNomination,
  planStageHealth,
  recordStageHealth,
} from "./retrospective-trigger-scanner";
import type { NominatedDetection } from "./retrospective-trigger-scanner";
import { computeGuardHealthSummary, readGuardHealthEvents } from "./guard-health";
import type { GuardHealthFsDeps } from "./guard-health";
import { readFireLogEntries } from "./fire-log";
import type { FireLogFsDeps } from "./fire-log";
import type { NominationDeps } from "../../packages/domain/src/detectors/embedding-nomination";
import type { ConfirmDeps } from "../../packages/domain/src/detectors/llm-confirm";

const FLAT_ADMISSION = "I referenced the identifier before the call that mints it had run.";
const FAKE_KEY = `sk-ant-api03-${"A".repeat(40)}`;

function memFs(): GuardHealthFsDeps & FireLogFsDeps & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    existsSync: () => true,
    mkdirSync: () => undefined,
    appendFileSync: (p: string, data: string) => {
      files.set(p, (files.get(p) ?? "") + data);
    },
    readFileSync: (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
  };
}

const base: NominatedDetection = { matches: [], nominatedFamilies: [], confirmedFamilies: [] };
const capture = { judgedTextHash: "h", judgedTextLength: 1, nominationContexts: [] };

describe("Rung-3 record carries the provider's error detail (SC2)", () => {
  const nomDeps: NominationDeps = {
    semantic: true,
    embeddingService: {
      async generateEmbedding(content: string): Promise<number[]> {
        return content === FLAT_ADMISSION ? [1, 0] : [0, 1];
      },
      async generateEmbeddings(contents: string[]): Promise<number[][]> {
        const r1 = NOMINATION_EXEMPLARS[0]?.exemplars[4] as string;
        return contents.map((c) => (c === FLAT_ADMISSION || c === r1 ? [1, 0] : [0, 1]));
      },
    },
  };

  const stageSwitches = [
    "MINSKY_DISABLE_RUNG2_NOMINATION",
    "MINSKY_RUNG2_NOMINATION_ENFORCE",
    "MINSKY_DISABLE_RUNG3_CONFIRM",
  ];
  let priorSwitches: Array<[string, string | undefined]> = [];
  beforeEach(() => {
    priorSwitches = stageSwitches.map((name) => [name, process.env[name]]);
    for (const name of stageSwitches) delete process.env[name];
  });
  // Put back what was there: a value set here would stay for every later test
  // file in the same process.
  afterEach(() => {
    for (const [name, value] of priorSwitches) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("a forced provider failure writes rung3.degradedDetail, scrubbed", async () => {
    const failing: ConfirmDeps = {
      completionService: {
        generateObject: async () => {
          throw new Error(`Not Found (key ${FAKE_KEY})`);
        },
      },
    };
    const result = await detectTriggerPhrasesWithNomination(FLAT_ADMISSION, nomDeps, failing);

    expect(result.rung3?.degraded).toBe(true);
    expect(result.rung3?.degradedReason).toBe("provider-error");
    expect(result.rung3?.degradedDetail).toContain("Not Found");
    expect(result.rung3?.degradedDetail).not.toContain(FAKE_KEY);
    // fail-to-Rung-1 is unchanged: the failure injects nothing.
    expect(result.confirmedFamilies).toEqual([]);
  });

  test("a healthy confirm carries no degradedDetail", async () => {
    const ok: ConfirmDeps = {
      completionService: { generateObject: async () => ({ verdicts: [] }) },
    };
    const result = await detectTriggerPhrasesWithNomination(FLAT_ADMISSION, nomDeps, ok);
    expect(result.rung3?.degraded).toBeUndefined();
    expect(result.rung3?.degradedDetail).toBeUndefined();
  });
});

describe("planStageHealth (SC3)", () => {
  test("provider-error on confirm is a dead-dependency skip with the scrubbed detail", () => {
    const plan = planStageHealth({
      ...base,
      capture,
      rung3: {
        attempted: true,
        degraded: true,
        degradedReason: "provider-error",
        degradedDetail: `Not Found ${FAKE_KEY}`,
      },
    });
    expect(plan.skips).toHaveLength(1);
    expect(plan.skips[0]?.guardName).toBe(CONFIRM_HEALTH_GUARD);
    expect(plan.skips[0]?.reason).toContain("provider-error: Not Found");
    expect(plan.skips[0]?.reason).not.toContain(FAKE_KEY);
    expect(plan.clean).toEqual([NOMINATION_HEALTH_GUARD]);
  });

  test("nomination provider-unavailable / bootstrap-failed / timeout are skips", () => {
    for (const reason of ["provider-unavailable", "bootstrap-failed", "timeout"] as const) {
      const plan = planStageHealth({ ...base, capture, degradedReason: reason });
      expect(plan.skips.map((s) => s.guardName)).toEqual([NOMINATION_HEALTH_GUARD]);
      expect(plan.clean).toEqual([]);
    }
  });

  test("provider-unconfigured, schema-mismatch and shape-mismatch are neither skip nor clean", () => {
    expect(planStageHealth({ ...base, capture, degradedReason: "provider-unconfigured" })).toEqual({
      skips: [],
      clean: [],
    });
    expect(
      planStageHealth({ ...base, capture, degradedReason: "provider-shape-mismatch" })
    ).toEqual({ skips: [], clean: [] });
    const r3 = planStageHealth({
      ...base,
      capture,
      rung3: { attempted: true, degraded: true, degradedReason: "schema-mismatch" },
    });
    expect(r3.skips).toEqual([]);
    expect(r3.clean).toEqual([NOMINATION_HEALTH_GUARD]);
  });

  test("a kill-switch or meta-discussion return (no capture) proves nothing", () => {
    expect(planStageHealth(base)).toEqual({ skips: [], clean: [] });
  });
});

describe("recording is an act of the hook entry point, not of detection", () => {
  const failing: NominatedDetection = {
    ...base,
    capture,
    rung3: { attempted: true, degraded: true, degradedReason: "provider-error" },
  };

  test("detectTriggerPhrasesForHook records the stage health it observed", async () => {
    const fs = memFs();
    const opts = { health: { fs, logPath: "/h.jsonl" }, fire: { fs, logPath: "/f.jsonl" } };
    const result = await detectTriggerPhrasesForHook("anything", opts, async () => failing);

    expect(result).toBe(failing);
    const events = readGuardHealthEvents({ fs, logPath: "/h.jsonl" });
    expect(events.map((e) => e.guardName)).toEqual([CONFIRM_HEALTH_GUARD]);
    expect(readFireLogEntries({ fs, logPath: "/f.jsonl" }).map((e) => e.guardName)).toEqual([
      NOMINATION_HEALTH_GUARD,
    ]);
  });

  test("the pure detection function takes no recording path at all", () => {
    // A caller that only detects (the corpus replay script) must be unable to
    // reach the operator's logs. A replay over a real corpus cannot be run
    // hermetically (it reaches live providers), so this pins the function's own
    // source: no recording call in the pure path, one in the hook entry point.
    expect(detectTriggerPhrasesWithNomination.toString()).not.toContain("recordStageHealth");
    expect(detectTriggerPhrasesForHook.toString()).toContain("recordStageHealth");
  });
});

describe("recordStageHealth: failure surfaces, recovery clears (SC3)", () => {
  test("two consecutive confirm failures escalate; a later healthy run reads recovered", () => {
    const fs = memFs();
    const healthPath = "/health.jsonl";
    const firePath = "/fire.jsonl";
    let t = Date.parse("2026-12-19T10:00:00Z");
    const now = () => new Date(t);
    const opts = {
      health: { fs, logPath: healthPath, now },
      fire: { fs, logPath: firePath, now },
    };
    const failing: NominatedDetection = {
      ...base,
      capture,
      rung3: { attempted: true, degraded: true, degradedReason: "provider-error" },
    };
    recordStageHealth(failing, opts);
    t += 60_000;
    recordStageHealth(failing, opts);
    t += 60_000;
    recordStageHealth(failing, opts);

    const events = readGuardHealthEvents({ fs, logPath: healthPath });
    expect(events).toHaveLength(3);
    expect(events[0]?.causeClass).toBe("infra");
    expect(events[0]?.kind).toBe("check-skip");

    // The nomination stage ran clean each time, so it must NOT be failing.
    const clean = () =>
      readFireLogEntries({ fs, logPath: firePath })
        .filter((e) => e.guardOutcome === "decided")
        .map((e) => ({ guardName: e.guardName, timestamp: e.timestamp }));
    const failingSummary = computeGuardHealthSummary(events, new Date(t), clean());
    expect(failingSummary.byGuard[CONFIRM_HEALTH_GUARD]?.escalation).toBe("critical");
    // No clean confirm run exists during the outage, so liveness is "dormant"
    // (guard-health's no-evidence state) while escalation carries the alarm.
    expect(failingSummary.byGuard[CONFIRM_HEALTH_GUARD]?.liveness).toBe("dormant");

    // Provider recovers: a healthy confirm run.
    t += 60_000;
    recordStageHealth({ ...base, capture, rung3: { attempted: true, latencyMs: 400 } }, opts);
    const recovered = computeGuardHealthSummary(events, new Date(t), clean());
    expect(recovered.byGuard[CONFIRM_HEALTH_GUARD]?.liveness).toBe("recovered");
    expect(recovered.byGuard[CONFIRM_HEALTH_GUARD]?.consecutiveStreak).toBe(0);
    expect(recovered.byGuard[CONFIRM_HEALTH_GUARD]?.escalation).toBe("none");
  });

  test("a throwing filesystem never propagates into the scanner", () => {
    const bad: GuardHealthFsDeps & FireLogFsDeps = {
      existsSync: () => {
        throw new Error("disk gone");
      },
      mkdirSync: () => {
        throw new Error("disk gone");
      },
      appendFileSync: () => {
        throw new Error("disk gone");
      },
      readFileSync: () => {
        throw new Error("disk gone");
      },
    };
    const failing: NominatedDetection = {
      ...base,
      capture,
      degradedReason: "provider-error",
      rung3: { attempted: true },
    };
    expect(() =>
      recordStageHealth(failing, { health: { fs: bad }, fire: { fs: bad } })
    ).not.toThrow();
  });
});
