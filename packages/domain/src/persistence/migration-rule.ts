/**
 * What a migration file does, statement by statement, and which of it may reach a
 * live database without the operator's yes (mt#6081).
 *
 * Facts and rule are kept apart. {@link describeMigrationFile} reports facts. The
 * rule is one constant, {@link KINDS_APPLIED_WITHOUT_APPROVAL}.
 *
 * The statements are read by Postgres' own parser (`libpg-query`, WebAssembly).
 * This file only holds the list of what is known. Whatever is not on the list is
 * `unknown`, and so is every statement when the parser cannot be loaded.
 *
 * Imported by the Reviewer, so it must not load the persistence providers.
 */
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { loadModule, parse } from "libpg-query";
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";

export type StatementKind =
  /** New tables, views, types, enum values, ordinary indexes, columns that rewrite nothing. */
  | "adds"
  /** Constraints and defaults added or replaced, `SET NOT NULL`, an ordinary index removed. */
  | "changes-limit"
  /** Takes away something that keeps data right, or makes later deletions take more. */
  | "weakens-protection"
  /** An index on JSON contents or vectors: longer than the run may take. */
  | "slow-index"
  /** Deletes, renames or rewrites stored data. */
  | "touches-data"
  /** Not on the list. */
  | "unknown";

/**
 * THE RULE: the kinds of statement that reach a live database without the
 * operator's yes. Empty, so every change asks, until ask#15581 is answered.
 * Nothing else decides this, and no setting changes it.
 */
export const KINDS_APPLIED_WITHOUT_APPROVAL: readonly StatementKind[] = [];

export interface StatementFact {
  kind: StatementKind;
  /** Why it has that kind, completing "because it ...". */
  reason: string;
  /** The statement, on one line, shortened. */
  statement: string;
}

/** Index names of a whole migration tree, for judging a `DROP INDEX`. */
export interface TreeIndexFacts {
  all: ReadonlySet<string>;
  unique: ReadonlySet<string>;
}

export interface MigrationJudgment {
  needsApproval: boolean;
  /** The statements that need it. */
  reasons: StatementFact[];
}

export function judgeMigration(
  facts: StatementFact[],
  allowed: readonly StatementKind[] = KINDS_APPLIED_WITHOUT_APPROVAL
): MigrationJudgment {
  const reasons = facts.filter((fact) => !allowed.includes(fact.kind));
  return { needsApproval: reasons.length > 0, reasons };
}

type Node = Record<string, unknown>;
const obj = (value: unknown): Node =>
  value !== null && typeof value === "object" ? (value as Node) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
/** The single `{ NodeType: body }` pair of a parse-tree node. */
const typed = (value: unknown): [string, Node] => {
  const [type = "", body] = Object.entries(obj(value))[0] ?? [];
  return [type, obj(body)];
};
const hasCascade = (node: Node): boolean => JSON.stringify(node).includes('"fk_del_action":"c"');

const BREAKPOINT = "--> statement-breakpoint";
const PARSER_FILE = "libpg-query.wasm";
const SLOW_INDEX_ADVICE =
  "build it with CREATE INDEX CONCURRENTLY outside the usual run, since it takes longer than the run may";

let parser: Promise<string | null> | undefined;

/**
 * Load the parser once. Resolves to null when it is ready, or to the reason it is not.
 *
 * A bundle cannot find the `.wasm` file by itself (`bun build` keeps the build
 * machine's path to it), so a copy that the build placed beside the bundle is
 * handed over. From the source tree the package finds its own file.
 */
function loadParser(): Promise<string | null> {
  parser ??= (async () => {
    try {
      const native = resolveNativeAssetDir("storage", PARSER_FILE);
      const beside = [
        ...(native ? [native] : []),
        join(import.meta.dir, "storage"),
        join(dirname(process.argv[1] ?? ""), "storage"),
      ].find((dir) => existsSync(join(dir, PARSER_FILE)));
      await (beside ? loadModule({ wasm: readFileSync(join(beside, PARSER_FILE)) }) : loadModule());
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  })();
  return parser;
}

interface FileContext {
  tree: TreeIndexFacts;
  /** Tables created earlier in this file: what is done to them touches no stored data. */
  newTables: Set<string>;
  /** Names that this file adds or creates: a removal under such a name is a replacement. */
  addedHere: Set<string>;
}

type Finding = [StatementKind, string];

const CONSTANT_DEFAULTS = new Set(["A_Const", "SQLValueFunction"]);

function isConstantDefault(expr: unknown): boolean {
  const [type, body] = typed(expr);
  if (CONSTANT_DEFAULTS.has(type)) return true;
  if (type === "TypeCast") return isConstantDefault(body.arg);
  if (type === "A_ArrayExpr") return arr(body.elements).every(isConstantDefault);
  // `now()` is fixed for the statement, so Postgres stores it without rewriting the table.
  if (type === "FuncCall") {
    return (
      arr(body.funcname)
        .map((name) => str(typed(name)[1].sval))
        .join(".") === "now"
    );
  }
  return false;
}

function addColumn(def: Node): Finding {
  const column = obj(def.ColumnDef);
  const typeName = arr(obj(column.typeName).names).map((name) => str(typed(name)[1].sval));
  if (typeName.some((name) => /^(small|big)?serial$/i.test(name))) {
    return ["touches-data", "adds a serial column, which rewrites the table"];
  }
  for (const entry of arr(column.constraints)) {
    const constraint = obj(obj(entry).Constraint);
    const contype = str(constraint.contype);
    if (contype === "CONSTR_GENERATED" || contype === "CONSTR_IDENTITY") {
      return ["touches-data", "adds a generated or identity column, which rewrites the table"];
    }
    if (contype === "CONSTR_DEFAULT" && !isConstantDefault(constraint.raw_expr)) {
      return ["touches-data", "adds a column with a computed default, which rewrites the table"];
    }
  }
  if (hasCascade(column)) {
    return ["weakens-protection", "adds a foreign key with ON DELETE CASCADE"];
  }
  return ["adds", "adds a column that is empty or has a constant default"];
}

function alterTable(node: Node, context: FileContext): Finding[] {
  if (str(node.objtype) !== "OBJECT_TABLE") {
    return [["unknown", `alters a ${str(node.objtype) || "thing"} the check does not know`]];
  }
  const table = str(obj(node.relation).relname);
  if (context.newTables.has(table) && !hasCascade(node)) {
    return [["adds", "changes a table that this file creates"]];
  }
  return arr(node.cmds).map((entry): Finding => {
    const command = obj(obj(entry).AlterTableCmd);
    const name = str(command.name);
    switch (str(command.subtype)) {
      case "AT_AddColumn":
        return addColumn(obj(command.def));
      case "AT_DropColumn":
        return ["touches-data", `drops the column ${name}`];
      case "AT_AlterColumnType":
        return ["touches-data", `changes the type of the column ${name}`];
      case "AT_AddConstraint":
        return hasCascade(command)
          ? ["weakens-protection", "adds a foreign key with ON DELETE CASCADE"]
          : ["changes-limit", "adds a constraint"];
      case "AT_DropConstraint":
        return context.addedHere.has(name)
          ? ["changes-limit", `replaces the constraint ${name} under the same name`]
          : ["weakens-protection", `removes the constraint ${name} for good`];
      case "AT_SetNotNull":
      case "AT_DropNotNull":
      case "AT_ColumnDefault":
      case "AT_ValidateConstraint":
        return ["changes-limit", "changes a default or a NOT NULL"];
      default:
        return [
          "unknown",
          `is an ALTER TABLE action the check does not know (${str(command.subtype)})`,
        ];
    }
  });
}

function createIndex(node: Node, context: FileContext): Finding {
  if (node.concurrent === true) {
    return ["unknown", "builds an index CONCURRENTLY, which cannot run inside the migration run"];
  }
  if (context.newTables.has(str(obj(node.relation).relname))) {
    return ["adds", "adds an index on a table that this file creates"];
  }
  const method = str(node.accessMethod);
  if (method === "hnsw" || method === "ivfflat") {
    return ["slow-index", `builds a vector index (${method}); ${SLOW_INDEX_ADVICE}`];
  }
  if (method === "gin" || /"->>?"|jsonb_/.test(JSON.stringify(node.indexParams ?? []))) {
    return ["slow-index", `builds an index on JSON contents; ${SLOW_INDEX_ADVICE}`];
  }
  return ["adds", "adds an ordinary index"];
}

const DROPS_DATA = new Set([
  "OBJECT_TABLE",
  "OBJECT_SCHEMA",
  "OBJECT_TYPE",
  "OBJECT_MATVIEW",
  "OBJECT_SEQUENCE",
]);

function drop(node: Node, context: FileContext): Finding[] {
  const removeType = str(node.removeType);
  if (removeType === "OBJECT_VIEW") return [["changes-limit", "drops a view, which holds no data"]];
  if (DROPS_DATA.has(removeType)) {
    return [["touches-data", `drops a ${removeType.replace("OBJECT_", "").toLowerCase()}`]];
  }
  if (removeType !== "OBJECT_INDEX") {
    return [["unknown", `drops a ${removeType} the check does not know`]];
  }
  return arr(node.objects).map((entry): Finding => {
    const name = str(typed(arr(obj(obj(entry).List).items).at(-1))[1].sval);
    if (context.addedHere.has(name)) {
      return ["changes-limit", `replaces the index ${name} under the same name`];
    }
    if (context.tree.unique.has(name)) {
      return ["weakens-protection", `removes the unique index ${name}`];
    }
    if (!context.tree.all.has(name)) {
      return [
        "weakens-protection",
        `removes the index ${name}, which no migration file creates, so it may be unique`,
      ];
    }
    return ["changes-limit", `removes the ordinary index ${name}, which can be built again`];
  });
}

const ADDS = new Map([
  ["CreateEnumStmt", "adds an enum type"],
  ["ViewStmt", "adds or replaces a view"],
  ["CreateSchemaStmt", "adds a schema"],
  ["CreateSeqStmt", "adds a sequence"],
  ["CompositeTypeStmt", "adds a type"],
  ["CommentStmt", "sets a comment"],
]);
const TOUCHES_DATA = new Map([
  ["UpdateStmt", "updates stored rows"],
  ["DeleteStmt", "deletes stored rows"],
  ["InsertStmt", "inserts rows"],
  ["MergeStmt", "merges into stored rows"],
  ["TruncateStmt", "empties a table"],
]);
/** Named so that nobody adds them to a list above by accident. */
const UNKNOWN = new Map([
  ["DoStmt", "is a DO block"],
  ["CreateFunctionStmt", "creates a function"],
  ["CreateTrigStmt", "creates a trigger"],
  ["GrantStmt", "changes rights"],
  ["GrantRoleStmt", "changes rights"],
  ["CreatePolicyStmt", "changes row security"],
  ["AlterPolicyStmt", "changes row security"],
  ["CreateExtensionStmt", "creates an extension"],
]);

function findingsOf(type: string, node: Node, context: FileContext): Finding[] {
  const adds = ADDS.get(type);
  if (adds) return [["adds", adds]];
  const touches = TOUCHES_DATA.get(type);
  if (touches) return [["touches-data", touches]];
  switch (type) {
    case "CreateStmt":
      context.newTables.add(str(obj(node.relation).relname));
      return hasCascade(node)
        ? [["weakens-protection", "adds a table with a foreign key with ON DELETE CASCADE"]]
        : [["adds", "adds a table"]];
    case "AlterEnumStmt":
      return node.oldVal === undefined
        ? [["adds", "adds an enum value"]]
        : [["touches-data", "renames an enum value"]];
    case "IndexStmt":
      return [createIndex(node, context)];
    case "AlterTableStmt":
      return alterTable(node, context);
    case "DropStmt":
      return drop(node, context);
    case "RenameStmt":
      return str(node.renameType) === "OBJECT_INDEX"
        ? [["changes-limit", "renames an index"]]
        : [
            [
              "touches-data",
              `renames a ${str(node.renameType).replace("OBJECT_", "").toLowerCase()}`,
            ],
          ];
    default:
      return [["unknown", UNKNOWN.get(type) ?? `is a statement the check does not know (${type})`]];
  }
}

interface ParsedStatement {
  type: string;
  node: Node;
  text: string;
}
interface UnreadStatement {
  failed: string;
  text: string;
}

const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
};

/** The statements of one file. One that could not be read carries the reason. */
async function parseFile(sqlText: string): Promise<(ParsedStatement | UnreadStatement)[]> {
  const unavailable = await loadParser();
  const statements: (ParsedStatement | UnreadStatement)[] = [];
  for (const piece of sqlText.split(BREAKPOINT)) {
    if (piece.trim() === "") continue;
    if (unavailable !== null) {
      statements.push({
        failed: `could not be read: the SQL parser did not load (${unavailable})`,
        text: oneLine(piece),
      });
      continue;
    }
    try {
      // Offsets in the tree count bytes.
      const bytes = Buffer.from(piece, "utf8");
      for (const entry of arr(obj(await parse(piece)).stmts)) {
        const raw = obj(entry);
        const start = typeof raw.stmt_location === "number" ? raw.stmt_location : 0;
        const end = typeof raw.stmt_len === "number" ? start + raw.stmt_len : bytes.length;
        const [type, node] = typed(raw.stmt);
        statements.push({ type, node, text: oneLine(bytes.subarray(start, end).toString("utf8")) });
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      statements.push({ failed: `could not be parsed (${why})`, text: oneLine(piece) });
    }
  }
  return statements;
}

/** Collect the index names that the files of one tree create. */
export async function readTreeIndexFacts(sqlTexts: string[]): Promise<TreeIndexFacts> {
  const all = new Set<string>();
  const unique = new Set<string>();
  for (const sqlText of sqlTexts) {
    for (const statement of await parseFile(sqlText)) {
      if ("failed" in statement || statement.type !== "IndexStmt") continue;
      const name = str(statement.node.idxname);
      all.add(name);
      if (statement.node.unique === true) unique.add(name);
    }
  }
  return { all, unique };
}

/** The facts about every statement of one migration file. */
export async function describeMigrationFile(
  sqlText: string,
  tree: TreeIndexFacts
): Promise<StatementFact[]> {
  const statements = await parseFile(sqlText);
  const context: FileContext = { tree, newTables: new Set(), addedHere: new Set() };
  for (const statement of statements) {
    if ("failed" in statement) continue;
    if (statement.type === "IndexStmt") context.addedHere.add(str(statement.node.idxname));
    if (statement.type !== "AlterTableStmt") continue;
    for (const entry of arr(statement.node.cmds)) {
      const command = obj(obj(entry).AlterTableCmd);
      if (str(command.subtype) !== "AT_AddConstraint") continue;
      context.addedHere.add(str(obj(obj(command.def).Constraint).conname));
    }
  }
  return statements.flatMap((statement): StatementFact[] =>
    "failed" in statement
      ? [{ kind: "unknown", reason: statement.failed, statement: statement.text }]
      : findingsOf(statement.type, statement.node, context).map(([kind, reason]) => ({
          kind,
          reason,
          statement: statement.text,
        }))
  );
}
