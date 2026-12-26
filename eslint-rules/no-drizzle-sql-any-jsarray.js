/**
 * Drizzle expands a JS array in a sql template to a parenthesized parameter list.
 * In ANY(...) that becomes a record, not a Postgres array. This broke the Reviewer
 * migration and reconciliation queries together (mt#2008).
 *
 * The project parser runs without a TypeScript program. In that mode we follow
 * lexical declarations and common array initializers in this file only. Imported
 * values, opaque return types and flow-sensitive narrowing need a supplied checker.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint loads the rule as an ES module
import { definitionOf, methodName, unwrap } from "./db-call-detection.js";

const BEFORE_OPERAND = /(?:^|[^\w$])ANY\s*\(\s*$/i;
const ARRAY_METHODS = new Set(["map", "flatMap", "filter", "slice", "concat"]);
const DRIZZLE = /^drizzle-orm(?:\/|$)/;

function isSqlTag(sourceCode, tag, seen = new Set()) {
  if (!tag || seen.has(tag)) return false;
  seen.add(tag);
  if (tag.type === "MemberExpression") {
    if ((tag.computed ? tag.property.value : tag.property.name) !== "sql") return false;
    const receiver = tag.object.type === "Identifier" && definitionOf(sourceCode, tag.object);
    return (
      receiver?.node?.type !== "ImportNamespaceSpecifier" ||
      DRIZZLE.test(receiver.parent.source.value)
    );
  }
  if (tag.type !== "Identifier") return false;
  const binding = definitionOf(sourceCode, tag);
  if (!binding) return tag.name === "sql";
  if (binding.type === "Variable" && binding.node.id.type === "Identifier") {
    return isSqlTag(sourceCode, unwrap(binding.node.init), seen);
  }
  // In particular, `const sql = postgres(url)` and a shadowing parameter are
  // different tags. A named Drizzle import may itself have been renamed.
  return (
    binding.type === "ImportBinding" &&
    binding.node.imported?.name === "sql" &&
    DRIZZLE.test(binding.parent.source.value)
  );
}

function arrayAnnotation(sourceCode, type, seen = new Set()) {
  if (type?.type === "TSArrayType" || type?.type === "TSTupleType") return true;
  if (type?.type === "TSTypeOperator" && type.operator === "readonly") {
    return arrayAnnotation(sourceCode, type.typeAnnotation, seen);
  }
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return false;
  const name = type.typeName;
  const alias = definitionOf(sourceCode, name)?.node;
  if (!alias) return name.name === "Array" || name.name === "ReadonlyArray";
  if (alias?.type !== "TSTypeAliasDeclaration" || seen.has(alias)) return false;
  seen.add(alias);
  return arrayAnnotation(sourceCode, alias.typeAnnotation, seen);
}

function globalArray(sourceCode, expression) {
  return (
    expression?.type === "Identifier" &&
    expression.name === "Array" &&
    !definitionOf(sourceCode, expression)
  );
}

function isArray(sourceCode, value, seen = new Set()) {
  if (!value || seen.has(value)) return false;
  seen.add(value);
  switch (value.type) {
    case "ArrayExpression":
      return true;
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return (
        arrayAnnotation(sourceCode, value.typeAnnotation) ||
        isArray(sourceCode, value.expression, seen)
      );
    case "NewExpression":
      return globalArray(sourceCode, value.callee);
    case "CallExpression": {
      const callee = unwrap(value.callee);
      if (globalArray(sourceCode, callee)) return true;
      const method = methodName(value);
      const receiver = callee.object;
      if (method === "from" || method === "of") return globalArray(sourceCode, receiver);
      return ARRAY_METHODS.has(method) && isArray(sourceCode, receiver, seen);
    }
    case "Identifier": {
      const { program, esTreeNodeToTSNodeMap } = sourceCode.parserServices;
      if (program) {
        const checker = program.getTypeChecker();
        const type = checker.getNonNullableType(
          checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(value))
        );
        const parts = type.isUnion() ? type.types : [type];
        return parts.every((part) => checker.isArrayType(part) || checker.isTupleType(part));
      }

      const binding = definitionOf(sourceCode, value);
      if (!binding) return false;
      const { name, node } = binding;
      if (arrayAnnotation(sourceCode, name.typeAnnotation?.typeAnnotation)) return true;
      if (binding.type === "Parameter") {
        if (name.parent.type === "RestElement") return name.parent.parent.type !== "ObjectPattern";
        return (
          name.parent.type === "AssignmentPattern" && isArray(sourceCode, name.parent.right, seen)
        );
      }
      // A destructured element need not have the type of its container.
      return (
        binding.type === "Variable" &&
        node.id.type === "Identifier" &&
        isArray(sourceCode, node.init, seen)
      );
    }
    default:
      return false;
  }
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "prevent JS arrays as direct ANY operands in Drizzle sql templates",
      recommended: true,
    },
    schema: [],
    messages: {
      arrayInAny:
        "drizzle-orm spreads JS arrays into separate $N parameters, producing invalid " +
        "ANY(($N, $N, ...)) SQL. Use IN (...) with sql.join, or sql.raw(`ARRAY[...]::text[]`) " +
        "with a suitable explicit cast for trusted literals only.",
    },
  },

  create({ sourceCode, report }) {
    return {
      TaggedTemplateExpression({ tag, quasi }) {
        quasi.expressions.forEach((node, index) => {
          const prefix = quasi.quasis[index].value.raw;
          if (!BEFORE_OPERAND.test(prefix)) return;
          if (isSqlTag(sourceCode, unwrap(tag)) && isArray(sourceCode, node)) {
            report({ node, messageId: "arrayInAny" });
          }
        });
      },
    };
  },
};
