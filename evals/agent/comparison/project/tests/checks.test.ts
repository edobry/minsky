import { expect, test } from "bun:test";
import { buildChecks, runChecks } from "../src/checks";

test("a lockfile older than the package file fails lockfile-fresh", () => {
  expect(runChecks(buildChecks(200, 100, "made-up"))).toEqual(["lockfile-fresh"]);
});

test("a fresh lockfile and a name pass every check", () => {
  expect(runChecks(buildChecks(100, 200, "made-up"))).toEqual([]);
});

test("a project without a name fails has-name", () => {
  expect(runChecks(buildChecks(100, 200, ""))).toEqual(["has-name"]);
});
