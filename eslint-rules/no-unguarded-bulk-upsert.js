/**
 * @fileoverview An upsert of many rows must skip the rows it would not change (mt#5949).
 *
 * `ON CONFLICT DO UPDATE` writes a new version of every conflicting row, also when all
 * values are the same. Where the same data arrives again and again, that is most of the
 * writing: 19.2 million updates on 327,000 rows (mt#4345), 14.5 million for 58,000
 * inserts (mt#5941). The result is correct, so no test notices.
 *
 * Reported: `onConflictDoUpdate` without `setWhere` that writes many rows at once, or
 * runs once per item of a loop. Not reported: a single row, and an update that always
 * changes the row because it adds to the stored value (`count + 1`, `a || b`).
 *
 * Does NOT see upserts written as raw SQL, or a loop in another file.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint loads rules through Node, which needs the .js
import {
  calledFunction,
  definitionOf,
  methodName,
  perItemLoop,
  runningFunctions,
  unwrap,
} from "./db-call-detection.js";

const ARRAY_METHODS = new Set(["map", "filter", "flatMap", "slice", "concat"]);
const ACCUMULATES = /\+|\|\|/;

const isArrayType = (type) =>
  type?.type === "TSArrayType" ||
  type?.type === "TSTupleType" ||
  (type?.type === "TSTypeOperator" && isArrayType(type.typeAnnotation)) ||
  (type?.type === "TSTypeReference" && /Array$/.test(type.typeName?.name ?? ""));

/** "many", "one", or "unknown" rows in the argument of `.values(...)`. */
function rowCount(sourceCode, node, depth = 0) {
  const value = unwrap(node);
  if (value?.type === "ObjectExpression") return "one";
  if (value?.type === "ArrayExpression") {
    const [only] = value.elements;
    return value.elements.length === 1 && only?.type !== "SpreadElement" ? "one" : "many";
  }
  if (ARRAY_METHODS.has(methodName(value))) return "many";
  if (value?.type !== "Identifier" || depth > 3) return "unknown";

  const definition = definitionOf(sourceCode, value);
  if (isArrayType(definition?.name.typeAnnotation?.typeAnnotation)) return "many";
  if (definition?.type !== "Variable" || definition.node.id.type !== "Identifier") return "unknown";
  return rowCount(sourceCode, definition.node.init, depth + 1);
}

function property(object, name) {
  if (object?.type !== "ObjectExpression") return null;
  return object.properties.find((p) => p.type === "Property" && p.key.name === name) ?? null;
}

/** The argument of `.values(...)` in the chain in front of `.onConflictDoUpdate`. */
function insertedValues(upsert) {
  let call = unwrap(upsert.callee.object);
  while (call?.type === "CallExpression") {
    if (methodName(call) === "values") return call.arguments[0];
    call = unwrap(call.callee.object);
  }
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "require a bulk upsert to skip rows that would not change",
      category: "Performance",
      recommended: true,
    },
    schema: [],
    messages: {
      unguarded:
        "This upsert writes every conflicting row again, also when nothing in it changed. " +
        "Add `setWhere: anyExcludedDiffers(columns)` and build `set` with " +
        "`setFromExcluded(columns)` (packages/domain/src/storage/upsert-guard.ts). If every " +
        "row really changes each time, disable this rule for the line and give the reason. " +
        "See `efficient-database-queries`.",
    },
  },

  create(context) {
    const { sourceCode } = context;
    const upserts = [];
    const perItemTargets = new Set();

    return {
      CallExpression(node) {
        if (methodName(node) === "onConflictDoUpdate") upserts.push(node);
        const target = calledFunction(sourceCode, node);
        if (target && perItemLoop(sourceCode, node)) perItemTargets.add(target);
      },

      "Program:exit"() {
        for (const node of upserts) {
          const options = unwrap(node.arguments[0]);
          const guard = property(options, "setWhere") ?? property(options, "where");
          if (guard && guard.value.name !== "undefined") continue;

          const set = property(options, "set");
          const setText = set ? sourceCode.getText(set.value) : "";
          const templates = setText.match(/`[^`]*`/g) ?? [];
          // `${...}` holds column names, only the SQL around it counts.
          if (templates.some((t) => ACCUMULATES.test(t.replace(/\$\{[^}]*\}/g, "")))) continue;

          const rows = rowCount(sourceCode, insertedValues(node));
          // Taking the incoming value (`EXCLUDED.x`) is how a multi-row upsert is written.
          const many = rows === "many" || (rows === "unknown" && /excluded/i.test(setText));
          const perItem =
            perItemLoop(sourceCode, node) !== null ||
            runningFunctions(node).some((fn) => perItemTargets.has(fn));
          if (many || perItem) {
            context.report({ node: node.callee.property, messageId: "unguarded" });
          }
        }
      },
    };
  },
};
