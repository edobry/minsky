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
    return isSqlTag(sourceCode, unwrap(reachingValue(sourceCode, binding.node, tag)), seen);
  }
  // In particular, `const sql = postgres(url)` and a shadowing parameter are
  // different tags. A named Drizzle import may itself have been renamed.
  return (
    binding.type === "ImportBinding" &&
    binding.node.imported?.name === "sql" &&
    DRIZZLE.test(binding.parent.source.value)
  );
}

function arrayAnnotation(sourceCode, type, seen = new Set(), parameters = new Map()) {
  if (type?.type === "TSArrayType" || type?.type === "TSTupleType") return true;
  if (type?.type === "TSTypeOperator" && type.operator === "readonly") {
    return arrayAnnotation(sourceCode, type.typeAnnotation, seen, parameters);
  }
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return false;
  const name = type.typeName;
  if (parameters.has(name.name)) return parameters.get(name.name);
  const alias = definitionOf(sourceCode, name)?.node;
  if (!alias) return name.name === "Array" || name.name === "ReadonlyArray";
  if (alias?.type !== "TSTypeAliasDeclaration" || seen.has(alias)) return false;
  // Resolve arguments in the caller's scope, defaults in the alias's scope.
  const local = new Map();
  const nested = new Set(seen).add(alias);
  for (const [index, param] of (alias.typeParameters?.params ?? []).entries()) {
    const argument = type.typeArguments?.params[index];
    local.set(
      param.name.name,
      argument
        ? arrayAnnotation(sourceCode, argument, seen, parameters)
        : arrayAnnotation(sourceCode, param.default, nested, local)
    );
  }
  return arrayAnnotation(sourceCode, alias.typeAnnotation, nested, local);
}

function globalArray(sourceCode, expression) {
  return (
    expression?.type === "Identifier" &&
    expression.name === "Array" &&
    !definitionOf(sourceCode, expression)
  );
}

// A direct assignment in a statement list enclosing the read precedes it
// even when the declaration is outside that branch. Sibling writes are uncertain.
const STATEMENT_LISTS = new Set(["Program", "BlockStatement", "StaticBlock", "SwitchCase"]);
function reachingValue(sourceCode, node, read) {
  const variable = sourceCode.getDeclaredVariables(node).find((v) => v.name === read.name);
  let current = node.init;
  const ancestors = sourceCode.getAncestors(read);
  const readScope = sourceCode.getScope(read).variableScope;
  for (const ref of variable?.references ?? []) {
    if (ref.init || !ref.isWrite()) continue;
    // A closure may run after a later assignment, or write before an earlier read.
    if (readScope !== variable.scope.variableScope || readScope !== ref.from.variableScope) {
      return null;
    }
    if (ref.identifier.range[0] >= read.range[0]) continue;
    const write = ref.identifier.parent;
    const statement = write.parent;
    current =
      write.type === "AssignmentExpression" &&
      write.operator === "=" &&
      statement.type === "ExpressionStatement" &&
      STATEMENT_LISTS.has(statement.parent.type) &&
      ancestors.includes(statement.parent) &&
      statement.range[1] <= read.range[0]
        ? write.right
        : null;
  }
  return current;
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
        isArray(sourceCode, reachingValue(sourceCode, node, value), seen)
      );
    }
    default:
      return false;
  }
}

/** @satisfies {import("eslint").Rule.RuleModule} */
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
          const { cooked, raw } = quasi.quasis[index].value;
          const prefix = cooked ?? raw;
          if (!BEFORE_OPERAND.test(prefix)) return;
          if (isSqlTag(sourceCode, unwrap(tag)) && isArray(sourceCode, node)) {
            report({ node, messageId: "arrayInAny" });
          }
        });
      },
    };
  },
};
