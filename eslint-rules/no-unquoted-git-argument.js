/**
 * @fileoverview A value put into a git command line must come from `safeShellQuote` (mt#6348).
 *
 * These commands run in a shell. A branch may be called `fix(a)&b`, and a file may carry a
 * whole command in its name: unquoted, the first breaks the command and the second runs.
 *
 * Looked at: a template string that starts with `git ` and is handed to `execInRepository`,
 * `execAsync`, `exec`, `execSync` or `runGitCommandWithLockHandling`, and any template string
 * handed to `execGitWithTimeout` (also as `execGit`), which adds the `git` itself. The string may be written in the call or held in a `const`.
 *
 * Accepted as a value: `safeShellQuote(...)`, written text, and a `const` or choice made only
 * of those, `list.map(safeShellQuote).join(" ")` included. Anything else needs a disable
 * comment that gives the reason.
 *
 * Not seen: a command put together with `+` or `+=` or held in a `let`, one handed on through
 * a function of another name, and a command that is only shown to a person.
 */

/** Position of the command among each function's arguments. */
const COMMAND_ARGUMENT = {
  execInRepository: 1,
  execAsync: 0,
  exec: 0,
  execSync: 0,
  execGitWithTimeout: 1,
  // execGitWithTimeout, injected under this name.
  execGit: 1,
  runGitCommandWithLockHandling: 0,
};

const ADDS_GIT_ITSELF = new Set(["execGitWithTimeout", "execGit"]);
const QUOTE = "safeShellQuote";

const unwrap = (node) =>
  node && ["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"].includes(node.type)
    ? unwrap(node.expression)
    : node;

const calleeName = (callee) => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) return callee.property.name;
  return undefined;
};

export default {
  meta: {
    type: "problem",
    docs: { description: "Require safeShellQuote for every value in a git command line" },
    schema: [],
    messages: {
      insideQuotes:
        "`{{value}}` is quoted a second time: it stands inside quotes, where safeShellQuote() does " +
        "not protect. Remove the quotes around it.",
      unquoted:
        "`{{value}}` goes into a git command unquoted. Wrap the whole argument in safeShellQuote(), " +
        "or disable this line and give the reason.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode;
    const reported = new Set();

    /** The value a name was given by `const`, or undefined for anything else. */
    function constValue(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope) {
        const variable = scope.set.get(identifier.name);
        if (variable) {
          const def = variable.defs[0];
          const isConst = def?.type === "Variable" && def.parent?.kind === "const";
          return isConst && def.node.id.type === "Identifier" ? def.node.init : undefined;
        }
        scope = scope.upper;
      }
      return undefined;
    }

    function isQuoted(raw, seen = new Set()) {
      const node = unwrap(raw);
      if (!node) return false;
      switch (node.type) {
        case "Literal":
          return true;
        case "TemplateLiteral": {
          const inside = insideQuotes(node);
          return node.expressions.every(
            (part, index) => isQuoted(part, seen) && !(inside[index] && usesQuote(part))
          );
        }
        case "ConditionalExpression":
          return isQuoted(node.consequent, seen) && isQuoted(node.alternate, seen);
        case "LogicalExpression":
          return isQuoted(node.left, seen) && isQuoted(node.right, seen);
        case "Identifier": {
          if (seen.has(node.name)) return false;
          return isQuoted(constValue(node), new Set([...seen, node.name]));
        }
        case "CallExpression":
          return calleeName(node.callee) === QUOTE || isQuotedList(node);
        default:
          return false;
      }
    }

    /** Whether a value is, or is made with, `safeShellQuote`. */
    function usesQuote(raw, seen = new Set()) {
      const node = unwrap(raw);
      if (!node) return false;
      switch (node.type) {
        case "TemplateLiteral":
          return node.expressions.some((part) => usesQuote(part, seen));
        case "ConditionalExpression":
          return usesQuote(node.consequent, seen) || usesQuote(node.alternate, seen);
        case "LogicalExpression":
          return usesQuote(node.left, seen) || usesQuote(node.right, seen);
        case "Identifier":
          if (seen.has(node.name)) return false;
          return usesQuote(constValue(node), new Set([...seen, node.name]));
        case "CallExpression":
          return calleeName(node.callee) === QUOTE || isQuotedList(node);
        default:
          return false;
      }
    }

    /** For each value of a template: does it stand inside a quote the written text opened? */
    function insideQuotes(template) {
      let open = "";
      return template.expressions.map((_, index) => {
        const text = template.quasis[index].value.cooked ?? "";
        for (let at = 0; at < text.length; at++) {
          const char = text[at];
          if (char === "\\" && open !== "'") at++;
          else if (char === open) open = "";
          else if (open === "" && (char === "'" || char === '"')) open = char;
        }
        return open !== "";
      });
    }

    /** `list.map(safeShellQuote).join(" ")`, or with an arrow that only quotes. */
    function isQuotedList(node) {
      if (calleeName(node.callee) !== "join") return false;
      const mapped = unwrap(node.callee.object);
      if (mapped?.type !== "CallExpression" || calleeName(mapped.callee) !== "map") return false;
      const mapper = mapped.arguments[0];
      if (mapper?.type === "Identifier") return mapper.name === QUOTE;
      return mapper?.type === "ArrowFunctionExpression" && isQuoted(mapper.body);
    }

    /** The template strings a command argument can be. */
    function templates(raw, depth = 0) {
      const node = unwrap(raw);
      if (!node || depth > 4) return [];
      if (node.type === "TemplateLiteral") return [node];
      if (node.type === "ConditionalExpression") {
        return [...templates(node.consequent, depth + 1), ...templates(node.alternate, depth + 1)];
      }
      if (node.type === "Identifier") return templates(constValue(node), depth + 1);
      return [];
    }

    /** Whether the command line begins with `git`, also through a leading `const`. */
    function startsWithGit(template, depth = 0) {
      const text = template.quasis[0].value.raw;
      if (text !== "") return /^\s*git(\s|$)/.test(text);
      if (depth > 4) return false;
      return templates(template.expressions[0]).some((inner) => startsWithGit(inner, depth + 1));
    }

    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (!name || !Object.hasOwn(COMMAND_ARGUMENT, name)) return;
        for (const template of templates(node.arguments[COMMAND_ARGUMENT[name]])) {
          if (!ADDS_GIT_ITSELF.has(name) && !startsWithGit(template)) continue;
          const inside = insideQuotes(template);
          template.expressions.forEach((part, index) => {
            const doubled = inside[index] && usesQuote(part);
            if (reported.has(part) || (isQuoted(part) && !doubled)) return;
            reported.add(part);
            context.report({
              node: part,
              messageId: doubled ? "insideQuotes" : "unquoted",
              data: { value: sourceCode.getText(part) },
            });
          });
        }
      },
    };
  },
};
