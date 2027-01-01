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
 * Shapes that no rule here looks for:
 *
 * - a short limit handed to the code under test on a path that is expected to finish in time;
 * - a `waitFor` on a state that lasts only a few milliseconds, or a poll with a short limit of its
 *   own;
 * - a stretch of real time in which something must NOT happen yet ("no call within 10 ms, while the
 *   watchdog looks after 20").
 *
 * Waits it does not take for one:
 *
 * - in a helper of another file (also an imported `sleep`), in a helper of this file that does more
 *   than wait, or in a program that a test writes to disk;
 * - written otherwise than `Bun.sleep(n)` or `new Promise((r) => setTimeout(r, n))`, each also inside
 *   `act(() => ...)`: `setTimeout(() => r(), n)`, `globalThis.setTimeout`, `Promise.all([...])`;
 * - whose result is kept (`const x = await ...`);
 * - in another block than the claim: a wait inside `try`, `if` or a loop, and the claim after it;
 * - with any other `await` between it and the claim, even one that has nothing to do with the claim.
 *
 * Claims it does not judge:
 *
 * - an exact one after a fixed wait (`toBe(1)`, `toHaveLength(1)`, `toHaveBeenCalledTimes(1)`,
 *   `toEqual([...])`). An exact count can also check that nothing more happened. Reviewing the 22
 *   matches in nine files found no case where a slow external operation could change the verdict.
 *   Leave this matcher off until we can distinguish those uses from a wait for progress.
 * - any other matcher (`toContain`, `toBeDefined`, `toBe(true)`), a lower bound that is no number
 *   written there, and an `expect` that is not a statement of its own;
 * - an elapsed time that is not one read of `Date.now()` or `performance.now()` minus another
 *   (`Bun.nanoseconds()`, `Math.abs(...)`, a time the code under test reports), or whose limit is no
 *   number written there (`50 + 400`, `LIMIT_MS`) or is a second or more.
 *
 * Cuts it does not see: any but `.destroy()` (`close()`, `kill()`, `abort()`), one that does not
 * follow the wait at once, and one in a `setTimeout` callback that does something else as well.
 *
 * Repair: wait for the event itself, or let the test move the clock
 * (`@minsky/shared/test-support/fake-clock`, `src/utils/test-utils/virtual-time.ts`; for components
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

    /**
     * A fixed wait, written out, inside `act`, or behind a helper of this file that only waits.
     * `seen` holds the helpers on the way here, so that one that calls itself ends the search.
     */
    function isFixedWait(node, seen = new Set()) {
      if (isPlainWait(node)) return true;
      if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
      const [body] = node.arguments;
      if (node.callee.name === "act" && body && FUNCTIONS.has(body.type)) {
        return isFixedWait(unawait(onlyStep(body)), seen);
      }
      const helper = definitionOf(node.callee);
      if (!helper || !FUNCTIONS.has(helper.type) || seen.has(helper)) return false;
      return isFixedWait(unawait(onlyStep(helper)), seen.add(helper));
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
        const [callback, delay] = node.arguments;
        // Without a delay it is a wait of 0 ms.
        if (calleeName(node) === "setTimeout" && delay && !isZero(delay)) {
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
