#!/usr/bin/env bun
// The growth gate when GitHub does not give a pull request's file list (mt#6342).
//
// `gh` is a stub passed in as `exec`: nothing here reaches GitHub or a checkout.

import { describe, test, expect } from "bun:test";
import {
  evaluateGrowthGate,
  GROWTH_THRESHOLD_BYTES,
  OVERRIDE_ENV_VAR,
} from "./require-growth-justification-before-merge";
import type { GrowthGateDeps } from "./require-growth-justification-before-merge";
import { fetchPrContext, fetchPrFiles } from "./pr-context";
import type { ExecFn, ExecResult, PrFile } from "./pr-context";

const REPO = "example-org/example-repo";
const TARGET = { repo: REPO, task: "mt#1", repoDir: "/made-up/checkout" };
const PR_NUMBER = 42;
const STDERR_503 = "HTTP 503: Service Unavailable";
const PLAIN_FILE: PrFile = { filename: "src/a.ts", status: "modified" };
const RULE_FILE: PrFile = { filename: ".minsky/rules/made-up.mdc", status: "modified" };

function answer(stdout: string): ExecResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

const UNAVAILABLE: ExecResult = { exitCode: 1, stdout: "", stderr: STDERR_503, timedOut: false };

function listOf(...files: PrFile[]): ExecResult {
  return answer(JSON.stringify(files));
}

/** A forge whose file-list call gives `lists` in turn, repeating the last one. */
function stubForge(
  lists: ExecResult[],
  body = "A body."
): { exec: ExecFn; listCalls: () => number } {
  let calls = 0;
  const exec: ExecFn = (cmd) => {
    const line = cmd.join(" ");
    if (line.startsWith("gh pr list")) {
      return answer(
        JSON.stringify({
          number: PR_NUMBER,
          title: "A title",
          body,
          headSha: "head0000",
          baseBranch: "main",
        })
      );
    }
    if (line.includes(`/pulls/${PR_NUMBER}/files`)) {
      const result = lists[Math.min(calls, lists.length - 1)];
      calls++;
      return result ?? UNAVAILABLE;
    }
    if (line.includes("/compare/")) return answer("base0000");
    return { exitCode: 1, stdout: "", stderr: `unexpected command: ${line}`, timedOut: false };
  };
  return { exec, listCalls: () => calls };
}

/** A measurement in which the always-loaded file grows past the threshold. */
const grown: GrowthGateDeps["measure"] = () => ({
  ok: true,
  head: { bytes: GROWTH_THRESHOLD_BYTES + 100, perRuleViolations: [] },
  base: { bytes: 0, perRuleViolations: [] },
  elapsedMs: 1,
});

function reasonOf(verdict: ReturnType<typeof evaluateGrowthGate>): string {
  return JSON.stringify(verdict.output ?? {});
}

describe("the second ask and what follows it", () => {
  test("gives the list at least the time the first ask had, and the merge-base lookup less", () => {
    const limits: Array<[string, number | undefined]> = [];
    const forge = stubForge([UNAVAILABLE, listOf(RULE_FILE)]);
    const exec: ExecFn = (cmd, opts) => {
      limits.push([cmd[2] ?? "", opts?.timeout]);
      return forge.exec(cmd, opts);
    };

    evaluateGrowthGate(TARGET, { exec, measure: grown });

    const lists = limits.filter(([path]) => path.endsWith("/files")).map(([, limit]) => limit);
    expect(lists).toEqual([15000, 15000]);
    const base = limits.find(([path]) => path.includes("/compare/"));
    expect(base?.[1]).toBe(5000);
  });
});

describe("file list not given, twice", () => {
  const forge = stubForge([UNAVAILABLE]);
  const verdict = evaluateGrowthGate(TARGET, { exec: forge.exec, measure: grown });

  test("refuses, and does not report `decided`", () => {
    expect(verdict.decision).toBe("deny");
    expect(verdict.outcome).toBe("crashed");
    expect(forge.listCalls()).toBe(2);
  });

  test("says it could not look, why, and names the override", () => {
    const reason = reasonOf(verdict);
    expect(reason).toContain(`could not look at which files PR #${PR_NUMBER} changes`);
    expect(reason).toContain(STDERR_503);
    expect(reason).toContain(`${OVERRIDE_ENV_VAR}=1`);
  });

  test("lets a body with a size-budget justification through, still not `decided`", () => {
    const justified = stubForge([UNAVAILABLE], "Size-budget justification: needed every turn.");
    const passed = evaluateGrowthGate(TARGET, { exec: justified.exec, measure: grown });
    expect(passed.decision).toBe("warn");
    expect(passed.outcome).toBe("crashed");
    expect(reasonOf(passed)).toContain(STDERR_503);
  });
});

describe("file list not given once, then given", () => {
  for (const [name, list] of [
    ["a rule file", RULE_FILE],
    ["no rule file", PLAIN_FILE],
  ] as const) {
    test(`decides as with a first-time answer: ${name}`, () => {
      const first = stubForge([listOf(list)]);
      const retried = stubForge([UNAVAILABLE, listOf(list)]);
      const expected = evaluateGrowthGate(TARGET, { exec: first.exec, measure: grown });
      const actual = evaluateGrowthGate(TARGET, { exec: retried.exec, measure: grown });
      expect(actual).toEqual(expected);
      expect(actual.outcome).toBe("decided");
      expect(retried.listCalls()).toBe(2);
    });
  }
});

describe("file list given the first time", () => {
  test("with no rule file is allowed without asking again", () => {
    const forge = stubForge([listOf(PLAIN_FILE)]);
    expect(evaluateGrowthGate(TARGET, { exec: forge.exec, measure: grown })).toEqual({
      decision: "allow",
      outcome: "decided",
    });
    expect(forge.listCalls()).toBe(1);
  });

  test("that is empty is a list, not a failure", () => {
    const forge = stubForge([listOf()]);
    expect(evaluateGrowthGate(TARGET, { exec: forge.exec, measure: grown }).decision).toBe("allow");
    expect(forge.listCalls()).toBe(1);
  });
});

describe("fetchPrFiles says when the list is not whole", () => {
  const read = (result: ExecResult) => fetchPrFiles(REPO, PR_NUMBER, { exec: () => result });

  test("a failed call gives the exit code and stderr", () => {
    expect(read(UNAVAILABLE).failure).toBe(`gh api exited 1: ${STDERR_503}`);
  });

  test("a call that timed out says so", () => {
    expect(read({ ...UNAVAILABLE, stderr: "", timedOut: true }).failure).toBe(
      "gh api timed out: (no stderr)"
    );
  });

  test("no output, and a page that cannot be read, are failures", () => {
    expect(read(answer("")).failure).toBeDefined();
    const cut = read(answer(`${JSON.stringify([PLAIN_FILE])}\n[{"filename":`));
    expect(cut.failure).toBeDefined();
    expect(cut.files).toEqual([PLAIN_FILE]);
  });

  test("a list that is not whole carries a warning too", () => {
    const cut = read(answer(`${JSON.stringify([PLAIN_FILE])}\n[{"filename":`));
    expect(cut.warning).toContain("not a whole file list");
    expect(read(answer("")).warning).toContain("not a whole file list");
  });

  test("a line that is not a page makes the list not whole", () => {
    const page = JSON.stringify([PLAIN_FILE]);
    for (const line of ["gh: a notice", '{"message":"Not Found"}', "  [cut"]) {
      const result = read(answer(`${page}\n${line}\n${page}`));
      expect(result.failure).toBeDefined();
      expect(result.files).toEqual([PLAIN_FILE, PLAIN_FILE]);
    }
    expect(read(answer(`${page}\n\n${page}\n`)).failure).toBeUndefined();
  });

  test("one page and several pages are whole lists", () => {
    const page = JSON.stringify([PLAIN_FILE]);
    expect(read(answer(page)).failure).toBeUndefined();
    expect(read(answer(`${page}\n${page}`)).failure).toBeUndefined();
  });

  test("fetchPrContext carries the failure to the caller", () => {
    const context = fetchPrContext(REPO, {
      task: TARGET.task,
      exec: stubForge([UNAVAILABLE]).exec,
      include: { files: true },
    });
    expect(context).toMatchObject({ ok: true, filesFailure: `gh api exited 1: ${STDERR_503}` });
  });
});
