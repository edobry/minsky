/**
 * @fileoverview Recognizes database calls, and code that runs once per item of a
 * collection. Shared by `no-db-call-in-loop` and `no-unguarded-bulk-upsert` (mt#5949).
 *
 * Syntax and scope of ONE file, no type information. A query behind a service or a
 * repository in another file is not seen.
 */

/** Names a Drizzle database or transaction goes by here: `db`, `tx`, `this.db`, `readDb`. */
const DB_RECEIVER = /^(?:db|tx|trx|sp|executor|database|\w+D[bB])$/;
const DB_METHODS = new Set([
  "select",
  "selectDistinct",
  "selectDistinctOn",
  "insert",
  "update",
  "delete",
  "execute",
  "transaction",
]);
/** postgres.js: an awaited `sql` template, and `sql.unsafe(...)`. */
const SQL_CLIENT = /^(?:sql|pg|\w*Sql)$/;

/**
 * One loop round handles many items, which is what the rules ask for. Two different
 * questions: an ITEM called `chunk` is many rows, and a COLLECTION holds many rows per
 * item only when it is a collection OF chunks. `for (const row of chunk)` is one row per
 * round (mt#6068).
 */
const CHUNK_ITEM_NAME = /chunk|batch|page|slice/i;
const CHUNKS_NAME = /chunks|batches|pages|slices/i;
/** `chunk(rows, 500)`, `chunkArray(...)`, `batched(...)`. Not `rows.slice(...)`. */
const CHUNKER_NAME = /^(?:chunk|batch)/i;
/** Methods whose result holds the items of the list they are called on. */
const SAME_ITEMS_METHODS = new Set([
  "entries",
  "values",
  "from",
  "filter",
  "map",
  "slice",
  "concat",
]);
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;
const PER_ITEM_METHODS = new Set(["map", "forEach", "flatMap"]);
const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ChainExpression",
]);

export const isFunction = (node) => FUNCTION_TYPES.has(node?.type);

export function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) current = current.expression;
  return current;
}

/** Last name of a receiver: `db` for `db`, `this.db` and `ctx.db`. */
function receiverName(node) {
  const target = unwrap(node);
  if (target?.type === "Identifier") return target.name;
  if (target?.type === "MemberExpression" && target.property.type === "Identifier") {
    return target.property.name;
  }
  return null;
}

export function methodName(call) {
  const callee = unwrap(call?.type === "CallExpression" ? call.callee : null);
  if (callee?.type !== "MemberExpression" || callee.computed) return null;
  return callee.property.name;
}

/** The call that starts a statement: `db.insert(...)`, not the `.values(...)` after it. */
export function isDbCall(node) {
  if (node.type === "TaggedTemplateExpression") {
    return node.parent?.type === "AwaitExpression" && SQL_CLIENT.test(receiverName(node.tag) ?? "");
  }
  const method = methodName(node);
  if (!method) return false;
  const receiver = receiverName(node.callee.object) ?? "";
  if (method === "unsafe") return SQL_CLIENT.test(receiver);
  return DB_METHODS.has(method) && DB_RECEIVER.test(receiver);
}

/** The variable an identifier refers to, or null. */
function findVariable(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
  return null;
}

/** What an identifier was declared as: its definition, when there is exactly one. */
export function definitionOf(sourceCode, identifier) {
  const variable = findVariable(sourceCode, identifier);
  return variable?.defs.length === 1 ? variable.defs[0] : null;
}

/** The function of this file that a call runs, for `name(...)` and `this.name(...)`. */
export function calledFunction(sourceCode, call) {
  if (call.type !== "CallExpression") return null;
  const callee = unwrap(call.callee);
  if (callee.type === "Identifier") {
    const definition = definitionOf(sourceCode, callee);
    if (definition?.type === "FunctionName") return definition.node;
    const init = definition?.type === "Variable" ? unwrap(definition.node.init) : null;
    return isFunction(init) ? init : null;
  }
  if (callee.type === "MemberExpression" && callee.object.type === "ThisExpression") {
    let owner = callee.parent;
    while (owner && owner.type !== "ClassBody") owner = owner.parent;
    const member = owner?.body.find((m) => m.key?.name === callee.property.name);
    return isFunction(member?.value) ? member.value : null;
  }
  return null;
}

/** A list written out in the code. Its length does not grow with the data. */
function isFixedList(sourceCode, node, depth = 0) {
  const list = unwrap(node);
  if (list?.type === "ArrayExpression") {
    return list.elements.every((element) => element?.type !== "SpreadElement");
  }
  if (list?.type !== "Identifier" || depth > 3) return false;
  if (CONSTANT_NAME.test(list.name)) return true;
  const definition = definitionOf(sourceCode, list);
  if (definition?.type !== "Variable" || definition.parent?.kind !== "const") return false;
  const init = unwrap(definition.node.init);
  // An empty array is filled later, so it says nothing about the length.
  if (init?.type === "ArrayExpression" && init.elements.length === 0) return false;
  return init ? isFixedList(sourceCode, init, depth + 1) : false;
}

const namesChunk = (node) => CHUNK_ITEM_NAME.test(receiverName(node) ?? "");

/** Whether each item of this list is itself many rows. */
function holdsChunks(node) {
  let source = unwrap(node);
  if (source?.type === "AwaitExpression") source = unwrap(source.argument);
  if (source?.type !== "CallExpression") return CHUNKS_NAME.test(receiverName(source) ?? "");
  if (SAME_ITEMS_METHODS.has(methodName(source))) {
    const { object } = source.callee;
    // `Object.values(x)` and `Array.from(x)` take the list as an argument.
    const takesList = object.name === "Object" || object.name === "Array";
    return holdsChunks(takesList ? source.arguments[0] : object);
  }
  const name = receiverName(source.callee) ?? "";
  return CHUNKER_NAME.test(name) || CHUNKS_NAME.test(name);
}

function isPerItemCollection(sourceCode, item, collection) {
  const source = unwrap(collection);
  return !namesChunk(item) && !holdsChunks(source) && !isFixedList(sourceCode, source);
}

/** `for (let i = 0; i < items.length; i++)`. A larger step means chunks. */
function indexedCollection(loop) {
  const { test, update } = loop;
  const stepsByOne =
    update?.type === "UpdateExpression" ||
    (update?.type === "AssignmentExpression" && update.right.value === 1);
  const limit = test?.type === "BinaryExpression" ? unwrap(test.right) : null;
  const isLength = limit?.type === "MemberExpression" && limit.property.name === "length";
  return stepsByOne && isLength ? limit.object : null;
}

/**
 * The closest loop that runs `node` once per item of a collection, or null.
 *
 * `while` and `for (;;)` are not counted: here they page through data, poll or retry.
 * A callback written inside a call counts as part of the code around it, as in
 * `runningFunctions`: `withPgPoolRetry(() => ...)`, `db.transaction(async (tx) => ...)`,
 * `limit(() => ...)` (mt#6068).
 */
export function perItemLoop(sourceCode, node) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type === "ForOfStatement" && parent.body === child) {
      const { left } = parent;
      const item = left.type === "VariableDeclaration" ? left.declarations[0].id : left;
      if (isPerItemCollection(sourceCode, item, parent.right)) return parent;
    } else if (parent.type === "ForStatement" && parent.body === child) {
      const collection = indexedCollection(parent);
      if (collection && isPerItemCollection(sourceCode, null, collection)) return parent;
    } else if (isFunction(parent)) {
      const call = parent.parent;
      if (call?.type !== "CallExpression" || !call.arguments.includes(parent)) return null;
      const perItem = call.arguments[0] === parent && PER_ITEM_METHODS.has(methodName(call));
      if (perItem && isPerItemCollection(sourceCode, parent.params[0], call.callee.object)) {
        return call;
      }
    }
  }
  return null;
}

/** The function a node is written in, or null at the top level of the file. */
function enclosingFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isFunction(parent)) return parent;
  }
  return null;
}

/**
 * The functions that run a node when they are called. A callback counts as part of the
 * function around it: `db.transaction(async (tx) => ...)`.
 */
export function runningFunctions(node) {
  const functions = [];
  for (let fn = enclosingFunction(node); fn; fn = enclosingFunction(fn)) {
    functions.push(fn);
    if (fn.parent?.type !== "CallExpression") break;
  }
  return functions;
}
