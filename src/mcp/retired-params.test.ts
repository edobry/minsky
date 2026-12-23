import { describe, expect, test } from "bun:test";
import { enforceDeclaredParams } from "./command-mapper";

const TOOL = "session.pr.merge";
const OLD = "acceptStaleReviewerSilence";

describe("a removed merge parameter (mt#5972)", () => {
  test("is refused with what to do instead", () => {
    expect(() => enforceDeclaredParams(TOOL, { [OLD]: true }, new Set(["task"]))).toThrow(
      /was removed \(mt#5972\).*Leave the pull request open/
    );
  });

  test("gets the ordinary unknown-parameter message on another tool", () => {
    expect(() => enforceDeclaredParams("tasks.get", { [OLD]: true }, new Set(["task"]))).toThrow(
      /Unknown parameter.*Known parameters: task/
    );
  });

  test("stays refused when unknown parameters are allowed through", () => {
    const prior = process.env.MINSKY_MCP_ALLOW_UNKNOWN_PARAMS;
    process.env.MINSKY_MCP_ALLOW_UNKNOWN_PARAMS = "1";
    try {
      expect(() => enforceDeclaredParams(TOOL, { [OLD]: false }, new Set(["task"]))).toThrow(OLD);
    } finally {
      if (prior === undefined) delete process.env.MINSKY_MCP_ALLOW_UNKNOWN_PARAMS;
      else process.env.MINSKY_MCP_ALLOW_UNKNOWN_PARAMS = prior;
    }
  });
});
