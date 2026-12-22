/**
 * @fileoverview Tests for what no-jest-patterns reports. It rewrites nothing.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-jest-patterns.js";
import { RuleTester } from "eslint";

const tester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});

const filename = "a.test.ts";

/** RuleTester fails on any offered fix, since the rule is not marked fixable. */
const reported = (code, ...messageIds) => ({
  code,
  filename,
  errors: messageIds.map((messageId) => ({ messageId })),
  output: null,
});

tester.run("no-jest-patterns", rule, {
  valid: [{ code: 'jest.mock("./x");', filename: "a.ts" }],
  invalid: [
    reported('import jest from "jest";', "jestImport"),
    reported('import { expect } from "@jest/globals";', "jestImport"),
    reported("run(jest.fn());", "jestFn"),
    reported('import { mock } from "bun:test";\nrun(jest.fn((x) => x));', "jestFn"),
    // A declaration is reported by both visitors.
    reported("const a = jest.fn();", "jestFn", "jestFn"),
    reported('jest.mock("./x", () => ({}));', "jestMock"),
    reported('const x = jest.mock("./x");', "jestMock", "jestMock"),
    reported('jest.spyOn(obj, "method");', "jestSpyOn"),
    reported("fake.mockImplementation(() => 1);", "mockImplementation"),
    reported("createMock().mockImplementation(() => 1);", "mockImplementation"),
    reported("fake.mockReturnValue(1);", "mockReturnValue"),
    reported("createMock().mockReturnValue(1);", "mockReturnValue"),
    reported("fake.mockResolvedValue(1);", "mockResolvedValue"),
    reported("createMock().mockResolvedValue(1);", "mockResolvedValue"),
    reported("fake.mockRejectedValue(new Error());", "mockRejectedValue"),
    reported("createMock().mockRejectedValue(new Error());", "mockRejectedValue"),
    reported("fake.mockResolvedValueOnce(1);", "mockResolvedValue"),
    reported("fake[mockResolvedValueOnce](1);", "mockResolvedValue"),
    reported("fake.mockRejectedValueOnce(new Error());", "mockRejectedValue"),
  ],
});
