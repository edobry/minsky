/**
 * Compares what each program's code does with tables to what deploy/minikube/logins.sql
 * allows its login (mt#6014). A missing right shows up only when the program runs that line,
 * which can be weeks after the merge that added it.
 *
 * The code side follows the imports of a program's entry points and collects the drizzle
 * calls and the SQL text in every file it reaches, as TypeScript's parser reads them. That is more than a program runs, so
 * `NOT_RUN` lists what it can reach but never does. SQL that is put together at run time is
 * not seen. `verify-programs-on-own-logins.ts` covers that by running the programs.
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
  { login: "minsky_ops", entries: ["src/commands/ops/package-lifecycle-tick.ts"] },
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
  // It only plans (PACKAGE_LIFECYCLE_EXECUTE=false). These belong to carrying the plan out.
  minsky_ops: { tasks: "U", task_specs: "SIU", work_package_transfers: "SI", system_events: "I" },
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

/** The rights that SQL text needs, as [table, letters]. */
function* sqlUses(sql: string): Generator<[string | undefined, string]> {
  const table = '"?(?:public"?\\."?)?(\\w+)"?';
  const all = (pattern: string) => sql.matchAll(new RegExp(pattern, "gi"));
  // The rest is only looked at, not consumed, so that a second statement is found as well.
  // Reading a row back, and a conflict target, also take SELECT.
  for (const [, name, rest = ""] of all(`\\binsert\\s+into\\s+${table}(?=([^;]*))`)) {
    const reads = /\breturning\b|\bon\s+conflict\b/i.test(rest) ? "S" : "";
    yield [name, `I${reads}${/\bdo\s+update\b/i.test(rest) ? "U" : ""}`];
  }
  const alias = "(?:as\\s+)?(?:\\w+\\s+)?";
  for (const [, name] of all(`\\bupdate\\s+(?:only\\s+)?${table}\\s+${alias}set\\b`))
    yield [name, "SU"];
  for (const [, name] of all(`\\bdelete\\s+from\\s+(?:only\\s+)?${table}`)) yield [name, "SD"];
  // FOR UPDATE and its relatives need UPDATE.
  const locks = /\bfor\s+(?:no\s+key\s+)?(?:key\s+)?(?:update|share)\b/i.test(sql);
  for (const [, name] of all(`\\b(?:from|join)\\s+(?:only\\s+)?${table}`))
    yield [name, locks ? "SU" : "S"];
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
  /** Other names of a table in this file. */
  const local = new Map<string, string>();

  /** The table that an expression names: a constant, `schema.constant`, or `alias(constant)`. */
  const tableOf = (node: ts.Node | undefined): string | undefined => {
    if (!node) return undefined;
    if (ts.isCallExpression(node) && node.expression.getText() === "alias") {
      return tableOf(node.arguments[0]);
    }
    const name = ts.isIdentifier(node)
      ? node.text
      : ts.isPropertyAccessExpression(node)
        ? node.name.text
        : "";
    const table = local.get(name) ?? constants.get(name) ?? name;
    return tables.has(table) ? table : undefined;
  };
  const add = (table: string | undefined, letters: string) => {
    if (table && tables.has(table)) for (const letter of letters) uses.add(`${table} ${letter}`);
  };

  /** The methods called on the result of a call, in the same chain. */
  const methodsAfter = (call: ts.CallExpression): Set<string> => {
    const methods = new Set<string>();
    let node: ts.Node = call;
    while (ts.isPropertyAccessExpression(node.parent) && ts.isCallExpression(node.parent.parent)) {
      methods.add(node.parent.name.text);
      node = node.parent.parent;
    }
    return methods;
  };

  /** SQL text with each table constant replaced by its name, nested pieces included. */
  const sqlText = (node: ts.Node): string => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      const parts = node.templateSpans.map((s) => sqlText(s.expression) + s.literal.text);
      return node.head.text + parts.join("");
    }
    if (ts.isTaggedTemplateExpression(node)) return sqlText(node.template);
    if (ts.isCallExpression(node)) return node.arguments.map(sqlText).join(" ");
    if (ts.isBinaryExpression(node)) return sqlText(node.left) + sqlText(node.right);
    if (ts.isParenthesizedExpression(node)) return sqlText(node.expression);
    if (ts.isConditionalExpression(node)) {
      return `${sqlText(node.whenTrue)} ${sqlText(node.whenFalse)}`;
    }
    return ts.isIdentifier(node) ? (tableOf(node) ?? " ") : " ";
  };

  const names = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName) {
      const table = constants.get(node.propertyName.text);
      if (table) local.set(node.name.text, table);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const isTable = ts.isIdentifier(node.initializer) || ts.isCallExpression(node.initializer);
      const table = isTable ? tableOf(node.initializer) : undefined;
      if (table) local.set(node.name.text, table);
    }
    ts.forEachChild(node, names);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const table = tableOf(node.arguments[0]);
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
    }
    // A table that is named only through its columns, or under another name.
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const { text } = node.expression;
      if (constants.has(text) || local.has(text)) add(tableOf(node.expression), "S");
    }
    if (ts.isCallExpression(node) && node.expression.getText() === "alias") add(tableOf(node), "S");
    const joined =
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
    if (joined || ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) {
      for (const [table, letters] of sqlUses(sqlText(node))) add(table, letters);
    }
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

export function checkLoginRights(
  root: string,
  loginsSql: string = read(join(root, LOGINS_SQL))
): RightsReport {
  const { tables, constants } = readTables(root);
  const rights = parseRights(loginsSql, new Set([...tables, "recent_plan_readings"]));
  const imports = new Map<string, string[]>();
  const usesOf = new Map<string, Set<string>>();
  const report: RightsReport = { missing: [], stale: [], found: {} };

  for (const { login, entries } of PROGRAMS) {
    const needed = new Map<string, string>();
    for (const file of reachable(root, entries, imports)) {
      const uses = usesOf.get(file) ?? tableUses(read(file), tables, constants, file);
      usesOf.set(file, uses);
      for (const use of uses) if (!needed.has(use)) needed.set(use, relative(root, file));
    }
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
