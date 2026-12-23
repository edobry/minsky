/** The lines that the quick check prints, and the exit code that it ends with. */
import { expect, test } from "bun:test";
import type { CommitCheck } from "./commit";
import { describe, exitCode, sayEvent } from "./say";
import type { FirstVerdict } from "./steps";

const SELECTION: CommitCheck["selection"] = {
  ...{ everything: [], tests: ["a.test.ts", "b.test.ts"], reached: 1, always: 1 },
  ...{ bySteps: [0, 1], atLoad: 1, lint: 2, format: 2, filesRead: 0 },
};
const PASSED: FirstVerdict = { verdict: "pass", ms: 12_340, testFiles: 36, failed: [] };
const FAILED: FirstVerdict = {
  ...{ verdict: "fail", ms: 9_870, testFiles: 36 },
  failed: [
    { check: "tests", file: "src/a.test.ts", details: ["a > adds up"] },
    { check: "types", file: "src/a.ts", details: ["line 3: TS2322: Wrong."] },
  ],
};

const check = (more: Partial<CommitCheck>): CommitCheck => ({
  ...{ head: "0a03c1611aaaa", verdict: "pass", failures: [], notes: [], parts: [] },
  selection: SELECTION,
  ...more,
});

test("a whole check ends with 0, 1 or 2, as before", () => {
  expect(exitCode(check({ verdict: "pass", first: FAILED }))).toBe(0);
  expect(exitCode(check({ verdict: "fail", first: PASSED }))).toBe(1);
  expect(exitCode(check({ verdict: "no-result" }))).toBe(2);
});

test("first only never ends with the code of a whole pass or a whole failure", () => {
  const only = { verdict: "no-result", firstOnly: true } as const;
  expect(exitCode(check({ ...only, first: PASSED }))).toBe(3);
  expect(exitCode(check({ ...only, first: FAILED }))).toBe(4);
  expect(exitCode(check({ ...only, first: { ...PASSED, verdict: "no-result" } }))).toBe(2);
  // Stopped before step 1 was done.
  expect(exitCode(check(only))).toBe(2);
});

test("the line of the first verdict has its seconds, and what runs after it", () => {
  expect(sayEvent({ kind: "first", first: PASSED, left: 317, everything: [] })).toBe(
    "first verdict after 12.3 s: pass (36 test files of step 1, types, lint, format). " +
      "317 test files run now for the final verdict."
  );
});

test("when no test loads what changed, the line of the first verdict says where it is from", () => {
  const first = { ...PASSED, testFiles: 0 };
  expect(sayEvent({ kind: "first", first, left: 40, everything: [] })).toBe(
    "first verdict after 12.3 s: pass (0 test files of step 1, types, lint, format). " +
      "No test loads what changed, so this is from the type checks, lint and format alone. " +
      "40 test files run now for the final verdict."
  );
  expect(sayEvent({ kind: "first", first: PASSED, left: 40, everything: [] })).not.toContain(
    "No test loads"
  );
});

test("one test file is one test file", () => {
  const first = { ...PASSED, testFiles: 1 };
  expect(sayEvent({ kind: "first", first, left: 1, everything: [] })).toBe(
    "first verdict after 12.3 s: pass (1 test file of step 1, types, lint, format). " +
      "1 test file runs now for the final verdict."
  );
});

test("a failing first verdict names what failed, and says that it is not the last word", () => {
  const line = sayEvent({ kind: "first", first: FAILED, left: 10, everything: [] });
  expect(line).toContain("first verdict after 9.9 s: fail: tests src/a.test.ts, types src/a.ts");
  expect(line).toContain("A failing test runs again alone");
});

test("when every test runs, the line of the first verdict says that it says little", () => {
  const everything = ["package.json changed: the packages"];
  expect(sayEvent({ kind: "first", first: PASSED, left: 3000, everything })).toContain(
    "Every test runs, so the selection is in doubt and this says little."
  );
});

test("first only: the line says that nothing ran after it", () => {
  expect(sayEvent({ kind: "first", first: PASSED, left: 0, everything: [] })).toContain(
    "Nothing ran after it."
  );
});

test("a failing test has a line of its own, with its step and the seconds", () => {
  const event = { kind: "failure", step: 1, zone: "UTC", file: "src/a.test.ts" } as const;
  expect(sayEvent({ ...event, test: "a > adds up", ms: 3_210 })).toBe(
    "failed in step 1 after 3.2 s (UTC): src/a.test.ts: a > adds up"
  );
});

test("the result starts with the final verdict and its seconds, and names the first one", () => {
  const lines = describe(check({ verdict: "fail", first: PASSED }), 150_200).split("\n");
  expect(lines[0]).toBe("fail for 0a03c1611 after 150.2 s");
  expect(lines).toContain("  first verdict: pass after 12.3 s");
});

test("a failure that only step 2 found says so", () => {
  const failures = [
    { check: "tests", file: "src/lazy.test.ts", details: ["lazy > loads"], step: 2 as const },
    { check: "tests", file: "src/a.test.ts", details: ["a > adds up"], step: 1 as const },
  ];
  const text = describe(check({ verdict: "fail", first: PASSED, failures }));
  expect(text).toContain("  tests src/lazy.test.ts: lazy > loads (found in step 2 only)");
  expect(text).toContain("  tests src/a.test.ts: a > adds up\n");
});

test("first only: the result says so in its first line and lists what step 1 found", () => {
  const text = describe(check({ verdict: "no-result", firstOnly: true, first: FAILED }), 9_900);
  expect(text.split("\n")[0]).toBe(
    "first verdict only for 0a03c1611: fail after 9.9 s. The other tests did not run."
  );
  expect(text).toContain("  tests src/a.test.ts: a > adds up");
  expect(text).not.toContain("no-result for");
});
