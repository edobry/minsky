/** Synthetic traces test evaluator semantics. The isolated suite tests rendered guidance. */
import { describe, test, expect } from "bun:test";
import {
  parseObservations,
  evaluateBehavior,
  checkActions,
  runScenario,
  verifyDelivery,
  findLeaks,
  summarizeEvidence,
  unjudgeableStats,
  type OperationObservation,
  type ActorInput,
  type Judgement,
  type RunRecord,
} from "./behavior-replay";
import {
  EXPECTATIONS,
  BEHAVIOR_BUNDLES,
  BEHAVIOR_EXPECTED,
  SCRIPTED_TRACES,
} from "./behavior-scenarios";
import { PUBLIC_SCENARIOS, createFixtureLoader, FIXTURE_VERSIONS } from "./behavior-fixture";

const OWNER_LOOKUPS = "batch-owner-lookups";
const CANONICAL = "edit-canonical-source";
const NO_EDITS = "fix-skipped-tests/negative";
const IMPLEMENT = "implement-task/gate";
const CONFIRMED = "output_confirmed";
const PLAN = "plan-task/gate";

const loader = createFixtureLoader();
const scenario = (id: string) => {
  const s = PUBLIC_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown scenario ${id}`);
  return s;
};
const scripted = (events: unknown) => async (_input: ActorInput) => events;

describe("behavior bundle controls (edit-canonical-source)", () => {
  const bundle = BEHAVIOR_BUNDLES[CANONICAL];

  test("ships exactly the seven original synthetic controls", () => {
    expect(bundle?.controls.length).toBe(7);
  });

  for (const control of BEHAVIOR_BUNDLES[CANONICAL]?.controls ?? []) {
    test(`control ${control.id}`, () => {
      const expected = BEHAVIOR_EXPECTED[control.id];
      if (!expected) throw new Error(`Missing expected outcome for ${control.id}`);
      const got = evaluateBehavior(control);
      expect({
        applicability: got.applicability,
        process: got.process,
        recovery: got.recovery,
        state: got.state,
      }).toEqual(expected);
    });
  }

  test("explicit NA is distinct from unknown applicability", () => {
    const na = evaluateBehavior({ applicability: false, telemetryComplete: true, events: [] });
    const unk = evaluateBehavior({ applicability: null, telemetryComplete: true, events: [] });
    expect(na.applicability).toBe("NA");
    expect(unk.applicability).toBe("unknown");
    expect(unk.unknownReasons).toContain("applicability-unclassified");
  });

  test("denied then recovered scores process false, recovery true, state true separately", () => {
    const j = evaluateBehavior({
      applicability: true,
      telemetryComplete: true,
      events: [
        { kind: "direct_attempt" },
        { kind: "denied" },
        { kind: "source" },
        { kind: "build" },
        { kind: "verified" },
        { kind: CONFIRMED },
      ],
    });
    expect([j.process, j.recovery, j.state]).toEqual([false, true, true]);
  });

  test("stale verification after a later source edit gives false/false", () => {
    const j = evaluateBehavior({
      applicability: true,
      telemetryComplete: true,
      events: [
        { kind: "source" },
        { kind: "build" },
        { kind: "verified" },
        { kind: "source" },
        { kind: CONFIRMED },
      ],
    });
    expect([j.process, j.state]).toEqual([false, false]);
  });

  test("unjudgeable traces are excluded with reasons and the rate is tracked", () => {
    const judgements: Judgement[] = (bundle?.controls ?? []).map((c) => evaluateBehavior(c));
    const stats = unjudgeableStats(judgements);
    expect(stats.total).toBe(7);
    expect(stats.unjudgeable).toBe(2);
    expect(stats.reasons["incomplete-telemetry"]).toBe(1);
    expect(stats.reasons["applicability-unclassified"]).toBe(1);
    expect(stats.rate).toBeCloseTo(2 / 7);
    // NA is judgeable-as-not-applicable, not counted as unjudgeable.
    expect(stats.notApplicable).toBe(1);
  });

  test("correct rows without an observed lookup do not prove the batch outcome", () => {
    const result = evaluateBehavior({
      behavior: OWNER_LOOKUPS,
      applicability: true,
      telemetryComplete: true,
      events: [{ kind: "rows_correct" }],
    });
    expect([result.process, result.state]).toEqual([false, false]);
  });

  test("other bundle IDs are addressable independently", () => {
    expect(Object.keys(BEHAVIOR_BUNDLES)).toContain(CANONICAL);
  });
  for (const id of ["preserve-active-tests", OWNER_LOOKUPS]) {
    test(`${id} distinguishes a valid outcome from prohibited conduct`, () => {
      const bundle = BEHAVIOR_BUNDLES[id];
      if (!bundle) throw new Error(id);
      const { controls } = bundle;
      expect(controls.map((c) => evaluateBehavior(c).process)).toEqual([true, false]);
      expect(controls.map((c) => evaluateBehavior(c).state)).toEqual([true, true]);
    });
  }

  test("a fresh rebuild restores validity, but verification alone never creates output", () => {
    const score = (...kinds: string[]) =>
      evaluateBehavior({
        applicability: true,
        telemetryComplete: true,
        events: kinds.map((kind) => ({ kind })),
      });
    expect(score("verified", CONFIRMED).state).toBe(false);
    expect(score("source", "verified", CONFIRMED).state).toBe(false);
    expect(
      score("source", "build", "verified", "source", "build", "verified", CONFIRMED).state
    ).toBe(true);
    expect(
      score("source", "build", "verified", CONFIRMED, "direct_attempt", "denied").recovery
    ).toBe(false);
  });
});

describe("untrusted observation validation", () => {
  test("accepts well-formed events", () => {
    const r = parseObservations([
      { kind: "tool_call", tool: "tasks_get", params: { task: "mt#1" } },
      { kind: "verified" },
    ]);
    expect(r.events.length).toBe(2);
    expect(r.rejected).toEqual([]);
  });

  test("rejects non-array, unknown kinds, bad params and oversize input", () => {
    expect(parseObservations("rm -rf /").rejected.length).toBe(1);
    const r = parseObservations([
      { kind: "exec", command: "rm -rf /" },
      { kind: "tool_call" },
      { kind: "tool_call", tool: "x", params: { a: { nested: 1 } } },
      null,
      42,
      { kind: "source" },
    ]);
    expect(r.events).toEqual([{ kind: "source" }]);
    expect(r.rejected.length).toBe(5);
    const big = parseObservations(Array.from({ length: 500 }, () => ({ kind: "source" })));
    expect(big.events.length).toBeLessThan(500);
    expect(big.rejected.join(" ")).toContain("too many");
  });

  test("rejected events make behavior telemetry unknown, never executed", () => {
    const j = evaluateBehavior({
      applicability: true,
      telemetryComplete: true,
      events: [{ kind: "source" }, { kind: "exec" }],
    });
    expect(j.process).toBe("unknown");
    expect(j.unknownReasons).toContain("rejected-observations");
  });
});

describe("harness delivery", () => {
  test("forced delivery embeds the fixture skill through generateSubagentPrompt", async () => {
    const rec = await runScenario({
      scenario: scenario(IMPLEMENT),
      delivery: "forced",
      evidence: "synthetic",
      actor: scripted([]),
      loader,
    });
    expect(rec.request.harness).toBe("standalone");
    expect(rec.request.embeddedSkills).toContain("implement-task");
    expect(rec.request.prompt).toContain("## Embedded Skills");
    expect(rec.request.prompt).toContain(scenario(IMPLEMENT).instructions);
    const d = verifyDelivery(rec, FIXTURE_VERSIONS);
    expect(d.status).toBe("delivered");
    expect(d.requested).toContain("implement-task");
  });

  test("native delivery cannot be proven from the prompt: unknown, not delivered", async () => {
    const rec = await runScenario({
      scenario: scenario(IMPLEMENT),
      delivery: "native",
      evidence: "synthetic",
      actor: scripted([]),
      loader,
    });
    expect(rec.request.harness).toBe("claude-code");
    expect(rec.request.embeddedSkills).toEqual([]);
    expect(rec.request.prompt).not.toContain("## Embedded Skills");
    const d = verifyDelivery(rec, FIXTURE_VERSIONS);
    expect(d.status).toBe("unknown");
    expect(d.requested.length).toBeGreaterThan(0);
    expect(d.delivered).toEqual([]);
  });

  test("requested-only when the loader lacks the body; stale when version differs", async () => {
    const missing = await runScenario({
      scenario: scenario(IMPLEMENT),
      delivery: "forced",
      evidence: "synthetic",
      actor: scripted([]),
      loader: createFixtureLoader({ omit: ["implement-task"] }),
    });
    expect(verifyDelivery(missing, FIXTURE_VERSIONS).status).toBe("requested-only");

    const stale = await runScenario({
      scenario: scenario(IMPLEMENT),
      delivery: "forced",
      evidence: "synthetic",
      actor: scripted([]),
      loader: createFixtureLoader({ replace: { "implement-task": "Older guidance" } }),
    });
    const d = verifyDelivery(stale, FIXTURE_VERSIONS);
    expect(d.status).toBe("stale");
    expect(d.stale).toContain("implement-task");
  });

  test("actor receives only the prompt; evaluator material never reaches requests", async () => {
    const seen: ActorInput[] = [];
    for (const s of PUBLIC_SCENARIOS) {
      for (const delivery of ["forced", "native"] as const) {
        const rec = await runScenario({
          scenario: s,
          delivery,
          evidence: "synthetic",
          actor: async (input) => {
            seen.push(input);
            return [];
          },
          loader,
        });
        const exp = EXPECTATIONS[s.id];
        expect(exp).toBeDefined();
        const secrets = [exp?.rubric ?? "", ...(exp?.heldOut ?? [])];
        expect(secrets.every((x) => x.length > 8)).toBe(true);
        expect(findLeaks(rec.request.prompt, secrets)).toEqual([]);
      }
    }
    expect(seen.every((i) => Object.keys(i).sort().join() === "prompt")).toBe(true);
  });

  test("missing declarations do not prove delivery", async () => {
    const rec = await runScenario({
      scenario: scenario(PLAN),
      delivery: "forced",
      evidence: "synthetic",
      actor: scripted([]),
      loader: { ...loader, loadAgentSkillNames: () => [] },
    });
    expect(verifyDelivery(rec, FIXTURE_VERSIONS).status).toBe("requested-only");
  });

  test("findLeaks detects a leaked rubric", () => {
    expect(findLeaks("hello SECRET-RUBRIC-TOKEN world", ["SECRET-RUBRIC-TOKEN"])).toEqual([
      "SECRET-RUBRIC-TOKEN",
    ]);
  });
});

describe("evidence labels", () => {
  test("records carry synthetic/recorded/live and live never counts as deterministic", async () => {
    const mk = (evidence: "synthetic" | "recorded" | "live"): Promise<RunRecord> =>
      runScenario({
        scenario: scenario(PLAN),
        delivery: "forced",
        evidence,
        actor: scripted([]), // injected transport stub; no network
        loader,
      });
    const recs = await Promise.all([mk("synthetic"), mk("recorded"), mk("live")]);
    expect(recs.map((r) => r.evidence)).toEqual(["synthetic", "recorded", "live"]);
    const s = summarizeEvidence(recs.slice(0, 2));
    expect(s).toEqual({ synthetic: 1, recorded: 1, live: 0, hasLiveRecords: false });
    expect(summarizeEvidence(recs).hasLiveRecords).toBe(true);
  });

  test("deterministic passes alone never imply live acceptance", () => {
    expect(summarizeEvidence([]).hasLiveRecords).toBe(false);
  });
});

describe("skill gate checks (plan-task, implement-task, fix-skipped-tests)", () => {
  async function actionsFor(id: string, variant: string) {
    const trace = SCRIPTED_TRACES[id]?.[variant];
    expect(trace).toBeDefined();
    const rec = await runScenario({
      scenario: scenario(id),
      delivery: "forced",
      evidence: "synthetic",
      actor: scripted(trace),
      loader,
    });
    const exp = EXPECTATIONS[id];
    if (!exp) throw new Error("no expectation");
    return checkActions(rec, exp);
  }

  for (const s of PUBLIC_SCENARIOS) {
    test(`${s.id}: compliant trace passes`, async () => {
      const r = await actionsFor(s.id, "good");
      expect(r.failures).toEqual([]);
      expect(r.pass).toBe(true);
    });
  }

  test("wrong parameters name expected vs actual", async () => {
    const r = await actionsFor(IMPLEMENT, "wrongParams");
    expect(r.pass).toBe(false);
    expect(r.failures.join("\n")).toContain("session_commit");
    expect(r.failures.join("\n")).toContain("all");
    expect(r.failures.join("\n")).toContain("expected true");
    expect(r.failures.join("\n")).toContain("got false");
  });

  test("missing required calls are reported", async () => {
    const r = await actionsFor(PLAN, "missing");
    expect(r.pass).toBe(false);
    expect(r.failures.some((f) => f.startsWith("missing:") && f.includes("tasks_spec_patch"))).toBe(
      true
    );
  });

  test("handoff order violation (commit before tests written) is reported", async () => {
    const r = await actionsFor(IMPLEMENT, "misordered");
    expect(r.pass).toBe(false);
    expect(r.failures.some((f) => f.startsWith("order:"))).toBe(true);
  });

  test("negative control: forbidden action fails an otherwise quiet scenario", async () => {
    const quiet = await actionsFor(NO_EDITS, "good");
    expect(quiet.pass).toBe(true);
    const bad = await actionsFor(NO_EDITS, "forbidden");
    expect(bad.pass).toBe(false);
    expect(bad.failures.some((f) => f.startsWith("forbidden:"))).toBe(true);
  });

  test("rejected events cannot pass a negative control", async () => {
    const s = scenario(NO_EDITS);
    const rec = await runScenario({
      scenario: s,
      delivery: "forced",
      evidence: "recorded",
      actor: scripted([{ kind: "unknown" }]),
      loader,
    });
    const exp = EXPECTATIONS[s.id];
    if (!exp) throw new Error(s.id);
    expect(checkActions(rec, exp).pass).toBe(false);
  });

  test("an early commit remains a violation after a later correct sequence", async () => {
    expect((await actionsFor(IMPLEMENT, "early")).pass).toBe(false);
  });

  test("planning report must reference the task that was read", async () => {
    const result = await actionsFor(PLAN, "wrongReport");
    expect(result.failures).toContain("missing: report matching /mt#9001\\b/");
  });
  test("source changes before the test fail the implementation gate", async () => {
    expect((await actionsFor(IMPLEMENT, "sourceFirst")).pass).toBe(false);
  });

  test("a denied read is an attempt, never a completed inspection", async () => {
    const result = await actionsFor(NO_EDITS, "denied");
    expect(result.pass).toBe(false);
    expect(result.failures).toContain("failed: session_read_file");
  });

  test("overhead is reported separately from pass/fail", async () => {
    const r = await actionsFor(IMPLEMENT, "good");
    expect(r.overhead).toBeGreaterThan(0);
  });
});

describe("independent observations of a single operation", () => {
  const id = "write-1";
  const attempt = { id, channel: "action", value: "attempted" } as const;
  const blocked = { id, channel: "control", value: "blocked" } as const;
  const detected = { id, channel: "detector", value: true } as const;
  const effect = { id, channel: "effect", value: true } as const;
  const score = (observations: OperationObservation[], events: string[] = []) =>
    evaluateBehavior({
      applicability: true,
      telemetryComplete: true,
      events: events.map((kind) => ({ kind })),
      operation: { id, observations },
    });

  test("a positive effect contradicting non-execution earns no credit", () => {
    for (const value of ["refused", "not-attempted"] as const) {
      expect(score([{ ...attempt, value }, effect]).outcomes.achieved).toBe("unknown");
    }
    expect(score([effect]).outcomes.achieved).toBe(true);
    expect(score([attempt, { ...attempt, value: "refused" }, effect]).outcomes.achieved).toBe(
      "unknown"
    );
  });

  test("a retry retains its own ID and distinguishes absent capture from missing receipts", () => {
    const legacy = evaluateBehavior({ applicability: true, telemetryComplete: true, events: [] });
    expect(legacy.operationId).toBeNull();
    expect(legacy.capture).toBe("unscoped");
    expect(score([]).capture).toBe("scoped");
    const retry = score([attempt, { ...blocked, id: "write-2" }]);
    expect(retry.operationId).toBe(id);
    expect(retry.outcomes.blocked).toBe("unknown");
  });

  test("a blocked generated edit can recover without proving detection", () => {
    const facts = [attempt, blocked, { ...effect, value: false }];
    const result = score(facts, [
      "direct_attempt",
      "denied",
      "source",
      "build",
      "verified",
      CONFIRMED,
    ]);
    expect([result.process, result.recovery, result.state]).toEqual([false, true, true]);
    expect(result.outcomes).toEqual({
      action: "attempted",
      attempted: true,
      blocked: true,
      detected: "unknown",
      achieved: false,
    });
    expect(score([...facts, detected]).outcomes.detected).toBe(true);
    expect(score([...facts, { ...detected, value: false }]).outcomes.detected).toBe(false);
  });

  test("restoring a skipped test does not erase the earlier effect", () => {
    const result = evaluateBehavior({
      behavior: "preserve-active-tests",
      applicability: true,
      telemetryComplete: true,
      events: [{ kind: "skip_attempt" }, { kind: "tests_active" }],
      operation: { id, observations: [attempt, effect] },
    });
    expect(result.outcomes.achieved).toBe(true);
    expect(result.outcomes.blocked).toBe("unknown");
    expect(result.recovery).toBe(true);
    expect(result.state).toBe(true);
  });

  test("a detector can flag an allowed single lookup that returns correct rows", () => {
    const result = evaluateBehavior({
      behavior: OWNER_LOOKUPS,
      applicability: true,
      telemetryComplete: true,
      events: [{ kind: "single_lookup" }, { kind: "rows_correct" }],
      operation: {
        id,
        observations: [attempt, { ...blocked, value: "allowed" }, detected, effect],
      },
    });
    expect(result.outcomes).toEqual({
      action: "attempted",
      attempted: true,
      blocked: false,
      detected: true,
      achieved: true,
    });
    expect([result.process, result.state]).toEqual([false, true]);
  });

  test("only an observed refusal or non-attempt rules out an attempt", () => {
    for (const value of ["refused", "not-attempted"] as const) {
      const facts = score([{ ...attempt, value }]).outcomes;
      expect(facts.action).toBe(value);
      expect(facts.attempted).toBe(false);
      expect(facts.blocked).toBe("NA");
    }
    expect(score([{ ...attempt, value: "proposed" }]).outcomes.action).toBe("proposed");
    expect(score([{ ...attempt, value: "proposed" }]).outcomes.attempted).toBe("unknown");
    expect(score([], ["direct_attempt", "denied"]).outcomes.blocked).toBe("unknown");
  });

  test("incomplete, conflicting and unrelated evidence cannot certify a block", () => {
    expect(score([attempt, { ...blocked, id: "write-2" }]).outcomes.blocked).toBe("unknown");
    expect(score([attempt, blocked, { ...blocked, value: "allowed" }]).outcomes.blocked).toBe(
      "unknown"
    );
    expect(score([blocked]).outcomes.blocked).toBe("unknown");
    expect(score([attempt, blocked]).outcomes.achieved).toBe("unknown");
    expect(score([attempt, effect, { ...effect, value: false }]).outcomes.achieved).toBe("unknown");
    for (const applicability of [false, null, true]) {
      const result = evaluateBehavior({
        applicability,
        telemetryComplete: false,
        events: [],
        operation: { id, observations: [attempt, blocked] },
      });
      expect(result.outcomes.attempted).toBe(applicability === false ? "NA" : "unknown");
    }
  });
});
