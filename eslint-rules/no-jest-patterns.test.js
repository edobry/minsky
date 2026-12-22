/**
 * @fileoverview Tests for the jest.mock() handling of no-jest-patterns (mt#5838).
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-jest-patterns.js";
import { RuleTester } from "eslint";

const tester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});

const filename = "a.test.ts";

tester.run("no-jest-patterns", rule, {
  valid: [{ code: 'jest.mock("./x");', filename: "a.ts" }],
  invalid: [
    // Reported, with no rewrite (`output: null`): there is no mechanical replacement.
    {
      code: 'jest.mock("./x", () => ({}));',
      filename,
      errors: [{ messageId: "jestMock" }],
      output: null,
    },
    // A declaration is reported by both visitors, and neither rewrites it.
    {
      code: 'const x = jest.mock("./x");',
      filename,
      errors: [{ messageId: "jestMock" }, { messageId: "jestMock" }],
      output: null,
    },
  ],
});
