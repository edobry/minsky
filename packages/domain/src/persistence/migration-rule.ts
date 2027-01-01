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
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";

export type StatementKind =
  /** New tables, views, types, enum values, ordinary indexes, columns that rewrite nothing. */
  | "adds"
  /**
   * Adds a constraint with no unproved CHECK, sets NOT NULL, changes a default,
   * renames an index or removes a known ordinary index.
   */
  | "changes-limit"
  /** Removes a safeguard or makes later writes change other rows. */
  | "weakens-protection"
  /** An index on JSON contents or vectors: longer than the run may take. */
  | "slow-index"
  /** Deletes, renames or rewrites stored data. */
  | "touches-data"
  /** Not on the list. */
  | "unknown";

/**
 * Only additions and limit changes that leave stored values and protections
 * intact can pass without approval. A single other finding gates the file.
 */
export const KINDS_APPLIED_WITHOUT_APPROVAL: readonly StatementKind[] = ["adds", "changes-limit"];

export interface StatementFact {
  kind: StatementKind;
  /** Why it has that kind, completing "because it ...". */
  reason: string;
  /** The statement, on one line, shortened. */
  statement: string;
}

/** What the files of a whole migration tree say, for judging one of them. */
export interface TreeFacts {
  /** Non-unique indexes known before a file containing DROP, and at the end of the tree. */
  beforeDrop: ReadonlyMap<string, ReadonlySet<string>>;
  ordinaryIndexes: ReadonlySet<string>;
  /** Display labels only, with public as the conventional default. */
  tables: readonly string[];
  /** False if any statement was unreadable. The list of created tables may be incomplete. */
  readable: boolean;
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
/**
 * Preserve the actual components. A quoted dot is part of an identifier, and the default
 * schema on this connection need not be the one that created a table on a prior run.
 */
const tableIdentity = (relation: unknown) => ({
  schema: str(obj(relation).schemaname) || null,
  name: str(obj(relation).relname),
});
const tableKey = (relation: unknown): string => JSON.stringify(tableIdentity(relation));
// Postgres encodes CASCADE, SET NULL and SET DEFAULT as c, n and d respectively.
const changesRelatedRows = (node: Node): boolean =>
  /"fk_(?:del|upd)_action":"[cnd]"/.test(JSON.stringify(node));
const CHANGES_RELATED_ROWS = "adds a foreign key that can change or delete related rows";
// Referential actions govern later writes. Validation can already invoke a custom
// equality operator from the referenced index, independently of those actions.
const UNPROVED_FOREIGN_KEY = "validates a foreign key with unproved comparisons";

const BREAKPOINT = "--> statement-breakpoint";
const PARSER_FILE = "libpg-query.wasm";
const SLOW_INDEX_ADVICE =
  "build it with CREATE INDEX CONCURRENTLY outside the usual run, since it takes longer than the run may";

type Parser = { parse: typeof import("libpg-query").parse } | { unavailable: string };
let parser: Promise<Parser> | undefined;

/**
 * Load the parser once. Share the result or the reason it is unavailable.
 *
 * A bundle cannot find the `.wasm` file by itself (`bun build` keeps the build
 * machine's path to it), so a copy that the build placed beside the bundle is
 * handed over. From the source tree the package finds its own file.
 */
function loadParser(): Promise<Parser> {
  parser ??= (async () => {
    try {
      // Importing libpg-query starts WebAssembly compilation. Wait for a SQL reader so
      // registering the migration command alone does not start the parser.
      const { loadModule, parse } = await import("libpg-query");
      const native = resolveNativeAssetDir("storage", PARSER_FILE);
      const beside = [
        ...(native ? [native] : []),
        join(import.meta.dir, "storage"),
        join(dirname(process.argv[1] ?? ""), "storage"),
        // A compiled service (docker/aot.Dockerfile) keeps it beside its executable.
        join(dirname(process.execPath), "storage"),
      ].find((dir) => existsSync(join(dir, PARSER_FILE)));
      await (beside ? loadModule({ wasm: readFileSync(join(beside, PARSER_FILE)) }) : loadModule());
      return { parse };
    } catch (error) {
      return { unavailable: error instanceof Error ? error.message : String(error) };
    }
  })();
  return parser;
}

/** Postgres names indexes in the schema of their table. Keep quoted dots unambiguous. */
const indexKey = (schema: string, name: string): string => JSON.stringify([schema, name]);

interface FileContext {
  ordinaryIndexes: Set<string>;
  /** True only at a statement boundary where the caller can verify the effective path. */
  catalogFirst: boolean;
  /** Columns declared with a known scalar type on a newly created relation. */
  newTables: Map<string, Set<string>>;
}

function indexNames(node: Node) {
  return arr(node.objects).map((entry) => {
    const parts = arr(obj(obj(entry).List).items).map((item) => str(typed(item)[1].sval));
    const name = parts.at(-1) ?? "";
    return { name, key: parts.length === 2 ? indexKey(parts[0] ?? "", name) : undefined };
  });
}

/** Keep only proven ordinary indexes. An opaque operation can change a name's meaning. */
function advanceIndexes(ordinary: Set<string>, statement: ParsedStatement | UnreadStatement): void {
  if ("failed" in statement) {
    ordinary.clear();
    return;
  }
  const { type, node } = statement;
  const schema = str(obj(node.relation).schemaname);
  if (type === "IndexStmt" && node.idxname) {
    // A bare relation name can bind to a different schema on every run.
    if (!schema) return;
    const key = indexKey(schema, str(node.idxname));
    if (node.unique || node.if_not_exists) ordinary.delete(key);
    else ordinary.add(key);
  } else if (
    type === "DropStmt" &&
    node.removeType === "OBJECT_INDEX" &&
    node.behavior !== "DROP_CASCADE"
  ) {
    for (const { key } of indexNames(node)) {
      if (key) ordinary.delete(key);
      else ordinary.clear();
    }
  } else if (type === "RenameStmt" && node.renameType === "OBJECT_INDEX") {
    if (!schema) {
      ordinary.clear();
      return;
    }
    ordinary.delete(indexKey(schema, str(obj(node.relation).relname)));
    ordinary.delete(indexKey(schema, str(node.newname)));
  } else if (
    !ADDS.has(type) &&
    type !== "CreateStmt" &&
    type !== "AlterEnumStmt" &&
    !(type === "CreateSchemaStmt" && arr(node.schemaElts).length === 0)
  ) {
    // SET SCHEMA moves a table's indexes too. A column drop, a constraint rename
    // or an opaque operation can also free or reuse a name without DROP INDEX.
    ordinary.clear();
  }
}

/** A default B-tree class depends on the actual key types on this connection. */
export interface IndexTarget {
  schema: string | null;
  name: string;
  columns: string[];
}

type Finding = [StatementKind, string, IndexTarget?];

const CONSTANT_DEFAULTS = new Set(["A_Const", "SQLValueFunction"]);

// The parser normalizes SQL spellings such as INTEGER to pg_catalog.int4.
// A user type can be a domain whose constraints force a heap rewrite, even
// when the column has no explicit default. Preserve case for quoted names.
const BUILTIN_COLUMN_TYPES = new Set([
  "bool",
  "bytea",
  "int2",
  "int4",
  "int8",
  "float4",
  "float8",
  "numeric",
  "bit",
  "varbit",
  "bpchar",
  "varchar",
  "text",
  "uuid",
  "json",
  "jsonb",
  "date",
  "time",
  "timetz",
  "timestamp",
  "timestamptz",
  "interval",
]);

function isBuiltinColumnType(typeName: unknown, catalogFirst: boolean): boolean {
  const names = arr(obj(typeName).names).map((part) => str(typed(part)[1].sval));
  return (
    ((catalogFirst && names.length === 1) || (names.length === 2 && names[0] === "pg_catalog")) &&
    BUILTIN_COLUMN_TYPES.has(names.at(-1) ?? "")
  );
}

function isConstantDefault(expr: unknown, catalogFirst: boolean): boolean {
  const [type, body] = typed(expr);
  if (CONSTANT_DEFAULTS.has(type)) return true;
  if (type === "TypeCast") {
    return (
      isBuiltinColumnType(body.typeName, catalogFirst) && isConstantDefault(body.arg, catalogFirst)
    );
  }
  if (type === "A_ArrayExpr") {
    return arr(body.elements).every((entry) => isConstantDefault(entry, catalogFirst));
  }
  // Only the zero-argument built-in is known stable. A same-named overload
  // can evaluate a volatile argument once per row.
  if (type === "FuncCall") {
    const name = arr(body.funcname).map((part) => str(typed(part)[1].sval));
    return (
      arr(body.args).length === 0 &&
      name.at(-1) === "now" &&
      ((catalogFirst && name.length === 1) || (name.length === 2 && name[0] === "pg_catalog"))
    );
  }
  return false;
}

// Postgres validates a CHECK against existing rows. Operators and casts can
// call user-defined functions just as an explicit function call can.
function isPlainNullCheck(expr: unknown): boolean {
  const [type, body] = typed(expr);
  if (type === "BoolExpr") {
    const args = arr(body.args);
    return args.length > 0 && args.every(isPlainNullCheck);
  }
  if (type !== "NullTest") return false;
  const [argType, arg] = typed(body.arg);
  const fields = arr(arg.fields);
  return argType === "ColumnRef" && fields.length === 1 && typed(fields[0])[0] === "String";
}

function needsCheckReview(constraint: Node): boolean {
  return constraint.contype === "CONSTR_CHECK" && !isPlainNullCheck(constraint.raw_expr);
}

const UNPROVED_CHECK = "adds a CHECK whose validation could write to stored rows";

function addColumn(def: Node, catalogFirst: boolean): Finding {
  const column = obj(def.ColumnDef);
  const typeName = arr(obj(column.typeName).names).map((name) => str(typed(name)[1].sval));
  if (typeName.some((name) => /^(?:(small|big)?serial|serial[248])$/i.test(name))) {
    return ["touches-data", "adds a serial column, which rewrites the table"];
  }
  for (const entry of arr(column.constraints)) {
    const constraint = obj(obj(entry).Constraint);
    if (needsCheckReview(constraint)) return ["unknown", UNPROVED_CHECK];
    const contype = str(constraint.contype);
    if (createsBtree(constraint) && !declaredKey(column, catalogFirst)) {
      return ["unknown", UNPROVED_INDEX];
    }
    if (contype === "CONSTR_GENERATED" || contype === "CONSTR_IDENTITY") {
      return ["touches-data", "adds a generated or identity column, which rewrites the table"];
    }
    if (contype === "CONSTR_DEFAULT" && !isConstantDefault(constraint.raw_expr, catalogFirst)) {
      return ["touches-data", "adds a column with a computed default, which rewrites the table"];
    }
  }
  if (changesRelatedRows(column)) {
    return ["weakens-protection", CHANGES_RELATED_ROWS];
  }
  if (
    arr(column.constraints).some((item) => obj(obj(item).Constraint).contype === "CONSTR_FOREIGN")
  ) {
    return ["unknown", UNPROVED_FOREIGN_KEY];
  }
  if (!isBuiltinColumnType(column.typeName, catalogFirst)) {
    return ["unknown", "adds a column of a type that may require rewriting stored rows"];
  }
  return ["adds", "adds a column that is empty or has a constant default"];
}

// Postgres ships exact default B-tree classes for these scalar types. Arrays,
// domains and types such as varchar that choose a class by coercion need proof.
function declaredKey(column: Node, catalogFirst: boolean): boolean {
  const type = obj(column.typeName);
  const name = str(typed(arr(type.names).at(-1))[1].sval);
  return (
    isBuiltinColumnType(type, catalogFirst) &&
    !type.arrayBounds &&
    name !== "varchar" &&
    name !== "json"
  );
}

const UNPROVED_INDEX = "builds an index without a proven built-in B-tree comparison";

function createsBtree(constraint: Node): boolean {
  return constraint.contype === "CONSTR_UNIQUE" || constraint.contype === "CONSTR_PRIMARY";
}

const constraintKeys = (constraint: Node): string[] =>
  arr(constraint.keys).map((key) => str(typed(key)[1].sval));

function newTable(node: Node, context: FileContext): Finding {
  const keys = new Set<string>();
  const constraints: Node[] = [];
  let unproved = false;
  for (const element of arr(node.tableElts)) {
    const [type, def] = typed(element);
    // LIKE can copy an index with a custom implementation from another table.
    if (type === "TableLikeClause") unproved = true;
    if (type === "Constraint") constraints.push(def);
    if (type !== "ColumnDef") continue;
    if (declaredKey(def, context.catalogFirst)) keys.add(str(def.colname));
    else if (arr(def.constraints).some((item) => createsBtree(obj(obj(item).Constraint)))) {
      unproved = true;
    }
  }
  // Preserve the table's identity independently of the verdict on its own keys.
  if (!node.if_not_exists && !node.partspec && !node.partbound && !node.inhRelations) {
    context.newTables.set(tableKey(node.relation), keys);
  }
  if (changesRelatedRows(node)) return ["weakens-protection", CHANGES_RELATED_ROWS];
  // Postgres evaluates partition bounds during creation, even for an empty
  // partition. A bound expression may run a function that changes other rows.
  if (node.partbound) return ["unknown", "creates a partition with unproved bounds"];
  for (const constraint of constraints) {
    if (constraint.contype === "CONSTR_EXCLUSION") unproved = true;
    if (!createsBtree(constraint)) continue;
    const columns = constraintKeys(constraint);
    if (!columns.length || !columns.every((key) => keys.has(key))) unproved = true;
  }
  return unproved ? ["unknown", UNPROVED_INDEX] : ["adds", "adds a table"];
}

function btreeBuild(
  relation: unknown,
  columns: string[],
  context: FileContext,
  kind: "adds" | "changes-limit"
): Finding {
  const table = tableIdentity(relation);
  if (!table.name || !columns.length || columns.some((name) => !name)) {
    return ["unknown", UNPROVED_INDEX];
  }
  // A bare table name can bind to another schema even within a file.
  const declared = table.schema && context.newTables.get(tableKey(relation));
  if (declared && columns.every((name) => declared.has(name))) {
    return [kind, "builds a default B-tree on newly declared built-in columns"];
  }
  return [kind, "builds a default B-tree on verified columns", { ...table, columns }];
}

function alterTable(node: Node, context: FileContext): Finding[] {
  if (str(node.objtype) !== "OBJECT_TABLE") {
    return [["unknown", `alters a ${str(node.objtype) || "thing"} the check does not know`]];
  }
  // A new table can still lose a safeguard. Judge every action separately.
  return arr(node.cmds).map((entry): Finding => {
    const command = obj(obj(entry).AlterTableCmd);
    const name = str(command.name);
    switch (str(command.subtype)) {
      case "AT_AddColumn": {
        const column = obj(obj(command.def).ColumnDef);
        if (!command.missing_ok && declaredKey(column, context.catalogFirst)) {
          context.newTables.get(tableKey(node.relation))?.add(str(column.colname));
        }
        return addColumn(obj(command.def), context.catalogFirst);
      }
      case "AT_DropColumn":
        return ["touches-data", `drops the column ${name}`];
      case "AT_AlterColumnType":
        return ["touches-data", `changes the type of the column ${name}`];
      case "AT_AddConstraint": {
        const constraint = obj(obj(command.def).Constraint);
        if (changesRelatedRows(command)) return ["weakens-protection", CHANGES_RELATED_ROWS];
        if (constraint.contype === "CONSTR_FOREIGN") return ["unknown", UNPROVED_FOREIGN_KEY];
        if (needsCheckReview(constraint)) return ["unknown", UNPROVED_CHECK];
        // An exclusion constraint builds an index and invokes its comparison operators.
        if (constraint.contype === "CONSTR_EXCLUSION") {
          return ["unknown", "builds an exclusion index with unproved operators or expressions"];
        }
        if (createsBtree(constraint)) {
          return btreeBuild(node.relation, constraintKeys(constraint), context, "changes-limit");
        }
        return context.newTables.has(tableKey(node.relation))
          ? ["adds", "adds a constraint on a new table"]
          : ["changes-limit", "adds a constraint"];
      }
      case "AT_DropConstraint":
        // A subsequent ADD under the same name may enforce a different condition.
        return ["weakens-protection", `drops the constraint ${name}`];
      case "AT_DropNotNull":
        return ["weakens-protection", `removes NOT NULL from the column ${name}`];
      case "AT_SetNotNull":
        return ["changes-limit", `requires a value for the column ${name}`];
      case "AT_ColumnDefault":
        return ["changes-limit", `changes the default for the column ${name}`];
      case "AT_ValidateConstraint":
        return ["unknown", `validates ${name} without showing its predicate`];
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
  const method = str(node.accessMethod);
  if (method === "hnsw" || method === "ivfflat") {
    return ["slow-index", `builds a vector index (${method}); ${SLOW_INDEX_ADVICE}`];
  }
  if (method === "gin" || /"->>?"|jsonb_/.test(JSON.stringify(node.indexParams ?? []))) {
    return ["slow-index", `builds an index on JSON contents; ${SLOW_INDEX_ADVICE}`];
  }
  // Building an index evaluates keys and filters against existing rows.
  // An IMMUTABLE declaration alone cannot establish what a function does.
  const keys = arr(node.indexParams);
  const plainKeys =
    keys.length > 0 &&
    keys.every((entry) => {
      const key = obj(obj(entry).IndexElem);
      return str(key.name) !== "" && key.expr === undefined;
    });
  if (!plainKeys || (node.whereClause !== undefined && !isPlainNullCheck(node.whereClause))) {
    return ["unknown", "builds an index with an unproved expression or predicate"];
  }
  // An explicit operator class can select user code even on integer columns.
  const elements = keys.map((entry) => obj(obj(entry).IndexElem));
  if (method !== "btree" || elements.some((key) => key.opclass || key.opclassopts)) {
    return ["unknown", UNPROVED_INDEX];
  }
  return btreeBuild(
    node.relation,
    elements.map((key) => str(key.name)),
    context,
    "adds"
  );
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
  if (DROPS_DATA.has(removeType)) {
    return [["touches-data", `drops a ${removeType.replace("OBJECT_", "").toLowerCase()}`]];
  }
  if (node.behavior === "DROP_CASCADE") {
    return [["weakens-protection", "can remove dependent objects with CASCADE"]];
  }
  if (removeType === "OBJECT_VIEW") {
    return [["weakens-protection", "drops a view that may restrict access"]];
  }
  if (removeType !== "OBJECT_INDEX" || node.concurrent === true) {
    return [["unknown", `drops a ${removeType} outside the known ordinary case`]];
  }
  return indexNames(node).map(({ name, key }): Finding => {
    // A new unique index with the same name may have different keys or a filter.
    if (!key || !context.ordinaryIndexes.has(key)) {
      return ["weakens-protection", `drops index ${name} without proof that it is non-unique`];
    }
    return ["changes-limit", `removes the ordinary index ${name}, which can be built again`];
  });
}

const ADDS = new Map([
  ["CreateEnumStmt", "adds an enum type"],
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
    case "ViewStmt":
      return node.replace === true
        ? [["weakens-protection", "replaces a view that may restrict access"]]
        : [["adds", "adds a view"]];
    case "CreateSchemaStmt":
      return arr(node.schemaElts).length > 0 || node.authrole
        ? [["unknown", "creates a schema with nested commands or an explicit owner"]]
        : [["adds", "adds a schema"]];
    case "CreateStmt":
      return [newTable(node, context)];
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
  piece: number;
  firstInPiece: boolean;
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
  const reader = await loadParser();
  const statements: (ParsedStatement | UnreadStatement)[] = [];
  for (const [pieceIndex, piece] of sqlText.split(BREAKPOINT).entries()) {
    if (piece.trim() === "") continue;
    if ("unavailable" in reader) {
      statements.push({
        failed: `could not be read: the SQL parser did not load (${reader.unavailable})`,
        text: oneLine(piece),
      });
      continue;
    }
    try {
      // Offsets in the tree count bytes.
      const bytes = Buffer.from(piece, "utf8");
      for (const [index, entry] of arr(obj(await reader.parse(piece)).stmts).entries()) {
        const raw = obj(entry);
        const start = typeof raw.stmt_location === "number" ? raw.stmt_location : 0;
        const end = typeof raw.stmt_len === "number" ? start + raw.stmt_len : bytes.length;
        const [type, node] = typed(raw.stmt);
        statements.push({
          type,
          node,
          piece: pieceIndex,
          firstInPiece: index === 0,
          text: oneLine(bytes.subarray(start, end).toString("utf8")),
        });
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      statements.push({ failed: `could not be parsed (${why})`, text: oneLine(piece) });
    }
  }
  return statements;
}

/** Collect what the files of one tree add and create. */
export async function readTreeFacts(
  sqlTexts: string[]
): Promise<TreeFacts & { createdTables: ReturnType<typeof tableIdentity>[] }> {
  const ordinaryIndexes = new Set<string>();
  const beforeDrop = new Map<string, ReadonlySet<string>>();
  const tables = new Map<string, ReturnType<typeof tableIdentity>>();
  let readable = "parse" in (await loadParser());
  for (const sqlText of sqlTexts) {
    const statements = await parseFile(sqlText);
    if (
      statements.some(
        (s) => "type" in s && s.type === "DropStmt" && s.node.removeType === "OBJECT_INDEX"
      )
    ) {
      // Identical files cannot be distinguished by text. In that case require proof anew.
      beforeDrop.set(sqlText, beforeDrop.has(sqlText) ? new Set() : new Set(ordinaryIndexes));
    }
    for (const statement of statements) {
      if ("failed" in statement) readable = false;
      if ("type" in statement && statement.type === "CreateStmt")
        tables.set(tableKey(statement.node.relation), tableIdentity(statement.node.relation));
      advanceIndexes(ordinaryIndexes, statement);
    }
  }
  return {
    beforeDrop,
    ordinaryIndexes,
    tables: [...tables.values()].map(({ schema, name }) => `${schema ?? "public"}.${name}`),
    createdTables: [...tables.values()],
    readable,
  };
}

/** The facts about every statement of one migration file. */
export async function describeMigrationFile(
  sqlText: string,
  tree: TreeFacts,
  catalogFirst = false,
  proveIndex?: (target: IndexTarget, piece: number) => Promise<boolean>
): Promise<StatementFact[]> {
  const statements = await parseFile(sqlText);
  const context: FileContext = {
    ordinaryIndexes: new Set(tree.beforeDrop.get(sqlText) ?? tree.ordinaryIndexes),
    newTables: new Map(),
    catalogFirst: false,
  };
  const facts: StatementFact[] = [];
  for (const statement of statements) {
    // Search path and column checks are possible only between driver calls.
    if ("failed" in statement) {
      facts.push({ kind: "unknown", reason: statement.failed, statement: statement.text });
    } else {
      context.catalogFirst = catalogFirst && statement.firstInPiece;
      for (const [kind, reason, target] of findingsOf(statement.type, statement.node, context)) {
        if (target && !(context.catalogFirst && (await proveIndex?.(target, statement.piece)))) {
          facts.push({ kind: "unknown", reason: UNPROVED_INDEX, statement: statement.text });
        } else {
          facts.push({ kind, reason, statement: statement.text });
        }
      }
    }
    advanceIndexes(context.ordinaryIndexes, statement);
  }
  return facts;
}
