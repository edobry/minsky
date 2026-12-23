/**
 * @fileoverview No database call per item of a loop (mt#5949).
 *
 * The number of statements then grows with the data. It works in a test with three
 * rows and takes minutes with thousands. Measured cases here: one INSERT per turn
 * (mt#2457), 11,220 upserts in 31 minutes (mt#3432), 2,108 statements for one new
 * chat line (mt#5941).
 *
 * Follows calls through functions of the same file, because the loop and the
 * statement are often in two methods of one class. Does NOT see a query behind a
 * service in another file, `while` loops, or a function passed by name to `map`.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint loads rules through Node, which needs the .js
import {
  calledFunction,
  isDbCall,
  methodName,
  perItemLoop,
  runningFunctions,
} from "./db-call-detection.js";

export default {
  meta: {
    type: "problem",
    docs: {
      description: "disallow one database call per item of a collection",
      category: "Performance",
      recommended: true,
    },
    schema: [],
    messages: {
      perItem:
        "This loop runs a database call for every item ({{call}}). Use one statement for " +
        "all items: `inArray` to read, a multi-row `insert` or `UPDATE ... FROM` to write, " +
        "in chunks if there are many. If one statement per item is right here, disable this " +
        "rule for the line and give the reason. See `efficient-database-queries`.",
    },
  },

  create(context) {
    const { sourceCode } = context;
    const dbCalls = [];
    const localCalls = [];

    return {
      TaggedTemplateExpression(node) {
        if (isDbCall(node)) dbCalls.push(node);
      },
      CallExpression(node) {
        if (isDbCall(node)) {
          dbCalls.push(node);
          return;
        }
        const target = calledFunction(sourceCode, node);
        if (target) localCalls.push({ node, target });
      },

      "Program:exit"() {
        const reachesDb = new Set(dbCalls.flatMap(runningFunctions));
        for (let grew = true; grew; ) {
          grew = false;
          for (const { node, target } of localCalls) {
            if (!reachesDb.has(target)) continue;
            for (const fn of runningFunctions(node)) {
              if (reachesDb.has(fn)) continue;
              reachesDb.add(fn);
              grew = true;
            }
          }
        }

        const reported = new Set();
        const check = (node, call) => {
          const loop = perItemLoop(sourceCode, node);
          if (!loop || reported.has(loop)) return;
          reported.add(loop);
          // For `rows.map(...)` point at `.map`, not at the start of the chain.
          const at = loop.type === "CallExpression" ? loop.callee.property : loop;
          context.report({
            loc: { start: at.loc.start, end: at.loc.start },
            messageId: "perItem",
            data: { call },
          });
        };
        for (const node of dbCalls) {
          check(node, node.type === "TaggedTemplateExpression" ? "sql`...`" : methodName(node));
        }
        for (const { node, target } of localCalls) {
          if (reachesDb.has(target)) check(node, `through ${sourceCode.getText(node.callee)}()`);
        }
      },
    };
  },
};
