import { describe, expect, test } from "bun:test";
import {
  classify,
  parseRecord,
  parseReward,
  parseStringList,
  UNSCORED_REASONS,
  type ClassifyInput,
  type WrapperRecord,
} from "./result";

const NO_EVIDENCE = "reward without test evidence";
const NO_RECORD = "record missing or unreadable";
const DISAGREES = "reward disagrees with test evidence";
const PASSING = [
  "=== Running FAIL_TO_PASS tests ===",
  "=========================== short test summary info ============================",
  "PASSED tests/test_a.py::test_a",
  "======================== 1 passed, 2 warnings in 65.10s (0:01:05) ===============",
].join("\n");
const FAILING = PASSING.replace("1 passed, 2 warnings", "1 failed, 3 passed");

function grader(extra: Partial<WrapperRecord> = {}): WrapperRecord {
  return {
    role: "grader",
    outcome: "ok",
    reason: "",
    detail: "",
    rewardFile: "reward.txt",
    rewardText: "1",
    ...extra,
  };
}

const pytest = (extra: Partial<ClassifyInput>) =>
  classify({ evidenceKind: "pytest-summary", grader: grader(), evidence: PASSING, ...extra });

describe("classify, FeatureBench", () => {
  test("scores a reward that agrees with its evidence", () => {
    expect(pytest({})).toEqual({ outcome: "scored", reward: { reward: 1 } });
    expect(pytest({ grader: grader({ rewardText: "0\n" }), evidence: FAILING })).toEqual({
      outcome: "scored",
      reward: { reward: 0 },
    });
  });

  test("takes a reward from reward.json", () => {
    const record = grader({ rewardFile: "reward.json", rewardText: '{"reward": 1}' });
    expect(pytest({ grader: record }).outcome).toBe("scored");
  });

  test("scores the no-change path without test evidence", () => {
    const record = grader({ rewardText: "0", verifierReason: "no_agent_code_change\n" });
    expect(pytest({ grader: record, evidence: "" })).toEqual({
      outcome: "scored-no-change",
      reward: { reward: 0 },
    });
  });

  test("does not take the marker with a reward of 1", () => {
    const record = grader({ verifierReason: "no_agent_code_change" });
    expect(pytest({ grader: record, evidence: "" }).reason).toBe(NO_EVIDENCE);
  });

  test("refuses a reward without evidence", () => {
    for (const evidence of [undefined, "", "=== Running FAIL_TO_PASS tests ==="]) {
      expect(pytest({ evidence })).toEqual({
        outcome: "unscored",
        reason: NO_EVIDENCE,
        reward: { reward: 1 },
      });
    }
  });

  test("does not take a run in which no test passed as evidence", () => {
    // pytest exits 0 when everything is skipped, and the suite then writes reward 1. A run of
    // only deselected tests was "disagrees" before; no passed test is now no evidence at all.
    for (const counts of ["1 skipped", "2 xfailed", "3 skipped, 1 warning", "4 deselected"]) {
      const evidence = PASSING.replace("1 passed, 2 warnings", counts);
      expect(pytest({ evidence })).toMatchObject({ outcome: "unscored", reason: NO_EVIDENCE });
    }
    const laterRun = `${PASSING}\n===== 3 skipped in 0.10s =====`;
    expect(pytest({ evidence: laterRun }).outcome).toBe("scored");
  });

  test("refuses a reward that disagrees with its evidence", () => {
    const zero = grader({ rewardText: "0" });
    const regression = `${PASSING}\nPASS_TO_PASS regression detected`;
    for (const input of [
      { evidence: FAILING },
      { grader: zero },
      { evidence: regression },
      { grader: grader({ rewardText: "0.5" }) },
    ]) {
      expect(pytest(input).reason).toBe(DISAGREES);
    }
  });
});

describe("classify, SWE-bench Pro", () => {
  const output = JSON.stringify({
    tests: [
      { name: "a", status: "PASSED" },
      { name: "b", status: "FAILED" },
    ],
  });
  const swe = (rewardText: string, required: string, evidence = output) =>
    classify({
      evidenceKind: "swe-bench-pro-output-json",
      grader: grader({ rewardText }),
      evidence,
      testConfig: JSON.stringify({ fail_to_pass: required, pass_to_pass: "[]" }),
    });

  test("compares the reward with the required tests", () => {
    expect(swe("1", "['a']").outcome).toBe("scored");
    expect(swe("0", '["a", "b"]').outcome).toBe("scored");
    expect(swe("0", "['a']").reason).toBe(DISAGREES);
    expect(swe("1", "['b']").reason).toBe(DISAGREES);
  });

  test("refuses results that list no test, or cannot be read", () => {
    expect(swe("1", "['a']", '{"tests": []}').reason).toBe(NO_EVIDENCE);
    expect(swe("1", "['a']", "not json").reason).toBe(NO_EVIDENCE);
    expect(swe("1", "not a list").reason).toBe(NO_EVIDENCE);
  });

  test("does not take a config that requires no test as evidence", () => {
    expect(swe("1", "[]").reason).toBe(NO_EVIDENCE);
  });

  test("reads both spellings of a list", () => {
    expect(parseStringList(`['it\\'s', "say \\"x\\""]`)).toEqual(["it's", 'say "x"']);
    expect(parseStringList("[]")).toEqual([]);
    expect(parseStringList("['\\x41']")).toBeUndefined();
    expect(parseStringList("['a' 'b']")).toBeUndefined();
  });
});

describe("classify, unscored", () => {
  test("passes a failure from outside the grader through, for every reason", () => {
    for (const failure of UNSCORED_REASONS) {
      expect(pytest({ failure })).toEqual({ outcome: "unscored", reason: failure });
    }
  });

  test("lists at least the reasons a trial can end with", () => {
    expect(UNSCORED_REASONS).toEqual(
      expect.arrayContaining([
        "image did not start",
        "starting tree differs",
        "diff did not apply",
        "final tree differs",
        "no reward",
        "reward unreadable",
        NO_EVIDENCE,
        "out of memory",
        "time limit",
        "network not in the required state",
        NO_RECORD,
        "submission over the size cap",
        "worker removal unverified",
        "teardown unverified",
      ])
    );
  });

  test("takes the grader's own reason", () => {
    for (const reason of [
      "starting tree differs",
      "diff did not apply",
      "final tree differs",
      "no reward",
      "time limit",
      "out of memory",
      "network not in the required state",
      "git refused the project directory",
    ]) {
      expect(pytest({ grader: grader({ outcome: "failed", reason }) }).reason).toBe(
        reason as never
      );
    }
  });

  test("says when there is no record, or an unknown reason in it", () => {
    expect(pytest({ grader: undefined }).reason).toBe(NO_RECORD);
    const odd = grader({ outcome: "failed", reason: "something else" });
    expect(pytest({ grader: odd }).reason).toBe(NO_RECORD);
  });

  test("says when the reward cannot be read", () => {
    for (const [rewardFile, rewardText] of [
      ["reward.txt", ""],
      ["reward.txt", "NaN"],
      ["reward.txt", "0x1"],
      ["reward.json", "{}"],
      ["reward.json", "1"],
      ["reward.json", '{"a":1,"b":0}'],
      ["reward.json", '{"reward":"1"}'],
      ["reward.json", '{"reward":1'],
    ] as const) {
      const record = grader({ rewardFile, rewardText });
      expect(pytest({ grader: record }).reason).toBe("reward unreadable");
    }
    expect(parseReward("reward.txt", " 1.0 \n")).toEqual({ reward: 1 });
  });
});

describe("parseRecord", () => {
  test("accepts only a version 1 record of the asked role", () => {
    const text = JSON.stringify({ v: 1, ...grader() });
    expect(parseRecord(text, "grader")?.rewardText).toBe("1");
    expect(parseRecord(text, "worker")).toBeUndefined();
    expect(parseRecord(text.replace(/"}$/, ""), "grader")).toBeUndefined();
    expect(parseRecord(undefined, "grader")).toBeUndefined();
  });
});
