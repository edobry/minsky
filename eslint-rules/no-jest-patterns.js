/**
 * @fileoverview ESLint rule to prevent Jest patterns and encourage Bun test patterns
 * @author Original Jest migration rule - refactored to focus only on Jest patterns
 */

// The rule reports and never rewrites: each message says what to write instead.

//------------------------------------------------------------------------------
// Rule Definition
//------------------------------------------------------------------------------

export default {
  meta: {
    type: "problem",
    docs: {
      description: "prevent Jest patterns and encourage Bun test patterns",
      category: "Best Practices",
      recommended: true,
    },
    schema: [],
    messages: {
      jestImport: "Use Bun test imports instead of Jest imports. Import from 'bun:test' instead.",
      jestFn: "Use Bun test patterns: import { mock } from 'bun:test'; const mockFn = mock();",
      jestMock:
        "jest.mock() has no mechanical replacement, and module mocks are banned " +
        "(custom/no-global-module-mocks). Pass a fake in as a dependency instead, per " +
        "docs/architecture/adr-026-dependency-injection-convention.md.",
      jestSpyOn:
        "jest.spyOn() is not a Bun-API swap: in-place collaborator patching is banned in this " +
        "codebase (ADR-036: docs/architecture/adr-036-testing-doubles-mechanism-and-patching-" +
        "ban.md), and custom/no-spy-patching enforces the Bun-native spyOn() form separately. " +
        "The fix is a seam, not a s/jest.spyOn/spyOn/: extract the decision " +
        "into a function that returns the observable and inject the collaborator instead, " +
        "per testing-standards.mdc §Testable Design.",
      mockImplementation:
        "Use Bun mock patterns: mock(implementation) instead of .mockImplementation()",
      mockReturnValue:
        "Use Bun mock patterns: mock(() => returnValue) instead of .mockReturnValue()",
      mockResolvedValue:
        "Use Bun mock patterns: mock(() => Promise.resolve(value)) instead of .mockResolvedValue(), " +
        "or .mockImplementationOnce() instead of .mockResolvedValueOnce()",
      mockRejectedValue:
        "Use Bun mock patterns: mock(() => Promise.reject(error)) instead of .mockRejectedValue(), " +
        "or .mockImplementationOnce() instead of .mockRejectedValueOnce()",
    },
  },

  create(context) {
    // Check if current file is a test file
    const filename = context.getFilename();
    const isTestFile =
      /\.(test|spec)\.(js|ts|jsx|tsx)$/.test(filename) ||
      /\/(tests?|__tests__|spec)\//i.test(filename);

    if (!isTestFile) {
      return {}; // Only apply Jest pattern detection to test files
    }

    return {
      // Check import statements for Jest imports
      ImportDeclaration(node) {
        if (
          node.source.value === "jest" ||
          node.source.value.includes("@jest/") ||
          node.source.value === "@testing-library/jest-dom"
        ) {
          context.report({ node, messageId: "jestImport" });
        }
      },

      // Check for Jest function calls
      CallExpression(node) {
        // Check for jest.fn() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.name === "jest" &&
          node.callee.property.name === "fn"
        ) {
          context.report({ node, messageId: "jestFn" });
        }

        // Check for jest.mock() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.name === "jest" &&
          node.callee.property.name === "mock"
        ) {
          context.report({
            node,
            messageId: "jestMock",
          });
        }

        // Check for jest.spyOn() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.name === "jest" &&
          node.callee.property.name === "spyOn"
        ) {
          context.report({
            node,
            messageId: "jestSpyOn",
          });
        }

        // Check for .mockImplementation() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockImplementation"
        ) {
          const object = context.getSourceCode().getText(node.callee.object);

          // ALLOW: spyOn().mockImplementation() - this is valid Bun pattern
          if (object.includes("spyOn")) {
            return; // Skip - this is a valid pattern
          }

          context.report({ node, messageId: "mockImplementation" });
        }

        const valueSetters = ["mockReturnValue", "mockResolvedValue", "mockRejectedValue"];
        if (
          node.callee.type === "MemberExpression" &&
          valueSetters.includes(node.callee.property.name)
        ) {
          context.report({ node, messageId: node.callee.property.name });
        }

        // Check for .mockResolvedValueOnce() calls (common in tests)
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockResolvedValueOnce"
        ) {
          context.report({
            node,
            messageId: "mockResolvedValue",
          });
        }

        // Check for .mockRejectedValueOnce() calls (common in tests)
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockRejectedValueOnce"
        ) {
          context.report({
            node,
            messageId: "mockRejectedValue",
          });
        }
      },

      // Check variable declarations that might be Jest mocks
      VariableDeclarator(node) {
        if (
          node.init &&
          node.init.type === "CallExpression" &&
          node.init.callee.type === "MemberExpression" &&
          node.init.callee.object.name === "jest" &&
          (node.init.callee.property.name === "fn" || node.init.callee.property.name === "mock")
        ) {
          context.report({
            node: node.init,
            messageId: node.init.callee.property.name === "fn" ? "jestFn" : "jestMock",
          });
        }
      },
    };
  },
};
