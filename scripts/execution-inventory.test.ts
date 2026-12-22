import { expect, test } from "bun:test";
import { classify, reconcile, parseRows } from "./execution-inventory";

const selected = { area: "hooks", route: "PR scope by repository check", runs: "1" };
const wrapper = "wrapper.test.ts";
const shared = "shared.test.ts";
const registration = {
  suite: "hooks",
  path: shared,
  reported_file: wrapper,
  title: "checks syntax",
  status: "pass",
  assertions: "0",
  observation: "RuleTester registration",
};
const inputs = [
  { ...selected, path: shared },
  { ...selected, path: wrapper, runs: "0" },
  { ...selected, path: "empty.test.ts", runs: "0", route: "main / empty file" },
];

test("a passing importer cannot hide an empty selection or double count a shared case", () => {
  const report = reconcile(inputs, [registration]);
  expect(report.files.map((row) => row.state)).toEqual(["observed", "importer", "empty"]);
  expect(report.files.flatMap((row) => row.cases)).toEqual([registration]);
  expect(report.externalAssertions).toBe(1);
});

test("missing evidence invalidates an apparent empty result", () => {
  const report = reconcile(inputs, []);
  expect(report.complete).toBe(false);
  expect(report.files.map((row) => row.state)).toEqual(["missing", "unknown", "unknown"]);
});

test("enabled failures do not count as default reviewer execution", () => {
  const marker = { ...selected, path: shared, route: "flags required inside reviewer" };
  const result = reconcile(
    [marker],
    [
      {
        ...registration,
        reported_file: shared,
        suite: "reviewer DB",
        status: "fail",
        observation: "",
      },
    ]
  );
  expect(result.files.map((row) => row.state)).toEqual(["disabled", "failed"]);
});

test("classifies missing source without inferring coverage", () => {
  expect(classify("export type X = number")).toBe("type-only-or-empty");
  expect(classify('export { x } from "./x"')).toBe("forwarding");
  expect(classify("export const unused = 42")).toBe("executable-candidate");
  expect(() => classify("const =")).toThrow();
});

test("reads quoted audit titles and rejects partial records", () => {
  expect(parseRows('path,title\r\na,"one, ""two""\nthree"\r\n')).toEqual([
    { path: "a", title: 'one, "two"\nthree' },
  ]);
  expect(() => parseRows("path,title\na")).toThrow();
});

test("a truncated process cannot establish emptiness even if the counts match", () => {
  const report = reconcile(inputs, [registration], false);
  expect(report.complete).toBe(false);
  expect(report.files[2]?.state).toBe("unknown");
});

test("a different suite cannot satisfy an expected registration", () => {
  const report = reconcile(inputs, [{ ...registration, suite: "main" }]);
  expect(report.complete).toBe(false);
  expect(report.unmatched).toHaveLength(1);
});

test("rejects a file export without its suite routing field", () => {
  expect(() => reconcile([{ path: shared, area: "hooks", runs: "1" }], [registration])).toThrow(
    "route"
  );
});

test("an enabled reviewer case cannot move into the disabled variant", () => {
  const marker = { ...selected, path: shared, route: "flags required inside reviewer" };
  const report = reconcile([marker], [{ ...registration, suite: "reviewer" }]);
  expect(report.complete).toBe(false);
  expect(report.mismatches).toEqual([shared]);
});

test("identical rows remain visible even if their total matches", () => {
  const report = reconcile(
    [{ ...selected, path: shared, runs: "2" }],
    [registration, { ...registration }]
  );
  expect(report.complete).toBe(false);
  expect(report.duplicates).toEqual([{ first: 0, repeat: 1 }]);
  expect(report.files[0]?.cases).toHaveLength(2);
  const distinct = reconcile(
    [{ ...selected, path: shared, runs: "2" }],
    [registration, { ...registration, reported_file: shared }]
  );
  expect(distinct.duplicates).toEqual([]);
  expect(distinct.complete).toBe(true);
});

test("a blank or unknown route cannot silently exclude a selected file", () => {
  for (const route of ["", "mistyped", "constructor"]) {
    expect(() => reconcile([{ ...selected, path: shared, route }], [registration])).toThrow(
      "route"
    );
  }
});
