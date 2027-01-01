import { describe, expect, test } from "bun:test";
import { refuseConfiguration } from "../src/missed-faults-replay";
import { REPLAY_RESULT_VERSION, RUN_FILE } from "../src/missed-faults-scoring";
import { memoryStore } from "../src/test-helpers/memory-replay-store";
import { describeRuns } from "./compare-missed-faults";
import { parseReplayArgs, readPullRequestTexts, replayConfig } from "./replay-missed-faults";

const TEXT = { title: "t", body: "b", branchName: "topic", baseBranch: "main" };
const targets = [1, 2].map((prNumber) => ({ prNumber, mergeCommit: "a".repeat(40) }));

describe("parseReplayArgs", () => {
  test("calls no model unless --execute is given, which needs a label and a model", () => {
    expect(parseReplayArgs([]).execute).toBe(false);
    expect(() => parseReplayArgs(["--execute", "--label", "a"])).toThrow("--model");
    expect(() => parseReplayArgs(["--execute", "--model", "m"])).toThrow("--label");
  });

  test("reads the narrowing flags and refuses values they cannot have", () => {
    const args = parseReplayArgs(["--limit", "5", "--only", "7", "--only", "8"]);
    expect(args).toMatchObject({ limit: 5, only: [7, 8] });
    expect(() => parseReplayArgs(["--limit", "0"])).toThrow("--limit");
    expect(() => parseReplayArgs(["--only", "x"])).toThrow("--only");
    expect(() => parseReplayArgs(["--label", "../x"])).toThrow("label");
    expect(() => parseReplayArgs(["--exceute"])).toThrow();
  });
});

describe("replayConfig", () => {
  test("reviews on the subscription, and any other provider is refused", () => {
    expect(refuseConfiguration(replayConfig(parseReplayArgs([])))).toBeNull();
    for (const provider of ["openai", "google"]) {
      const config = replayConfig(parseReplayArgs(["--provider", provider]));
      expect(refuseConfiguration(config)).toContain("API key");
    }
  });
});

describe("readPullRequestTexts", () => {
  test("reads each pull request once and keeps it", async () => {
    const store = memoryStore();
    const fetched: number[] = [];
    const connect = async () => async (prNumber: number) => {
      fetched.push(prNumber);
      return TEXT;
    };
    await readPullRequestTexts(targets, store, connect);
    const second = await readPullRequestTexts(targets, store, connect);
    expect(fetched).toEqual([1, 2]);
    expect(second.texts.get(2)).toEqual(TEXT);
  });

  test("reports what is missing without a token, or after an error", async () => {
    const noToken = await readPullRequestTexts(targets, memoryStore(), async () => null);
    expect(noToken.texts.size).toBe(0);
    expect(noToken.problem).toContain("no GitHub token");

    const broken = await readPullRequestTexts(targets, memoryStore(), async () => async (pr) => {
      if (pr === 2) throw new Error("HTTP 500");
      return TEXT;
    });
    expect([...broken.texts.keys()]).toEqual([1]);
    expect(broken.problem).toContain("HTTP 500");
  });
});

describe("describeRuns", () => {
  const info = {
    version: REPLAY_RESULT_VERSION,
    label: "base",
    provider: "anthropic",
    model: "model-x",
    effort: "medium",
    corpusHash: "hash",
    settingsHash: "s",
    startedAt: "2026-01-02T03:04:05.000Z",
  };
  const run = { label: "base", store: memoryStore({ [RUN_FILE]: JSON.stringify(info) }) };

  test("scores one run and compares two", () => {
    const corpus = { rows: [], hash: "hash" };
    // The score now explains the limits of location matching before either width.
    expect(describeRuns([run], corpus)).toContain(
      "base: anthropic model-x, effort medium\n" +
        "A location match can concern a different issue. A finding elsewhere can describe the same " +
        "issue. Neither width sets a lower or upper bound on actual detection.\nNarrow"
    );
    expect(describeRuns([run, run], corpus)).toContain("Rows scored in both runs: 0");
  });

  test("says what sets the two runs apart", () => {
    const store = memoryStore({
      [RUN_FILE]: JSON.stringify({ ...info, model: "model-y", settingsHash: "t" }),
    });
    const text = describeRuns([run, { label: "other", store }], { rows: [], hash: "hash" });
    expect(text).toContain("The runs differ in: model, output schema or file tools");
  });

  test("refuses an unknown label and a run over another corpus", () => {
    const corpus = { rows: [], hash: "other" };
    expect(() => describeRuns([run], corpus)).toThrow("another version of the corpus");
    expect(() => describeRuns([{ label: "x", store: memoryStore() }], corpus)).toThrow('"x"');
  });
});
