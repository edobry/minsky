/**
 * @fileoverview Tests for custom/require-isolated-service-start (mt#5971).
 *
 * The first invalid cases are the calls that `smoke-staleness-drain.ts`,
 * `verify-local-daemon-command-surface.ts` and `verify-persistence-reboot-recovery.ts` made. The
 * valid ones are the forms the scripts use now.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./require-isolated-service-start.js";
import { RuleTester } from "eslint";
import * as tsParser from "@typescript-eslint/parser";

const tester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: "module" },
});

const HELPER = `import { createIsolatedServices } from "../src/utils/test-utils/isolated-services";`;
const errors = [{ messageId: "ownConfiguration" }];

tester.run("require-isolated-service-start", rule, {
  valid: [
    { name: "the helper's start", code: `${HELPER} services.start(["mcp", "start", "--http"]);` },
    {
      name: "the test helper's start",
      code: `import { isolatedMinsky } from "../../src/utils/test-utils/isolated-environment";
        const minsky = isolatedMinsky(); minsky.start(["mcp", "proxy"]);`,
    },
    {
      name: "a list handed to a function that uses the helper",
      code: `${HELPER} startServer(["cockpit", "start"], dir);`,
    },
    {
      name: "place() spread into the options",
      code: `${HELPER} Bun.spawn(["bun", CLI, "mcp", "start"], { ...services.place({ A: "1" }), stdin: "pipe" });`,
    },
    {
      name: "place() in a variable",
      code: `${HELPER} spawn("bun", [CLI, "mcp", "start"], { ...place, stdio: "ignore" });`,
    },
    {
      name: "a new environment with its own home folder",
      code: `Bun.spawn([exe, "mcp", "start"], { env: { HOME: home, PATH: "/usr/bin" } });`,
    },
    {
      name: "place() in a command object",
      code: `${HELPER} Bun.spawn({ cmd: ["bun", CLI, "mcp", "start"], ...services.place() });`,
    },
    { name: "another command", code: `spawn("bun", ["src/cli.ts", "mcp", "shim"]);` },
    { name: "the words apart", code: `const names = ["mcp", "shared", "start"];` },
  ],
  invalid: [
    { name: "no options", code: `spawn("bun", ["src/cli.ts", "mcp", "start"]);`, errors },
    {
      name: "options without an environment",
      code: `spawn("bun", ["src/cli.ts", "mcp", "start", ...args], { cwd: REPO });`,
      errors,
    },
    {
      name: "the inherited environment with a few changes",
      code: `spawn("bun", [CLI, "mcp", "start"], { env: { ...process.env, MINSKY_STATE_DIR: dir } });`,
      errors,
    },
    {
      name: "the inherited environment with another home folder",
      code: `spawn("bun", [CLI, "cockpit", "start"], { env: { ...process.env, HOME: home } });`,
      errors,
    },
    {
      name: "the helper imported, but not used for this call",
      code: `${HELPER} Bun.spawn(["bun", CLI, "ops", "start"], { env: process.env });`,
      errors,
    },
    {
      name: "an environment from somewhere else",
      code: `Bun.spawn(["bun", CLI, "mcp", "proxy"], { env });`,
      errors,
    },
    {
      name: "a list without the helper",
      code: `const argv = ["bun", CLI, "mcp", "start"];`,
      errors,
    },
    { name: "a command object", code: `Bun.spawn({ cmd: ["bun", CLI, "mcp", "start"] });`, errors },
    {
      name: "the helper imported, but not used for a command object",
      code: `${HELPER} Bun.spawn({ cmd: ["bun", CLI, "mcp", "start"], env });`,
      errors,
    },
    { name: "the reviewer", code: `Bun.spawn(["bun", "scripts/local-start.ts"]);`, errors },
  ],
});
