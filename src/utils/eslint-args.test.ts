import { describe, expect, test } from "bun:test";
import project from "../../minsky.json";
import staged from "../../.lintstagedrc.json";
import { eslintArgs, eslintCommand, lintProjectRoot } from "./eslint-args";

test("local project checks and staged fixes run ESLint with Bun", () => {
  expect(project.workflows.lint.jsonCommand).toBe("bunx --bun eslint . --format json");
  expect(project.workflows.lint.fixCommand).toBe("bunx --bun eslint . --fix");
  expect(staged["*.{ts,js}"][0]).toContain('bunx --no-install --bun eslint --fix "$@"');
});

const ROOT = "/workspace/target";
const FORMAT = ["--format", "json"];
const STRICT = "--max-warnings=0";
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

  test.each([[], [STRICT], ["--fix"]].map((scriptArgs) => ({ scriptArgs })))(
    "uses the installed ESLint with Bun for local scripts $scriptArgs",
    ({ scriptArgs }) => {
      expect(eslintCommand(ROOT, { scriptArgs }, {}, available)).toEqual([
        "bunx",
        "--no-install",
        "--bun",
        "eslint",
        ".",
        ...scriptArgs,
        ...(scriptArgs.includes("--fix") ? [] : ["--config", LOCAL_CONFIG]),
      ]);
    }
  );

  test("validation follows the project's runtime without executing its shell command", () => {
    const { jsonCommand } = project.workflows.lint;
    const lint = [".", ...FORMAT, "--config", LOCAL_CONFIG];
    expect(eslintCommand(ROOT, { jsonCommand }, {}, available)).toEqual([
      "bunx",
      "--bun",
      "eslint",
      ...lint,
    ]);
    for (const other of [
      "bunx eslint . --format json",
      "other --bun eslint",
      "bunx --bun eslint-x",
    ]) {
      expect(eslintCommand(ROOT, { jsonCommand: other }, {}, available)).toEqual([
        "bunx",
        "eslint",
        ...lint,
      ]);
    }
    expect(eslintCommand(ROOT, { jsonCommand }, { CI: "1" }, available)).toEqual([
      "bunx",
      "eslint",
      ".",
      ...FORMAT,
    ]);
  });

  test.each([[], FORMAT, [STRICT, ...FORMAT]].map((args) => ({ args })))(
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

  test("malformed project commands cannot prevent validation", () => {
    const jsonCommand = JSON.parse('{"toString":false}');
    expect(eslintCommand(ROOT, { jsonCommand }, {}, available)).toEqual([
      "bunx",
      "eslint",
      ".",
      ...FORMAT,
      "--config",
      LOCAL_CONFIG,
    ]);
  });

  test.each(["4", "auto"])("preserves the default launcher for %s workers", (workers) => {
    for (const flag of [["--concurrency", workers], [`--concurrency=${workers}`]]) {
      const scriptArgs = [STRICT, ...flag];
      expect(eslintCommand(ROOT, { scriptArgs }, {}, available)).toEqual([
        "bunx",
        "--no-install",
        "eslint",
        ".",
        ...scriptArgs,
      ]);
    }
  });

  test.each(["off", "1"])("runs explicit serial mode %s on Bun", (mode) => {
    const scriptArgs = ["--concurrency", mode];
    expect(eslintCommand(ROOT, { scriptArgs }, {}, available)).toEqual([
      "bunx",
      "--no-install",
      "--bun",
      "eslint",
      ".",
      ...scriptArgs,
    ]);
  });

  test.each([
    ["/elsewhere/reviewer", `${ROOT}/services/reviewer`, ROOT],
    [`${ROOT}/external`, "/outside/package", "/outside"],
  ])("discovers the project at the physical target of %s", (link, target, expected) => {
    const canonical = (path: string) => (path === link ? target : path);
    const inFixture = (path: string) => [`${ROOT}/minsky.json`, "/outside/.git"].includes(path);
    expect(lintProjectRoot(link, inFixture, canonical)).toBe(expected);
  });

  test("uses the enclosing lint project without changing a nested lint target", () => {
    const noLinks = (path: string) => path;
    const nested = `${ROOT}/services/reviewer`;
    const inFixture = (path: string) =>
      [`${ROOT}/minsky.json`, `${nested}/package.json`].includes(path);
    expect(lintProjectRoot(nested, inFixture, noLinks)).toBe(ROOT);
    expect(eslintCommand(nested, project.workflows.lint, {}, inFixture)).toEqual([
      "bunx",
      "--bun",
      "eslint",
      ".",
      ...FORMAT,
    ]);
    expect(
      lintProjectRoot(nested, (path) => inFixture(path) || path === `${nested}/.git`, noLinks)
    ).toBe(nested);
    expect(
      lintProjectRoot(
        nested,
        (path) => inFixture(path) || path === `${nested}/minsky.json`,
        noLinks
      )
    ).toBe(nested);
    expect(lintProjectRoot("/unrelated/src", () => false, noLinks)).toBe("/unrelated/src");
  });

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
      STRICT,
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
    expect(eslintCommand(ROOT, { scriptArgs: args }, { CI: "true" }, available)).toEqual([
      "bunx",
      "--no-install",
      "eslint",
      ".",
      ...args,
    ]);
  });

  test("does not silently run an unsafe native cache or delete a custom cache", () => {
    expect(() => eslintArgs(ROOT, ["--cache"], {}, available)).toThrow("--cache");
    expect(() =>
      eslintArgs(ROOT, ["--cache=true", "--cache-location", "local"], {}, available)
    ).toThrow("--cache");
  });
});
