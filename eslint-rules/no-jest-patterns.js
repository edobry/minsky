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

    const sourceCode = context.getSourceCode();

    function findVariable(node, name) {
      for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
        const variable = scope.set.get(name);
        if (variable) return variable;
      }
      return undefined;
    }

    // `mock` must already be Bun's, because the rewrite adds no import. An imported `jest`
    // would be left unused, and Jest's type arguments do not fit `mock`.
    function canUseMock(node) {
      const def = findVariable(node, "mock")?.defs[0];
      return (
        def?.type === "ImportBinding" &&
        def.parent.source.value === "bun:test" &&
        def.node.imported?.name === "mock" &&
        !findVariable(node, "jest")?.defs.length &&
        !node.typeArguments &&
        !node.typeParameters
      );
    }

    // The rewrite moves the value into a function that runs later, so only a value that
    // is the same then is moved. That also rules out `await` and `yield`.
    function isSameLater(value) {
      if (!value) return false;
      switch (value.type) {
        case "Literal":
          return true;
        case "TemplateLiteral":
          return value.expressions.length === 0;
        case "Identifier": {
          if (value.name === "undefined") return true;
          const def = findVariable(value, value.name)?.defs[0];
          return def?.type === "ImportBinding" || def?.parent?.kind === "const";
        }
        case "UnaryExpression":
          return isSameLater(value.argument);
        case "ArrayExpression":
          return value.elements.every(isSameLater);
        case "ObjectExpression":
          return value.properties.every(
            (property) =>
              property.type === "Property" &&
              property.kind === "init" &&
              !property.computed &&
              !property.method &&
              isSameLater(property.value)
          );
        case "NewExpression":
          return value.callee.type === "Identifier" && value.arguments.every(isSameLater);
        default:
          return false;
      }
    }

    // prefer-promise-reject-errors rejects a literal or `undefined` as a rejection reason.
    function isSameLaterError(value) {
      const mayBeError =
        value?.type === "NewExpression" ||
        (value?.type === "Identifier" && value.name !== "undefined");
      return mayBeError && isSameLater(value);
    }

    function onceFix(node, settle, canMove) {
      const [value] = node.arguments;
      if (node.arguments.length !== 1 || !canMove(value)) return null;
      return (fixer) => [
        fixer.replaceText(node.callee.property, "mockImplementationOnce"),
        fixer.insertTextBefore(value, `() => Promise.${settle}(`),
        fixer.insertTextAfter(value, ")"),
      ];
    }

    return {
      // Check import statements for Jest imports
      ImportDeclaration(node) {
        if (
          node.source.value === "jest" ||
          node.source.value.includes("@jest/") ||
          node.source.value === "@testing-library/jest-dom"
        ) {
          // Not autofixed: the old rewrite dropped the imported name, and declared `mock`
          // twice in a file that already imported it.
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
          context.report({
            node,
            messageId: "jestFn",
            // Only the callee changes, so an implementation passed to jest.fn() is kept.
            fix: canUseMock(node) ? (fixer) => fixer.replaceText(node.callee, "mock") : null,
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

          context.report({ node, messageId: "mockImplementation" });
        }

        // The next three are reported only. Each old rewrite assigned a new mock over the
        // receiver, which is a syntax error or an assignment to a `const`.
        const assigned = ["mockReturnValue", "mockResolvedValue", "mockRejectedValue"];
        if (
          node.callee.type === "MemberExpression" &&
          assigned.includes(node.callee.property.name)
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
            fix: onceFix(node, "resolve", isSameLater),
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
            fix: onceFix(node, "reject", isSameLaterError),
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
