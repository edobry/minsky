/** What `status` says when a part that is needed is not named at all. */
import { describe, expect, test } from "bun:test";
import type { BehaviorStatus, PartStatus } from "@minsky/domain/rules/behaviors";
import { renderStatus } from "./render";

const part: PartStatus = { label: "a part", file: "a-file", found: true, detail: "" };

const status = (over: Partial<BehaviorStatus>): BehaviorStatus => ({
  name: "sample",
  location: ".minsky/behaviors/sample/BEHAVIOR.md",
  guidance: [part],
  checks: [],
  tests: [],
  coverage: null,
  scenarios: [],
  measured: [],
  ...over,
});

const check = { ...part, claude: null, codex: "not listed" as const, preCommit: null };

describe("the status of a behavior that lacks a part it needs", () => {
  test("says tests NOT FOUND where a check has no test", () => {
    const text = renderStatus([status({ checks: [check] })]);
    expect(text).toContain("sample: guidance found, check found, tests NOT FOUND");
  });

  test("says scenario NOT FOUND where there is no check and no scenario", () => {
    for (const tests of [[], [part]]) {
      const text = renderStatus([status({ tests })]);
      expect(text).toContain("check none");
      expect(text).toContain("scenario NOT FOUND");
    }
  });

  test("says none for check and tests of a behavior a scenario tests", () => {
    const text = renderStatus([status({ scenarios: [part] })]);
    expect(text).toContain("sample: guidance found, check none, tests none, scenario found");
  });
});
