/**
 * Compares what each program's code does with tables to what deploy/minikube/logins.sql
 * allows its login (mt#6014). A missing right shows up only when the program runs that line,
 * which can be weeks after the merge that added it.
 *
 * The code side follows the imports of a program's entry points and collects the drizzle
 * calls and the SQL text in every file it reaches. That is more than a program runs, so
 * `NOT_RUN` lists what it can reach but never does. SQL that is put together at run time is
 * not seen. `verify-programs-on-own-logins.ts` covers that by running the programs.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Glob } from "bun";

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

/** What one file does with tables, as "table letter". */
export function tableUses(
  source: string,
  tables: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>
): Set<string> {
  const uses = new Set<string>();
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const add = (name: string | undefined, letters: string) => {
    const table = constants.get(name ?? "") ?? name ?? "";
    if (tables.has(table)) for (const letter of letters) uses.add(`${table} ${letter}`);
  };
  // The rest of the statement is only looked at, not consumed, so that a join or a second
  // write in the same statement is found as well. Reading a row back, and a conflict target,
  // also take SELECT.
  for (const [, call, name, rest = ""] of code.matchAll(
    /\.(insert|update|delete)\(\s*(?:schema\.)?(\w+)\s*\)(?=([^;]*))/g
  )) {
    add(name, (call ?? "").charAt(0).toUpperCase());
    if (call !== "insert" || /returning|onConflict/.test(rest)) add(name, "S");
    if (/onConflictDoUpdate/.test(rest)) add(name, "U");
  }
  // SELECT ... FOR UPDATE and its relatives need UPDATE.
  for (const [, name, rest = ""] of code.matchAll(
    /\.(?:from|\w*[jJ]oin)\(\s*(?:schema\.)?(\w+)(?=([^;]*))/g
  )) {
    add(name, /\.for\(\s*["']/.test(rest) ? "SU" : "S");
  }
  // A table under another name, or named only through its columns.
  for (const [, aliased, owner = ""] of code.matchAll(/\balias\(\s*(\w+)|\b(\w+)\.\w/g)) {
    const constant = aliased ?? owner;
    if (constants.has(constant)) add(constant, "S");
  }
  // SQL text.
  const table = '(?:"?public"?\\.)?(?:\\$\\{)?"?(\\w+)';
  const sql = (pattern: string) => code.matchAll(new RegExp(pattern, "gi"));
  for (const [, name, rest = ""] of sql(`insert\\s+into\\s+${table}(?=([^;\`]*))`)) {
    add(name, /do\s+update/i.test(rest) ? "SIU" : "I");
  }
  for (const [, name] of sql(`\\bupdate\\s+${table}"?\\}?\\s+(?:as\\s+)?(?:\\w+\\s+)?set\\b`)) {
    add(name, "SU");
  }
  for (const [, name] of sql(`delete\\s+from\\s+${table}`)) add(name, "SD");
  for (const [, name] of sql(`(?:from|join)\\s+${table}`)) add(name, "S");
  return uses;
}

/** Every file of this repository that the entry points import, directly or not. */
function reachable(root: string, entries: string[], imports: Map<string, string[]>): Set<string> {
  // The tsx loader stumbles over generics that are fine in a .ts file.
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({ loader: "tsx" });
  const importsOf = (file: string): string[] => {
    const known = imports.get(file);
    if (known) return known;
    const found: string[] = [];
    for (const { path } of (file.endsWith("x") ? tsx : ts).scanImports(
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
      const uses = usesOf.get(file) ?? tableUses(read(file), tables, constants);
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
