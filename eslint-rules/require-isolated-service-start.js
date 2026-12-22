/**
 * @fileoverview A script or test may not start a Minsky service with this machine's configuration
 * (mt#5971).
 *
 * A service that finds a database connects to it and runs its start-up jobs there. Thirteen scripts
 * started one with the environment they had inherited, so on the principal's Mac they reached the
 * live database, and one replaced the record by which others find the live server.
 *
 * WHAT COUNTS AS A START: a list with "mcp", "cockpit" or "ops" followed by "start" or "proxy", or
 * one that names the reviewer's start script.
 *
 * WHAT IS ACCEPTED:
 *   - in the arguments of a call that starts a process: options that spread the helper's `place`,
 *     or an `env` written out there that sets HOME and does not spread `process.env`;
 *   - anywhere else, as in `services.start([...])`: the file imports the helper.
 *
 * A script that needs the real configuration, or builds its environment elsewhere, says so with
 * `eslint-disable-next-line` and a reason.
 *
 * NOT SEEN: a start written as one shell string, and a list put together from variables.
 */

const SERVICES = new Set(["mcp", "cockpit", "ops"]);
const STARTS = new Set(["start", "proxy"]);
const REVIEWER_START = /(^|\/)local-start\.ts$/;
const PROCESS_CALLS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);
const HELPER = /\/isolated-(services|environment)$/;

const text = (node) =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : "";

function startsService({ elements }) {
  return elements.some(
    (element, i) =>
      (SERVICES.has(text(element)) && STARTS.has(text(elements[i + 1]))) ||
      REVIEWER_START.test(text(element))
  );
}

const calledName = ({ callee }) =>
  (callee.type === "MemberExpression" ? callee.property : callee).name;

function keyOf(property) {
  return property.type === "Property" ? (property.key.name ?? property.key.value) : undefined;
}

/** What the list is handed to, directly or as `{ cmd: [...] }`. */
const receiverOf = ({ parent }) => (keyOf(parent) === "cmd" ? parent.parent.parent : parent);

/** `...services.place(x)`, or `...place` for a variable that holds one. */
function spreadsPlace({ type, argument }) {
  if (type !== "SpreadElement") return false;
  return argument.type === "CallExpression"
    ? calledName(argument) === "place"
    : argument.name === "place";
}

function isOwnEnvironment(env) {
  if (env?.type !== "ObjectExpression") return false;
  return (
    env.properties.some((property) => keyOf(property) === "HOME") &&
    env.properties.every((property) => property.type !== "SpreadElement")
  );
}

function isIsolatedCall(call, list) {
  const options = call.arguments.findLast(
    (argument) => argument !== list && argument.type === "ObjectExpression"
  );
  if (!options) return false;
  const env = options.properties.find((property) => keyOf(property) === "env")?.value;
  return options.properties.some(spreadsPlace) || isOwnEnvironment(env);
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require scripts and tests to start Minsky services without the real configuration",
    },
    schema: [],
    messages: {
      ownConfiguration:
        "This starts a Minsky service with this machine's configuration, so it can reach the live " +
        "database. Use createIsolatedServices() from src/utils/test-utils/isolated-services.ts " +
        "(isolatedMinsky() in tests). If the real configuration is intended, or the environment is " +
        "built elsewhere, disable this rule for the line and give the reason.",
    },
  },
  create(context) {
    let usesHelper = false;
    const elsewhere = [];
    return {
      ImportDeclaration(node) {
        if (HELPER.test(text(node.source))) usesHelper = true;
      },
      ArrayExpression(node) {
        if (!startsService(node)) return;
        const receiver = receiverOf(node);
        if (receiver.type === "CallExpression" && PROCESS_CALLS.has(calledName(receiver))) {
          if (!isIsolatedCall(receiver, node)) {
            context.report({ node, messageId: "ownConfiguration" });
          }
          return;
        }
        elsewhere.push(node);
      },
      "Program:exit"() {
        if (usesHelper) return;
        for (const node of elsewhere) context.report({ node, messageId: "ownConfiguration" });
      },
    };
  },
};
