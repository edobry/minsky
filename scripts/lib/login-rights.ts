/**
 * Compares what each program's code does with tables to what deploy/minikube/logins.sql
 * allows its login (mt#6014). A missing right shows up only when the program runs that line,
 * which can be weeks after the merge that added it.
 *
 * The code side follows the imports of a program's entry points. TypeScript's parser reads
 * every file it reaches, and the drizzle calls and the SQL text in it are collected. That is
 * more than a program runs, so `NOT_RUN` lists what it can reach but never does.
 *
 * Not seen: SQL whose table, or whose RETURNING or ON CONFLICT, comes from a function or
 * another file. `verify-programs-on-own-logins.ts` covers that by running the programs.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

/** S, I, U and D, as in SELECT, INSERT, UPDATE and DELETE. */
type Right = "S" | "I" | "U" | "D";
const RIGHTS: Record<string, Right> = { SELECT: "S", INSERT: "I", UPDATE: "U", DELETE: "D" };
const LOGINS_SQL = "deploy/minikube/logins.sql";

interface Program {
  login: string;
  entries: string[];
}

/**
 * minsky_migrate is left out, because it owns every table and so has no right to miss. What
 * runs with it, the init container of the Reviewer included, is run by
 * `verify-database-logins.ts`.
 */
export const PROGRAMS: Program[] = [
  { login: "minsky_cli", entries: ["src/adapters/shared/commands/index.ts", ".minsky/hooks/*.ts"] },
  {
    login: "minsky_mcp",
    entries: ["src/commands/mcp/start-command.ts", "src/adapters/shared/commands/index.ts"],
  },
  { login: "minsky_cockpit", entries: ["src/cockpit/server.ts"] },
  {
    login: "minsky_native_ops",
    entries: [
      "src/commands/ops/*-tick.ts",
      "scripts/sample-capacity.ts",
      "scripts/calibrate-capacity.ts",
      "scripts/reconcile-capacity-subscriptions.ts",
    ],
  },
  {
    login: "minsky_ops",
    entries: [
      "src/commands/ops/package-lifecycle-tick.ts",
      "src/commands/ops/table-writes-tick.ts",
      // table-writes files its task through this, which it gets from the container.
      "packages/domain/src/tasks/minskyTaskBackend.ts",
    ],
  },
  { login: "minsky_native_reviewer", entries: ["services/reviewer/src/server.ts"] },
  { login: "minsky_reviewer", entries: ["services/reviewer/src/server.ts"] },
];

/** The Reviewer reads and closes tasks through services that can do much more. */
const REVIEWER_NOT_RUN = {
  // Creating, editing and deleting tasks.
  tasks: "ID",
  task_specs: "IUD",
  task_relationships: "IUD",
  deleted_task_ids: "SI",
  // Starting a workspace, and claiming one.
  sessions: "I",
  presence_claims: "IU",
  // Writing memories: it looks one up by its id.
  memories: "IUD",
  // Judging a finished conversation, which is off (MINSKY_AUTHORSHIP_TIER_JUDGING).
  agent_transcripts: "SIU",
  transcript_lines: "S",
  agent_spawns: "S",
  subagent_invocations: "S",
  provenance: "IU",
  // Fetching the messages of a wake-up, which the Minsky server does.
  wake_pending: "U",
  // Creating a watch.
  pr_watches: "I",
};

/** Code that a program can reach but never runs, by login and table. */
export const NOT_RUN: Record<string, Record<string, string>> = {
  minsky_native_reviewer: REVIEWER_NOT_RUN,
  // In Minikube it also keeps the workspace record (REVIEWER_WORKSPACE_CLEANUP=false).
  minsky_reviewer: { ...REVIEWER_NOT_RUN, sessions: "ID", presence_claims: "IUD" },
  // package-lifecycle only plans (PACKAGE_LIFECYCLE_EXECUTE=false): the updates, transfers and
  // events belong to carrying the plan out. table-writes files tasks and deletes none.
  minsky_ops: {
    tasks: "UD",
    task_specs: "D",
    deleted_task_ids: "I",
    work_package_transfers: "SI",
    system_events: "I",
  },
};

const read = (path: string): string => readFileSync(path, "utf8") as string;

function files(root: string, pattern: string): string[] {
  const found = [...new Glob(pattern).scanSync({ cwd: root, dot: true })];
  return found.filter((file) => !/\.test\.tsx?$/.test(file)).map((file) => join(root, file));
}

/** Every table and view, and the drizzle constant that stands for it. */
function readTables(root: string): { tables: Set<string>; constants: Map<string, string> } {
  const tables = new Set<string>();
  const schema = join(root, "packages/domain/src/storage/migrations/pg/bootstrap/full-schema.sql");
  const sql = [schema, ...files(root, "services/reviewer/migrations/pg/*.sql")]
    .map(read)
    .join("\n");
  const created = /CREATE (?:TABLE|VIEW) (?:IF NOT EXISTS )?(?:"?public"?\.)?"(\w+)"/g;
  for (const [, name] of sql.matchAll(created)) if (name) tables.add(name);

  const constants = new Map<string, string>();
  const sources = [
    ...files(root, "packages/domain/src/storage/schemas/*.ts"),
    ...files(root, "services/reviewer/src/db/**/*.ts"),
  ];
  for (const source of sources) {
    const declared =
      /export const (\w+)\s*=\s*(?:pg(?:Table|View)|createEmbeddingsTable)\(\s*(?:\{\s*tableName:\s*)?"(\w+)"/g;
    for (const [, constant, table] of read(source).matchAll(declared)) {
      if (constant && table) constants.set(constant, table);
    }
  }
  return { tables, constants };
}

/** What logins.sql leaves each login with, as if the file had just run. */
export function parseRights(sql: string, tables: ReadonlySet<string>): Map<string, Set<string>> {
  const rights = new Map<string, Set<string>>();
  const plain = sql.replace(/--.*$/gm, "");
  const statement = /\b(GRANT|REVOKE)\s+([A-Z, ]+?)\s+ON\s+([^;']+?)\s+(?:TO|FROM)\s+([\w\s,]+);/g;
  for (const [, verb, what, on, to] of plain.matchAll(statement)) {
    if (!what || !on || !to) continue;
    const all = /^ALL TABLES IN SCHEMA public$/.test(on.trim());
    const names = all ? [...tables] : [...on.matchAll(/public\.(\w+)/g)].map((m) => m[1] ?? "");
    const letters =
      what.trim() === "ALL"
        ? Object.values(RIGHTS)
        : what.split(",").flatMap((word) => RIGHTS[word.trim()] ?? []);
    for (const login of to.split(",").map((name) => name.trim())) {
      const own = rights.get(login) ?? new Set<string>();
      rights.set(login, own);
      for (const name of names) {
        for (const letter of letters) {
          if (verb === "GRANT") own.add(`${name} ${letter}`);
          else own.delete(`${name} ${letter}`);
        }
      }
    }
  }
  return rights;
}

const WRITES: Record<string, string> = { insert: "I", update: "SU", delete: "SD" };

/**
 * The rights that SQL text needs, as [table, letters]. `a|b` in place of a table stands for
 * one of the two.
 */
function* sqlUses(sql: string): Generator<[string, string]> {
  const table = '"?(?:public"?\\."?)?([\\w|]+)"?';
  // The rest of the statement is only looked at, not consumed, so that a second write or a
  // join in it is found as well.
  function* all(pattern: string): Generator<[string, string]> {
    for (const [, names = "", rest = ""] of sql.matchAll(
      new RegExp(`${pattern}(?=([^;]*))`, "gi")
    )) {
      for (const name of names.split("|")) yield [name, rest];
    }
  }
  // Reading a row back, and a conflict target, also take SELECT.
  for (const [name, rest] of all(`\\binsert\\s+into\\s+${table}`)) {
    const reads = /\breturning\b|\bon\s+conflict\b/i.test(rest) ? "S" : "";
    yield [name, `I${reads}${/\bdo\s+update\b/i.test(rest) ? "U" : ""}`];
  }
  const alias = "(?:as\\s+)?(?:\\w+\\s+)?";
  for (const [name] of all(`\\bupdate\\s+(?:only\\s+)?${table}\\s+${alias}set\\b`)) {
    yield [name, "SU"];
  }
  for (const [name] of all(`\\bdelete\\s+from\\s+(?:only\\s+)?${table}`)) yield [name, "SD"];
  // FOR UPDATE and its relatives need UPDATE.
  const lock = /\bfor\s+(?:no\s+key\s+)?(?:key\s+)?(?:update|share)\b/i;
  for (const [name, rest] of all(`\\b(?:from|join)\\s+(?:only\\s+)?${table}`)) {
    yield [name, lock.test(rest) ? "SU" : "S"];
  }
}

/** `(x)`, `x as T`, `<T>x`, `x!` and `x satisfies T` are all x. */
function isWrapper(node: ts.Node): node is ts.Node & { expression: ts.Expression } {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

/**
 * What one file does with tables, as "table letter". The file is parsed, so a comment is a
 * comment and a string is a string, whatever characters they hold.
 */
export function tableUses(
  source: string,
  tables: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
  file = "file.ts"
): Set<string> {
  const uses = new Set<string>();
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const root = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  // What a name can stand for. Two functions can use one name for two things, so all count.
  const local = new Map<string, Set<string>>();
  const pieces = new Map<string, ts.Expression[]>();

  const unwrap = (node: ts.Node): ts.Node => (isWrapper(node) ? unwrap(node.expression) : node);
  /** The last name of `a` or `a.b`. */
  const nameOf = (node: ts.Node): string => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    return ts.isIdentifier(node) ? node.text : "";
  };
  /** The tables that a constant, `schema.constant`, `alias(constant)` or `x ? a : b` can be. */
  const knownTables = (wrapped: ts.Node | undefined): string[] => {
    if (!wrapped) return [];
    const node = unwrap(wrapped);
    if (ts.isConditionalExpression(node)) {
      return [...knownTables(node.whenTrue), ...knownTables(node.whenFalse)];
    }
    if (ts.isCallExpression(node)) {
      return nameOf(node.expression) === "alias" ? knownTables(node.arguments[0]) : [];
    }
    const constant = constants.get(nameOf(node));
    return [...(constant ? [constant] : []), ...(local.get(nameOf(node)) ?? [])];
  };
  const add = (names: string[], letters: string) => {
    for (const table of names) {
      if (tables.has(table)) for (const letter of letters) uses.add(`${table} ${letter}`);
    }
  };

  /** The methods called on the result of a call, in the same chain. */
  const methodsAfter = (call: ts.CallExpression): Set<string> => {
    const methods = new Set<string>();
    let node: ts.Node = call;
    let method = "";
    for (;;) {
      const { parent } = node;
      if (ts.isPropertyAccessExpression(parent)) method = parent.name.text;
      else if (ts.isCallExpression(parent) && parent.expression === node) methods.add(method);
      else if (!isWrapper(parent)) return methods;
      node = parent;
    }
  };

  /** SQL text with each table constant replaced by its name, nested pieces included. */
  const sqlText = (wrapped: ts.Node, open: ReadonlySet<string> = new Set()): string => {
    const node = unwrap(wrapped);
    const text = (part: ts.Node) => sqlText(part, open);
    const known = knownTables(node);
    if (known.length > 0) return known.join("|");
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      const parts = node.templateSpans.map((s) => text(s.expression) + s.literal.text);
      return node.head.text + parts.join("");
    }
    if (ts.isTaggedTemplateExpression(node)) return text(node.template);
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(text).join(" ");
    if (ts.isCallExpression(node)) {
      const list = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.expression
        : node;
      const joined = ts.isArrayLiteralExpression(list) ? text(list) : "";
      return [joined, ...node.arguments.map(text)].join(" ");
    }
    if (ts.isBinaryExpression(node)) return text(node.left) + text(node.right);
    if (ts.isConditionalExpression(node)) return `${text(node.whenTrue)} ${text(node.whenFalse)}`;
    if (!ts.isIdentifier(node) || open.has(node.text)) return " ";
    const inside = new Set([...open, node.text]);
    return ` ${(pieces.get(node.text) ?? []).map((piece) => sqlText(piece, inside)).join(" ")} `;
  };

  const names = (node: ts.Node): void => {
    const [name, value] = ts.isImportSpecifier(node)
      ? [node.name, node.propertyName]
      : ts.isVariableDeclaration(node)
        ? [node.name, node.initializer]
        : [];
    if (name && value && ts.isIdentifier(name)) {
      const known = knownTables(value);
      if (known.length > 0)
        local.set(name.text, new Set([...(local.get(name.text) ?? []), ...known]));
      else if (ts.isExpression(value)) {
        pieces.set(name.text, [...(pieces.get(name.text) ?? []), value]);
      }
    }
    ts.forEachChild(node, names);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const method = nameOf(unwrap(node.expression));
      const [first] = node.arguments;
      // Without a constant of that name, the name itself can be a table.
      const table = first ? [...knownTables(first), nameOf(unwrap(first))] : [];
      const after = methodsAfter(node);
      add(table, WRITES[method] ?? "");
      if (method === "insert") {
        // Reading a row back, and a conflict target, also take SELECT.
        const conflict = [...after].some((name) => name.startsWith("onConflict"));
        if (conflict || after.has("returning")) add(table, "S");
        if (after.has("onConflictDoUpdate")) add(table, "U");
      }
      // SELECT ... FOR UPDATE and its relatives need UPDATE.
      if (method === "from" || /join$/i.test(method)) add(table, after.has("for") ? "SU" : "S");
      if (method === "alias") add(table, "S");
    }
    // A table that is named only through its columns, or under another name.
    if (ts.isPropertyAccessExpression(node)) add(knownTables(node.expression), "S");
    const isText =
      ts.isTemplateExpression(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isArrayLiteralExpression(node) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken);
    if (isText) for (const [table, letters] of sqlUses(sqlText(node))) add([table], letters);
    ts.forEachChild(node, visit);
  };
  names(root);
  visit(root);
  return uses;
}

/** Every file of this repository that the entry points import, directly or not. */
function reachable(root: string, entries: string[], imports: Map<string, string[]>): Set<string> {
  // The tsx loader stumbles over generics that are fine in a .ts file.
  const plain = new Bun.Transpiler({ loader: "ts" });
  const jsx = new Bun.Transpiler({ loader: "tsx" });
  const importsOf = (file: string): string[] => {
    const known = imports.get(file);
    if (known) return known;
    const found: string[] = [];
    for (const { path } of (file.endsWith("x") ? jsx : plain).scanImports(
      read(file).replace(/^#!.*/, "")
    )) {
      try {
        const target = Bun.resolveSync(path, dirname(file));
        if (target.startsWith(`${root}/`) && !target.includes("/node_modules/")) {
          if (/\.tsx?$/.test(target)) found.push(target);
        }
      } catch {
        // intentional-swallow: an optional or generated module that is not built here
      }
    }
    imports.set(file, found);
    return found;
  };
  const seen = new Set(entries.flatMap((entry) => files(root, entry)));
  for (const file of seen) for (const target of importsOf(file)) seen.add(target);
  return seen;
}

export interface RightsReport {
  /** Uses that logins.sql does not allow, as "login table letter (file)". */
  missing: string[];
  /** Entries of NOT_RUN that no code needs any more, as "login table letter". */
  stale: string[];
  /** Uses found per login, to show that the search found something. */
  found: Record<string, number>;
}

interface ProgramRights {
  root: string;
  tables: ReadonlySet<string>;
  programs: ReadonlyArray<{ login: string; needed: ReadonlyMap<string, string> }>;
}

/** Collect one checkout's requirements without consulting the grants being checked. */
export function scanProgramRights(root: string): ProgramRights {
  const { tables, constants } = readTables(root);
  const imports = new Map<string, string[]>();
  const usesOf = new Map<string, Set<string>>();
  const programs = PROGRAMS.map(({ login, entries }) => {
    const needed = new Map<string, string>();
    for (const file of reachable(root, entries, imports)) {
      const uses = usesOf.get(file) ?? tableUses(read(file), tables, constants, file);
      usesOf.set(file, uses);
      for (const use of uses) if (!needed.has(use)) needed.set(use, relative(root, file));
    }
    return { login, needed };
  });
  return { root, tables: new Set([...tables, "recent_plan_readings"]), programs };
}

/** A root always starts a fresh scan. Pass a scan to compare policies on the same sources. */
export function checkLoginRights(source: string | ProgramRights, loginsSql?: string): RightsReport {
  const { root, tables, programs } =
    typeof source === "string" ? scanProgramRights(source) : source;
  const rights = parseRights(loginsSql ?? read(join(root, LOGINS_SQL)), tables);
  const report: RightsReport = { missing: [], stale: [], found: {} };
  for (const { login, needed } of programs) {
    report.found[login] = needed.size;
    const own = rights.get(login) ?? new Set<string>();
    const excused = new Set(
      Object.entries(NOT_RUN[login] ?? {}).flatMap(([table, letters]) =>
        [...letters].map((letter) => `${table} ${letter}`)
      )
    );
    for (const [use, file] of needed) {
      if (!own.has(use) && !excused.has(use)) report.missing.push(`${login} ${use} (${file})`);
    }
    for (const use of excused) {
      if (!needed.has(use) || own.has(use)) report.stale.push(`${login} ${use}`);
    }
  }
  return report;
}
