/**
 * @fileoverview Tests for no-skipped-tests ESLint rule
 *
 * Verifies that the rule flags describe.skip(), it.skip(), test.skip(),
 * test.todo(), it.todo(), and describe.todo() in test files, while leaving
 * non-test files and regular active tests untouched.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-skipped-tests.js";
import { describe, expect, test } from "bun:test";
import { ESLint, RuleTester } from "eslint";

const TEST_FILENAME = "src/domain/example.test.ts";
const SPEC_FILENAME = "src/domain/example.spec.ts";
const NON_TEST_FILENAME = "src/domain/example.ts";

describe("no-skipped-tests in the repository ESLint configuration", () => {
  const eslint = new ESLint();
  const ruleId = "custom/no-skipped-tests";
  const testFiles = [
    TEST_FILENAME,
    SPEC_FILENAME,
    "src/cockpit/web/App.test.tsx",
    "src/cockpit/web/App.spec.tsx",
    "src/domain/example.test.js",
    "src/domain/example.spec.js",
    "src/domain/example.test.jsx",
    "src/domain/example.spec.jsx",
  ];

  for (const filePath of [...testFiles, NON_TEST_FILENAME]) {
    for (const method of ["test.skip", "test.todo", "test"]) {
      const forbidden = filePath !== NON_TEST_FILENAME && method !== "test";
      test(`${forbidden ? "rejects" : "allows"} ${method} in ${filePath}`, async () => {
        const body = filePath.endsWith("x") ? "<span />" : "42";
        const [result] = await eslint.lintText(`${method}("example", () => ${body});`, {
          filePath,
        });
        // An ignored path or parser error cannot stand in for a clean control.
        expect(result.messages.filter((message) => !message.ruleId || message.fatal)).toEqual([]);
        const diagnostics = result.messages.filter((message) => message.ruleId === ruleId);
        expect(diagnostics.map((message) => message.severity)).toEqual(forbidden ? [2] : []);
      });
    }
  }
});

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
  },
});

//------------------------------------------------------------------------------
// Tests
//------------------------------------------------------------------------------

ruleTester.run("no-skipped-tests", rule, {
  valid: [
    // Non-test files are ignored entirely
    {
      code: "describe.skip('ignored in non-test file', () => {});",
      filename: NON_TEST_FILENAME,
    },

    // Active describe/it/test — no .skip or .todo
    {
      code: "describe('suite', () => { it('test', () => {}); });",
      filename: TEST_FILENAME,
    },
    {
      code: "test('passing', () => {});",
      filename: TEST_FILENAME,
    },
    {
      code: "it('passing', () => {});",
      filename: TEST_FILENAME,
    },

    // .skip/.todo on objects that are NOT describe/it/test
    {
      code: "myRunner.skip('not a test object');",
      filename: TEST_FILENAME,
    },
    {
      code: "myRunner.todo('not a test object');",
      filename: TEST_FILENAME,
    },

    // Standalone skip/todo identifiers (not member expressions)
    {
      code: "const skip = () => {}; skip();",
      filename: TEST_FILENAME,
    },
    {
      code: "const todo = () => {}; todo('not flagged');",
      filename: TEST_FILENAME,
    },

    // .spec.ts files are also test files, but active tests are fine
    {
      code: "describe('spec suite', () => { test('spec test', () => {}); });",
      filename: SPEC_FILENAME,
    },
  ],

  invalid: [
    // describe.skip in .test.ts file
    {
      code: "describe.skip('skipped suite', () => {});",
      filename: TEST_FILENAME,
      errors: [{ messageId: "skippedTest", data: { object: "describe" } }],
    },

    // it.skip in .test.ts file
    {
      code: "it.skip('skipped test', () => {});",
      filename: TEST_FILENAME,
      errors: [{ messageId: "skippedTest", data: { object: "it" } }],
    },

    // test.skip in .test.ts file
    {
      code: "test.skip('skipped test', () => {});",
      filename: TEST_FILENAME,
      errors: [{ messageId: "skippedTest", data: { object: "test" } }],
    },

    // test.todo in .test.ts file
    {
      code: "test.todo('unimplemented');",
      filename: TEST_FILENAME,
      errors: [{ messageId: "todoTest", data: { object: "test" } }],
    },

    // it.todo in .test.ts file
    {
      code: "it.todo('unimplemented');",
      filename: TEST_FILENAME,
      errors: [{ messageId: "todoTest", data: { object: "it" } }],
    },

    // describe.todo in .test.ts file
    {
      code: "describe.todo('unimplemented suite');",
      filename: TEST_FILENAME,
      errors: [{ messageId: "todoTest", data: { object: "describe" } }],
    },

    // describe.skip in .spec.ts file
    {
      code: "describe.skip('skipped suite', () => {});",
      filename: SPEC_FILENAME,
      errors: [{ messageId: "skippedTest", data: { object: "describe" } }],
    },

    // test.todo in .spec.ts file
    {
      code: "test.todo('unimplemented');",
      filename: SPEC_FILENAME,
      errors: [{ messageId: "todoTest", data: { object: "test" } }],
    },

    // Multiple violations in one file
    {
      code: "describe.skip('s1', () => {}); test.todo('t1');",
      filename: TEST_FILENAME,
      errors: [
        { messageId: "skippedTest", data: { object: "describe" } },
        { messageId: "todoTest", data: { object: "test" } },
      ],
    },
  ],
});
