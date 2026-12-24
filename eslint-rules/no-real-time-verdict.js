/**
 * @fileoverview ESLint rule against tests whose result depends on how fast the machine is.
 *
 * It sees three shapes, each of which has failed pull requests that did not touch the test:
 *
 * - `fixedWaitThenClaim`: a fixed real wait, then an `expect` that something HAS happened by now
 *   ("more than 2 calls after 40 ms"). Nothing makes the work finish inside the wait.
 * - `cutAfterFixedWait`: a fixed real wait, then `.destroy()` on a connection. Nothing makes the
 *   other side read what was sent before the cut.
 * - `elapsedUnderLimit`: an `expect` that real elapsed time is below a limit under one second.
 *
 * What it does not see, so that nobody takes a clean run for a proof:
 *
 * - a short limit handed to the code under test on a path that is expected to finish in time;
 * - a wait hidden in a helper of another file, or in a program that a test writes to disk;
 * - an exact claim after a fixed wait (`toBe(1)`, `toEqual([...])`). The same text also checks that
 *   nothing MORE happened, which a slow machine cannot turn red, and only a reader can tell the two
 *   apart. A lower bound (`toBeGreaterThan`) has just the one meaning;
 * - a `waitFor` on a state that lasts only a few milliseconds.
 *
 * Repair: wait for the event itself, or let the test move the clock
 * (`src/mcp/test-support/fake-clock.ts`, `src/utils/test-utils/virtual-time.ts`; for components
 * `src/cockpit/web/test-utils/fake-clock.ts`). A longer wait is not a repair.
 */

const ELAPSED_LIMIT_MS = 1000;
const LOWER_BOUNDS = new Set(["toBeGreaterThan", "toBeGreaterThanOrEqual"]);
const CALLED = new Set(["toHaveBeenCalled", "toHaveBeenCalledWith"]);
const UPPER_BOUNDS = new Set(["toBeLessThan", "toBeLessThanOrEqual"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);

const unawait = (node) => (node?.type === "AwaitExpression" ? node.argument : node);

/** `name` for `name(...)`, and `object.name` for `object.name(...)`. */
function calleeName(node) {
  if (node?.type !== "CallExpression") return null;
  const { callee } = node;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  return callee.object.type === "Identifier"
    ? `${callee.object.name}.${callee.property.name}`
    : callee.property.name;
}

/** A wait of 0 ms only lets work that is ready go on: it is a turn of the event loop. */
const isZero = (node) => node?.type === "Literal" && node.value === 0;

/** The one expression or statement that a function consists of. */
function onlyStep(fn) {
  if (fn.body.type !== "BlockStatement") return fn.body;
  if (fn.body.body.length !== 1) return null;
  const [step] = fn.body.body;
  if (step.type === "ExpressionStatement") return step.expression;
  return step.type === "ReturnStatement" ? step.argument : null;
}

/** `Bun.sleep(n)`, or `new Promise((r) => setTimeout(r, n))`. */
function isPlainWait(node) {
  if (calleeName(node) === "Bun.sleep") return !isZero(node.arguments[0]);
  if (node?.type !== "NewExpression" || node.callee.name !== "Promise") return false;
  const [executor] = node.arguments;
  if (!executor || !FUNCTIONS.has(executor.type)) return false;
  const step = onlyStep(executor);
  return (
    calleeName(step) === "setTimeout" &&
    step.arguments[0]?.type === "Identifier" &&
    step.arguments[0].name === executor.params[0]?.name &&
    step.arguments.length > 1 &&
    !isZero(step.arguments[1])
  );
}

const isClockRead = (node) =>
  ["Date.now", "performance.now"].includes(calleeName(node)) && node.arguments.length === 0;

/** `expect(value).<matcher>(...)`, without `.not`. */
function claimOf(statement) {
  const call = statement.type === "ExpressionStatement" ? unawait(statement.expression) : null;
  if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression") return null;
  if (calleeName(call.callee.object) !== "expect") return null;
  return {
    value: call.callee.object.arguments[0],
    matcher: call.callee.property.name,
    limit: call.arguments[0],
  };
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "disallow tests whose result depends on real elapsed time",
      category: "Best Practices",
      recommended: true,
    },
    schema: [],
    messages: {
      fixedWaitThenClaim:
        "This claims that something has happened after a fixed real wait, so a slow machine fails " +
        "it. Wait for the event itself, or move a clock the test controls. A longer wait is not a " +
        "repair.",
      cutAfterFixedWait:
        "This cuts a connection after a fixed real wait, so on a slow machine the other side has " +
        "not read what was sent. Cut it when the other side has.",
      elapsedUnderLimit:
        "This limits real elapsed time to less than a second, so a slow machine fails it. Check " +
        "what the code did (which waits it asked for, what it did not wait for) with a clock the " +
        "test controls.",
    },
  },

  create(context) {
    const filename = context.filename ?? context.getFilename();
    if (!/\.(test|spec)\.(js|ts|jsx|tsx)$/.test(filename)) return {};
    const { sourceCode } = context;

    /** The initial value of a `const`, or the function a name stands for. */
    function definitionOf(identifier) {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (!variable) continue;
        const [definition] = variable.defs;
        if (definition?.type === "FunctionName") return definition.node;
        return definition?.type === "Variable" ? definition.node.init : null;
      }
      return null;
    }

    /** A fixed wait, written out or behind a helper of this file that does nothing else. */
    function isFixedWait(node) {
      if (isPlainWait(node)) return true;
      if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
      const helper = definitionOf(node.callee);
      return Boolean(
        helper && FUNCTIONS.has(helper.type) && isPlainWait(unawait(onlyStep(helper)))
      );
    }

    function isElapsed(node) {
      if (node?.type === "Identifier") {
        const init = definitionOf(node);
        return init?.type === "BinaryExpression" && isElapsed(init);
      }
      if (node?.type !== "BinaryExpression" || node.operator !== "-") return false;
      return [node.left, node.right].every(
        (side) =>
          isClockRead(side) || (side.type === "Identifier" && isClockRead(definitionOf(side)))
      );
    }

    /** A count: the limit is a number written there. A computed limit compares states, not counts. */
    function saysItHappened({ matcher, limit }) {
      if (CALLED.has(matcher)) return true;
      if (!LOWER_BOUNDS.has(matcher) || typeof limit?.value !== "number") return false;
      return !(matcher === "toBeGreaterThanOrEqual" && isZero(limit));
    }

    const containsAwait = (statement) => /\bawait\b/.test(sourceCode.getText(statement));

    function isDestroy(statement) {
      const call = statement.type === "ExpressionStatement" ? statement.expression : null;
      const plain = call?.type === "ChainExpression" ? call.expression : call;
      return plain?.type === "CallExpression" && plain.callee.property?.name === "destroy";
    }

    function checkStatements(statements) {
      let waited = false;
      let justWaited = false;
      for (const statement of statements) {
        const expression = statement.type === "ExpressionStatement" ? statement.expression : null;
        if (expression?.type === "AwaitExpression" && isFixedWait(expression.argument)) {
          waited = true;
          justWaited = true;
          continue;
        }
        if (!waited) continue;
        const claim = claimOf(statement);
        if (claim && saysItHappened(claim) && !isElapsed(claim.value)) {
          context.report({ node: statement, messageId: "fixedWaitThenClaim" });
        } else if (justWaited && isDestroy(statement)) {
          // After an assertion a `destroy()` is the test's own tidying up.
          context.report({ node: statement, messageId: "cutAfterFixedWait" });
        }
        justWaited = false;
        // Whatever else is waited for may be the event.
        if (containsAwait(statement)) waited = false;
      }
    }

    return {
      Program: (node) => checkStatements(node.body),
      BlockStatement: (node) => checkStatements(node.body),
      CallExpression(node) {
        if (calleeName(node) === "setTimeout" && !isZero(node.arguments[1])) {
          const [callback] = node.arguments;
          const step = callback && FUNCTIONS.has(callback.type) ? onlyStep(callback) : null;
          if (step && isDestroy({ type: "ExpressionStatement", expression: step })) {
            context.report({ node, messageId: "cutAfterFixedWait" });
          }
        }
      },
      ExpressionStatement(node) {
        const claim = claimOf(node);
        if (!claim || !UPPER_BOUNDS.has(claim.matcher)) return;
        const limit = claim.limit?.type === "Literal" ? claim.limit.value : null;
        if (typeof limit === "number" && limit < ELAPSED_LIMIT_MS && isElapsed(claim.value)) {
          context.report({ node, messageId: "elapsedUnderLimit" });
        }
      },
    };
  },
};
