/**
 * @fileoverview Tests for what no-jest-patterns reports and what it rewrites.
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

const bunMock = 'import { mock } from "bun:test";\n';
const jestFn = { messageId: "jestFn" };
// A declaration is reported by both jest.fn visitors.
const declared = [jestFn, jestFn];

/** A report with no rewrite. */
const reportOnly = (code, ...messageIds) => ({
  code,
  filename,
  errors: messageIds.map((messageId) => ({ messageId })),
  output: null,
});

tester.run("no-jest-patterns rewrites", rule, {
  valid: [],
  invalid: [
    // jest.fn: only the callee changes, so an implementation is kept.
    {
      code: `${bunMock}const a = jest.fn();`,
      filename,
      errors: declared,
      output: `${bunMock}const a = mock();`,
    },
    {
      code: `${bunMock}const a = jest.fn((x) => x + 1);`,
      filename,
      errors: declared,
      output: `${bunMock}const a = mock((x) => x + 1);`,
    },
    // No rewrite without Bun's `mock` in scope, or with an imported `jest`.
    reportOnly("const a = jest.fn();", "jestFn", "jestFn"),
    reportOnly('import { mock } from "./mine";\nrun(jest.fn());', "jestFn"),
    reportOnly('import { jest, mock } from "bun:test";\nrun(jest.fn());', "jestFn"),

    reportOnly('import jest from "jest";', "jestImport"),
    reportOnly('import { expect } from "@jest/globals";', "jestImport"),
    reportOnly("fake.mockImplementation(() => 1);", "mockImplementation"),
    reportOnly("createMock().mockImplementation(() => 1);", "mockImplementation"),
    reportOnly("fake.mockReturnValue(1);", "mockReturnValue"),
    reportOnly("createMock().mockReturnValue(1);", "mockReturnValue"),
    reportOnly("fake.mockResolvedValue(1);", "mockResolvedValue"),
    reportOnly("createMock().mockResolvedValue(1);", "mockResolvedValue"),
    reportOnly("fake.mockRejectedValue(new Error());", "mockRejectedValue"),
    reportOnly("createMock().mockRejectedValue(new Error());", "mockRejectedValue"),

    {
      code: "fake.mockResolvedValueOnce({ id: 1, tags: [-1] });",
      filename,
      errors: [{ messageId: "mockResolvedValue" }],
      output: "fake.mockImplementationOnce(() => Promise.resolve({ id: 1, tags: [-1] }));",
    },
    {
      code: "const v = 1;\nfake?.mockResolvedValueOnce(v);",
      filename,
      errors: [{ messageId: "mockResolvedValue" }],
      output: "const v = 1;\nfake?.mockImplementationOnce(() => Promise.resolve(v));",
    },
    {
      code: 'fake.mockRejectedValueOnce(new Error("no"));',
      filename,
      errors: [{ messageId: "mockRejectedValue" }],
      output: 'fake.mockImplementationOnce(() => Promise.reject(new Error("no")));',
    },
    // A value that could differ or not parse inside a later function is left alone.
    reportOnly("async () => fake.mockResolvedValueOnce(await load());", "mockResolvedValue"),
    reportOnly("fake.mockResolvedValueOnce(next());", "mockResolvedValue"),
    reportOnly("let v = 1;\nfake.mockResolvedValueOnce(v);", "mockResolvedValue"),
    reportOnly("fake.mockResolvedValueOnce();", "mockResolvedValue"),
    // prefer-promise-reject-errors rejects these as reasons.
    reportOnly('fake.mockRejectedValueOnce("no");', "mockRejectedValue"),
    reportOnly("fake.mockRejectedValueOnce(undefined);", "mockRejectedValue"),
    reportOnly("fake.mockRejectedValueOnce();", "mockRejectedValue"),
  ],
});
