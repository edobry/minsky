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
   * Constraints and defaults added or replaced, `SET NOT NULL` and `DROP NOT NULL`,
   * an ordinary index removed.
   */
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

/** What the files of a whole migration tree say, for judging one of them. */
export interface TreeFacts {
  /**
   * Every named index and constraint that the files add: how often, and as what
   * (an index as unique or ordinary, a constraint by its kind).
   */
  named: ReadonlyMap<string, { count: number; traits: ReadonlySet<string> }>;
  /** The tables that the files create, as `schema.name`. */
  tables: readonly string[];
  /** False when the parser did not load: then nothing above is known. */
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
 * A table's name with its schema, so that `other.tasks` is not taken for `public.tasks`.
 * A name without a schema counts as `public`, where every migration here works.
 */
const tableKey = (relation: unknown): string =>
  `${str(obj(relation).schemaname) || "public"}.${str(obj(relation).relname)}`;
const hasCascade = (node: Node): boolean => JSON.stringify(node).includes('"fk_del_action":"c"');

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

const UNIQUE_INDEX = "unique";
const indexKey = (name: string): string => `index ${name}`;
/** A constraint's name counts within its table. */
const constraintKey = (relation: unknown, name: string): string =>
  `constraint ${tableKey(relation)} ${name}`;
/** Where a statement, and an action inside it, stands in its file. */
const placeOf = (statement: number, part = 0): number => statement * 10_000 + part;

interface Addition {
  key: string;
  trait: string;
  /** The action's number inside its statement. */
  part: number;
}

/** The named indexes and constraints that one statement adds. */
function additionsOf(type: string, node: Node): Addition[] {
  const constraint = (def: unknown, part: number): Addition[] => {
    const [kind, body] = typed(def);
    const name = str(body.conname);
    return kind === "Constraint" && name !== ""
      ? [{ key: constraintKey(node.relation, name), trait: str(body.contype), part }]
      : [];
  };
  switch (type) {
    case "IndexStmt":
      return [
        {
          key: indexKey(str(node.idxname)),
          trait: node.unique === true ? UNIQUE_INDEX : "ordinary",
          part: 0,
        },
      ];
    case "CreateStmt":
      return arr(node.tableElts).flatMap((element, part) => constraint(element, part));
    case "AlterTableStmt":
      return arr(node.cmds).flatMap((entry, part) => {
        const command = obj(obj(entry).AlterTableCmd);
        return str(command.subtype) === "AT_AddConstraint" ? constraint(command.def, part) : [];
      });
    default:
      return [];
  }
}

interface FileContext {
  tree: TreeFacts;
  /**
   * Tables created earlier in this file: what is done to them touches no stored data.
   * Not one created with IF NOT EXISTS, which may be there already, with data.
   */
  newTables: Set<string>;
  /** The named indexes and constraints that this file adds, each with its place. */
  addedHere: { key: string; trait: string; place: number }[];
  /** The number of the statement that is being judged. */
  statement: number;
}

/**
 * What a removed index or constraint is replaced by: an addition under the same
 * name (for a constraint also on the same table) that comes later in the file.
 */
function replacementOf(key: string, part: number, context: FileContext) {
  const here = context.addedHere.filter((added) => added.key === key);
  const known = context.tree.named.get(key);
  return {
    next: here.find((added) => added.place > placeOf(context.statement, part)),
    traits: known?.traits ?? new Set<string>(),
    /** Whether another file adds it too, so that the tree knows what it was. */
    knownElsewhere: (known?.count ?? 0) > here.length,
  };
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
  if (context.newTables.has(tableKey(node.relation)) && !hasCascade(node)) {
    return [["adds", "changes a table that this file creates"]];
  }
  return arr(node.cmds).map((entry, part): Finding => {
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
      case "AT_DropConstraint": {
        const { next, traits } = replacementOf(constraintKey(node.relation, name), part, context);
        if (!next) return ["weakens-protection", `removes the constraint ${name} for good`];
        return traits.size > 1
          ? ["weakens-protection", `replaces the constraint ${name} by one of another kind`]
          : ["changes-limit", `replaces the constraint ${name} under the same name`];
      }
      case "AT_DropNotNull":
        // A widened limit, like a replaced CHECK: nothing stored is lost, SET NOT NULL
        // undoes it, and it is the usual first step of a change in two steps.
        return ["changes-limit", `removes NOT NULL from the column ${name}`];
      case "AT_SetNotNull":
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
  if (context.newTables.has(tableKey(node.relation))) {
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
    const { next, traits, knownElsewhere } = replacementOf(indexKey(name), 0, context);
    // An index that comes back as a unique one keeps what it protected.
    if (next?.trait === UNIQUE_INDEX) {
      return ["changes-limit", `replaces the index ${name} by a unique one`];
    }
    if (traits.has(UNIQUE_INDEX)) {
      return [
        "weakens-protection",
        next
          ? `replaces the unique index ${name} by an ordinary one`
          : `removes the unique index ${name}`,
      ];
    }
    if (!knownElsewhere) {
      return [
        "weakens-protection",
        `removes the index ${name}, which no other migration file creates, so it may be unique`,
      ];
    }
    return next
      ? ["changes-limit", `replaces the ordinary index ${name} under the same name`]
      : ["changes-limit", `removes the ordinary index ${name}, which can be built again`];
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
      if (node.if_not_exists !== true) context.newTables.add(tableKey(node.relation));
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
  const reader = await loadParser();
  const statements: (ParsedStatement | UnreadStatement)[] = [];
  for (const piece of sqlText.split(BREAKPOINT)) {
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
      for (const entry of arr(obj(await reader.parse(piece)).stmts)) {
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

/** Collect what the files of one tree add and create. */
export async function readTreeFacts(sqlTexts: string[]): Promise<TreeFacts> {
  const named = new Map<string, { count: number; traits: Set<string> }>();
  const tables = new Set<string>();
  for (const sqlText of sqlTexts) {
    for (const statement of await parseFile(sqlText)) {
      if ("failed" in statement) continue;
      if (statement.type === "CreateStmt") tables.add(tableKey(statement.node.relation));
      for (const { key, trait } of additionsOf(statement.type, statement.node)) {
        const known = named.get(key) ?? { count: 0, traits: new Set<string>() };
        known.count += 1;
        known.traits.add(trait);
        named.set(key, known);
      }
    }
  }
  return { named, tables: [...tables], readable: "parse" in (await loadParser()) };
}

/** The facts about every statement of one migration file. */
export async function describeMigrationFile(
  sqlText: string,
  tree: TreeFacts
): Promise<StatementFact[]> {
  const statements = await parseFile(sqlText);
  const context: FileContext = { tree, newTables: new Set(), addedHere: [], statement: 0 };
  statements.forEach((statement, index) => {
    if ("failed" in statement) return;
    for (const { key, trait, part } of additionsOf(statement.type, statement.node)) {
      context.addedHere.push({ key, trait, place: placeOf(index, part) });
    }
  });
  return statements.flatMap((statement, index): StatementFact[] => {
    context.statement = index;
    return "failed" in statement
      ? [{ kind: "unknown", reason: statement.failed, statement: statement.text }]
      : findingsOf(statement.type, statement.node, context).map(([kind, reason]) => ({
          kind,
          reason,
          statement: statement.text,
        }));
  });
}
