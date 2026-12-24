/**
 * @fileoverview Refuse an import of `gray-matter` outside the one wrapper (mt#6372).
 *
 * The package chooses a parser from the text it is given, and one of them evaluates the block as
 * JavaScript. `packages/domain/src/text/front-matter.ts` reads YAML only, so every other module
 * goes through it. The wrapper's own test imports the package too: it records what the package
 * does by itself.
 *
 * Seen: static, dynamic and type imports, re-exports and `require`, of the package or a path
 * inside it, where the specifier is a plain string. A specifier built at run time is not seen.
 */

const PACKAGE = "gray-matter";
const ALLOWED_FILES = [
  "packages/domain/src/text/front-matter.ts",
  "packages/domain/src/text/front-matter.test.ts",
];

/** The specifier of a string literal or of a template literal with nothing interpolated. */
function specifierOf(node) {
  if (!node) return null;
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : null;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Import gray-matter only in the front-matter wrapper",
      category: "Possible Errors",
      recommended: false,
    },
    schema: [],
    messages: {
      directImport:
        "Do not import 'gray-matter' here: it can run JavaScript from the text it parses. Use parseFrontMatter or stringifyFrontMatter from packages/domain/src/text/front-matter.ts.",
    },
  },

  create(context) {
    const filename = context.filename.replace(/\\/g, "/");
    if (ALLOWED_FILES.some((allowed) => filename.endsWith(`/${allowed}`))) return {};

    function check(node, source) {
      const specifier = specifierOf(source);
      if (specifier === PACKAGE || specifier?.startsWith(`${PACKAGE}/`)) {
        context.report({ node, messageId: "directImport" });
      }
    }

    return {
      ImportDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      TSExternalModuleReference: (node) => check(node, node.expression),
      TSImportType: (node) => check(node, node.argument?.literal ?? node.argument),
      CallExpression(node) {
        const { callee } = node;
        const isRequire =
          (callee.type === "Identifier" && callee.name === "require") ||
          (callee.type === "MemberExpression" &&
            callee.object.name === "require" &&
            callee.property.name === "resolve");
        if (isRequire) check(node, node.arguments[0]);
      },
    };
  },
};
