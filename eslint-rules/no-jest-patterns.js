/**
 * @fileoverview ESLint rule to prevent Jest patterns and encourage Bun test patterns
 * @author Original Jest migration rule - refactored to focus only on Jest patterns
 */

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
    fixable: "code",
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
        "Not autofixed — the fix is a seam, not a s/jest.spyOn/spyOn/: extract the decision " +
        "into a function that returns the observable and inject the collaborator instead, " +
        "per testing-standards.mdc §Testable Design.",
      mockImplementation:
        "Use Bun mock patterns: mock(() => returnValue) or mock().mockImplementation(() => returnValue)",
      mockReturnValue:
        "Use Bun mock patterns: mock(() => returnValue) instead of .mockReturnValue()",
      mockResolvedValue:
        "Use Bun mock patterns: mock(() => Promise.resolve(value)) instead of .mockResolvedValue()",
      mockRejectedValue:
        "Use Bun mock patterns: mock(() => Promise.reject(error)) instead of .mockRejectedValue()",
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
          context.report({
            node,
            messageId: "jestImport",
            fix(fixer) {
              // Simple auto-fix for basic jest imports
              if (node.source.value === "jest") {
                const importText = context.getSourceCode().getText(node);

                // Convert jest imports to bun:test imports. Deliberately NOT importing
                // `spyOn` here (mt#3565 / ADR-036): even suggesting the import steers a
                // reader toward the now-banned in-place-patching mechanism, and
                // custom/no-spy-patching would immediately flag any use of it anyway.
                if (importText.includes("import jest")) {
                  const bunImport = importText.replace(
                    /import\s+.*?\s+from\s+['"']jest['"']/,
                    "import { mock } from 'bun:test'"
                  );
                  return fixer.replaceText(node, bunImport);
                }
              }
              return null;
            },
          });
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
          context.report({
            node,
            messageId: "jestFn",
            fix(fixer) {
              return fixer.replaceText(node, "mock()");
            },
          });
        }

        // Check for jest.mock() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.name === "jest" &&
          node.callee.property.name === "mock"
        ) {
          // Not autofixed: the fix is a seam in the code under test, and any module-mock
          // rewrite would be rejected by custom/no-global-module-mocks.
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
          // Deliberately NOT autofixed (mt#3565 / ADR-036): the mechanical `jest.spyOn(x, 'y')`
          // -> `spyOn(x, 'y')` rewrite this rule used to apply landed exactly on the now-banned
          // form that custom/no-spy-patching flags separately. Autofixing toward a banned
          // mechanism contradicts the ban; the correct fix is a seam, which no autofix can derive.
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

          context.report({
            node,
            messageId: "mockImplementation",
            fix(fixer) {
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "() => {}";

              // Handle createMock().mockImplementation() pattern
              if (object.includes("createMock()")) {
                return fixer.replaceText(node, `mock(${arg})`);
              }

              return fixer.replaceText(node, `${object} = mock(${arg})`);
            },
          });
        }

        // Check for .mockReturnValue() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockReturnValue"
        ) {
          context.report({
            node,
            messageId: "mockReturnValue",
            fix(fixer) {
              const object = context.getSourceCode().getText(node.callee.object);
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "undefined";

              // Handle createMock().mockReturnValue() pattern
              if (object.includes("createMock()")) {
                return fixer.replaceText(node, `mock(() => ${arg})`);
              }

              return fixer.replaceText(node, `${object} = mock(() => ${arg})`);
            },
          });
        }

        // Check for .mockResolvedValue() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockResolvedValue"
        ) {
          context.report({
            node,
            messageId: "mockResolvedValue",
            fix(fixer) {
              const object = context.getSourceCode().getText(node.callee.object);
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "undefined";

              // Handle createMock().mockResolvedValue() pattern
              if (object.includes("createMock()")) {
                return fixer.replaceText(node, `mock(() => Promise.resolve(${arg}))`);
              }

              return fixer.replaceText(node, `${object} = mock(() => Promise.resolve(${arg}))`);
            },
          });
        }

        // Check for .mockRejectedValue() calls
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockRejectedValue"
        ) {
          context.report({
            node,
            messageId: "mockRejectedValue",
            fix(fixer) {
              const object = context.getSourceCode().getText(node.callee.object);
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "new Error()";

              // Handle createMock().mockRejectedValue() pattern
              if (object.includes("createMock()")) {
                return fixer.replaceText(node, `mock(() => Promise.reject(${arg}))`);
              }

              return fixer.replaceText(node, `${object} = mock(() => Promise.reject(${arg}))`);
            },
          });
        }

        // Check for .mockResolvedValueOnce() calls (common in tests)
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.name === "mockResolvedValueOnce"
        ) {
          context.report({
            node,
            messageId: "mockResolvedValue",
            fix(fixer) {
              const object = context.getSourceCode().getText(node.callee.object);
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "undefined";
              return fixer.replaceText(
                node,
                `${object}.mockImplementationOnce(() => Promise.resolve(${arg}))`
              );
            },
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
            fix(fixer) {
              const object = context.getSourceCode().getText(node.callee.object);
              const arg = node.arguments[0]
                ? context.getSourceCode().getText(node.arguments[0])
                : "new Error()";
              return fixer.replaceText(
                node,
                `${object}.mockImplementationOnce(() => Promise.reject(${arg}))`
              );
            },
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
            fix(fixer) {
              if (node.init.callee.property.name === "fn") {
                return fixer.replaceText(node.init, "mock()");
              }
              return null; // Let the CallExpression handler deal with jest.mock
            },
          });
        }
      },
    };
  },
};
