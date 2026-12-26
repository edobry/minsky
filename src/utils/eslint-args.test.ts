import { describe, expect, test } from "bun:test";
import { eslintArgs } from "./eslint-args";

const ROOT = "/workspace/target";
const FORMAT = ["--format", "json"];
const LOCAL_CONFIG = "eslint-rules/cached-config.js";

describe("ESLint arguments", () => {
  const available = (file: string) =>
    [
      LOCAL_CONFIG,
      "eslint.config.js",
      "node_modules/.bin/eslint",
      "node_modules/typescript/package.json",
      "eslint-rules/lint-inputs.js",
      "eslint-rules/lint-cache.js",
    ].some((name) => file === `${ROOT}/${name}`);

  test.each([[], FORMAT, ["--max-warnings=0", ...FORMAT]].map((args) => ({ args })))(
    "preserves full traversal and supported options $args",
    ({ args }) => {
      expect(eslintArgs(ROOT, args, {}, available)).toEqual([
        ".",
        ...args,
        "--config",
        LOCAL_CONFIG,
      ]);
    }
  );

  test("uses the checkout being checked, including older and nested workspaces", () => {
    expect(eslintArgs(ROOT, FORMAT, {}, () => false)).toEqual([".", ...FORMAT]);
    expect(
      eslintArgs(ROOT, FORMAT, {}, (file) => available(file) && !file.includes("typescript"))
    ).toEqual([".", ...FORMAT]);
    expect(eslintArgs(`${ROOT}/packages/domain`, FORMAT, {}, available)).toEqual([".", ...FORMAT]);
    expect(
      eslintArgs(ROOT, FORMAT, {}, (file) => available(file) || file.endsWith(".mjs"))
    ).toEqual([".", ...FORMAT]);
  });

  test.each(["--no-cache", "--fix", "--fix-dry-run", "--quiet", "--no-ignore", "src/"])(
    "leaves %s to ESLint without the cached config",
    (flag) => {
      const args = [flag, ...FORMAT];
      expect(eslintArgs(ROOT, args, {}, available)).toEqual([".", ...args]);
    }
  );

  test("leaves CI, user configs and legacy mode alone", () => {
    const args = ["--config", "other.js"];
    expect(eslintArgs(ROOT, args, {}, available)).toEqual([".", ...args]);
    for (const env of [{ CI: "1" }, { CI: "true" }, { ESLINT_USE_FLAT_CONFIG: "false" }]) {
      expect(eslintArgs(ROOT, FORMAT, env, available)).toEqual([".", ...FORMAT]);
    }
  });

  test.each(["off", "4"])("preserves the CI lint gate with concurrency %s", (workers) => {
    const args = [
      "--max-warnings=0",
      "--concurrency",
      workers,
      "--rule",
      "prettier/prettier: off",
      "--cache",
      "--cache-strategy",
      "content",
      "--cache-location",
      "node_modules/.cache/eslint/",
    ];
    expect(eslintArgs(ROOT, args, { CI: "true" }, available)).toEqual([".", ...args]);
  });

  test("does not silently run an unsafe native cache or delete a custom cache", () => {
    expect(() => eslintArgs(ROOT, ["--cache"], {}, available)).toThrow("--cache");
    expect(() =>
      eslintArgs(ROOT, ["--cache=true", "--cache-location", "local"], {}, available)
    ).toThrow("--cache");
  });
});
