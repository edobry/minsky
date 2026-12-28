#!/usr/bin/env bun
import { eslintArgs } from "../src/utils/eslint-args";
import { machineLintPlaces, runInLintPlace } from "../src/utils/machine-slots";

const { result, waitedForPlaceMs, ranWithoutPlace, priorityUnavailable } = await runInLintPlace(
  machineLintPlaces(),
  () =>
    Bun.spawn(["bunx", "--no-install", "eslint", ...eslintArgs(process.cwd(), Bun.argv.slice(2))], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited,
  undefined,
  () => console.error("Waiting for a free ESLint place on this machine")
);
if (priorityUnavailable) {
  console.error("ESLint merge priority unavailable, using ordinary admission");
}
if (ranWithoutPlace && ranWithoutPlace !== "not-limited") {
  console.error(`ESLint ran without a place (${ranWithoutPlace}) after ${waitedForPlaceMs} ms`);
} else if (waitedForPlaceMs >= 1000) {
  console.error(`ESLint waited ${waitedForPlaceMs} ms for a place`);
}
process.exitCode = result;
