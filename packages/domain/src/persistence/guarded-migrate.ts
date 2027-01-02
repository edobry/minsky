/**
 * Applies the pending migrations of one tree, for Minsky's own tree and the
 * Reviewer's alike (mt#6081). The workflow is described in
 * `docs/local-migration-workflow.md`.
 *
 * One transaction on one connection does all of it:
 *   1. takes the run lock, so only one run changes the database at a time
 *   2. reads the ledger and refuses a migration that the ledger's order would skip
 *   3. on a live database, refuses the whole set unless every migration that
 *      needs the operator's yes has it (`migration-rule.ts`, `@minsky/shared/ask-approval`)
 *   4. applies, waiting at most a few seconds for a table and a minute in total
 *   5. compares ledger and files
 * Whatever goes wrong, the transaction ends without a change.
 *
 * Before that transaction, short ones of their own read how long the wait for the
 * run lock may be (mt#6311). They have ended when the wait begins, so a waiting run
 * holds no lock on a table and cannot block the run that it waits for.
 *
 * It does not call drizzle's `migrate()`, because lock, limits and refusal have
 * to be on the connection that applies. The loop in step 4 is drizzle's own
 * (`drizzle-orm/pg-core/dialect.js`): pending means "dated after the newest
 * ledger row", not "hash missing". Files and hashes come from drizzle's reader.
 *
 * Imported by the Reviewer, so it must not load the persistence providers.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { evaluateAskRows, type AskRow } from "@minsky/shared/ask-approval";
import { whyDatabaseIsLive } from "./live-database";
import {
  describeMigrationFile,
  judgeMigration,
  readTreeFacts,
  KINDS_APPLIED_WITHOUT_APPROVAL,
  type IndexTarget,
  type MigrationJudgment,
  type StatementKind,
} from "./migration-rule";
import {
  MigrationApprovalRequiredError,
  MigrationRefusedError,
  validateMigrationApprovalTags,
} from "./migration-approval-message";
import type { MigrationTree } from "./unmerged-migration-guard";

export { MigrationApprovalRequiredError, MigrationRefusedError };

/** Starting values (mt#6081). The Database supervisor measured the live tables against them. */
export const MIGRATION_LIMITS = {
  /** How long one statement waits for a table that another session holds. */
  tableWaitMs: 5_000,
  /** How often the run is tried when a table stays busy, and the pause in between. */
  tableWaitTries: 3,
  tableWaitPauseMs: 2_000,
  /** The whole run, unless an approved ask allows more. */
  totalMs: 60_000,
  /** A second run waits for the first this much longer than the first may take. */
  runLockMarginMs: 10_000,
};
export type MigrationLimits = typeof MIGRATION_LIMITS;

/** The advisory lock that every run takes. One key for both trees: they share the database. */
export const MIGRATION_RUN_LOCK_KEY = 608120261222;

/** Where an approval names its migrations, in the metadata of an `authorization.approve` ask. */
export const APPROVAL_METADATA_KEY = "migrationApproval";

interface Tx {
  unsafe(query: string, parameters?: string[]): PromiseLike<unknown>;
}
/** The part of a postgres.js client this needs. */
export interface MigrationClient extends Tx {
  begin(fn: (tx: Tx) => Promise<unknown>): PromiseLike<unknown>;
}

export interface MigrationFile {
  tag: string;
  hash: string;
  folderMillis: number;
  statements: string[];
  text: string;
}

/** The migrations of a folder, in journal order. Throws when a listed file is missing. */
export function readMigrationTree(migrationsFolder: string): MigrationFile[] {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8") as string
  ) as { entries: { tag: string }[] };
  return readMigrationFiles({ migrationsFolder }).map((meta, index) => {
    const tag = journal.entries[index]?.tag ?? `#${index}`;
    return {
      tag,
      hash: meta.hash,
      folderMillis: meta.folderMillis,
      statements: meta.sql,
      text: readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8") as string,
    };
  });
}

export interface LedgerRow {
  hash: string;
  created_at: string | number | null;
}

export interface MigrationPlan {
  /** Dated after the newest ledger row: these are applied. */
  pending: MigrationFile[];
  /** Not in the ledger, but dated at or before its newest row: these would be passed over. */
  skipped: MigrationFile[];
  /** In the ledger under their date with other contents: applied, then edited. */
  edited: MigrationFile[];
  /** Ledger rows that match none of the files: written by a newer version. */
  newerInLedger: number;
}

export function planMigrations(files: MigrationFile[], ledger: LedgerRow[]): MigrationPlan {
  const newest = ledger.reduce((max, row) => Math.max(max, Number(row.created_at)), -Infinity);
  const recorded = new Set(ledger.map((row) => row.hash));
  const ours = new Set(files.map((file) => file.hash));
  const dates = new Set(ledger.map((row) => Number(row.created_at)));
  const unrecorded = files.filter(
    (file) => file.folderMillis <= newest && !recorded.has(file.hash)
  );
  const edited = unrecorded.filter((file) => dates.has(file.folderMillis));
  return {
    pending: files.filter((file) => file.folderMillis > newest),
    skipped: unrecorded.filter((file) => !edited.includes(file)),
    edited,
    // An edited file's old row matches no file either, but it is not from a newer version.
    newerInLedger: ledger.filter((row) => !ours.has(row.hash)).length - edited.length,
  };
}

/** The one line that says whether ledger and files agree. */
export function formatLedgerComparison(
  files: MigrationFile[],
  ledger: LedgerRow[],
  ledgerTable: string
): string {
  const plan = planMigrations(files, ledger);
  const missing = [...plan.pending, ...plan.skipped].map((file) => file.tag);
  const edited = plan.edited.map((file) => file.tag);
  if (missing.length + edited.length > 0) {
    return `Ledger and files DIFFER:${
      missing.length > 0 ? ` ${ledgerTable} lacks ${missing.join(", ")}.` : ""
    }${edited.length > 0 ? ` Applied with other contents: ${edited.join(", ")}.` : ""}`;
  }
  const newer =
    plan.newerInLedger > 0
      ? ` It also has ${plan.newerInLedger} newer one(s) that this version does not know, ` +
        `from a newer version of Minsky. That is fine.`
      : "";
  return `Ledger and files agree: ${ledgerTable} has all ${files.length} migration(s).${newer}`;
}

type IndexCheck = IndexTarget & { piece: number };

const quote = (part: string) => `"${part.replaceAll('"', '""')}"`;
const tableName = ({ schema, name }: IndexTarget) =>
  schema ? `${quote(schema)}.${quote(name)}` : quote(name);

/**
 * Only an exact default for the actual scalar type qualifies. Postgres reserves
 * OIDs below FirstNormalObjectId (16384) for system setup. A lookalike
 * name, a domain, a polymorphic class or a binary-compatible cast is no proof.
 * Bind identifiers as data, including dots and double quotes within a name.
 */
async function hasBuiltinComparisons(tx: Tx, target: IndexTarget): Promise<boolean> {
  const [row] = (await tx.unsafe(
    `SELECT pg_catalog.bool_and(EXISTS (
       SELECT 1
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         JOIN pg_catalog.pg_opclass op ON op.opcintype = t.oid AND op.opcdefault
         JOIN pg_catalog.pg_am am ON am.oid = op.opcmethod
        WHERE a.attrelid = pg_catalog.to_regclass($1::pg_catalog.text)
          AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname::pg_catalog.text = k.column_name
          AND t.oid < 16384 AND t.typtype = 'b' AND t.typelem = 0
          AND op.oid < 16384 AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
          AND am.oid < 16384 AND am.amname = 'btree'
     )) AS proven
       FROM pg_catalog.json_array_elements_text($2::pg_catalog.text::pg_catalog.json)
            AS k(column_name)`,
    [tableName(target), JSON.stringify(target.columns)]
  )) as { proven: boolean | null }[];
  return row?.proven === true;
}

export interface JudgedMigration {
  file: MigrationFile;
  judgment: MigrationJudgment;
  /** The automatic verdict depends on built-ins resolving before user objects. */
  requiresCatalogFirst?: true;
  /** Revalidate these keys under the table lock immediately before the build. */
  indexChecks?: IndexCheck[];
}

/** Include implicit schemas, especially a temporary schema that can shadow a type. */
export async function hasCatalogPrecedence(tx: Tx): Promise<boolean> {
  const [row] = (await tx.unsafe(
    "SELECT (pg_catalog.current_schemas(true))[1]::pg_catalog.text AS first_schema"
  )) as { first_schema: string }[];
  return row?.first_schema === "pg_catalog";
}

/** Judge `pending` with the rule. Preview and execution both call this. */
export async function judgeMigrationFiles(
  // Keep the caller signature. Another runner can change objects outside this tree.
  _tree: MigrationFile[],
  pending: MigrationFile[],
  allowed: readonly StatementKind[] = KINDS_APPLIED_WITHOUT_APPROVAL,
  catalogFirst = false,
  tx?: Tx
): Promise<JudgedMigration[]> {
  const judged: JudgedMigration[] = [];
  for (const file of pending) {
    const strict = judgeMigration(await describeMigrationFile(file.text), allowed);
    if (!catalogFirst || !strict.needsApproval) {
      judged.push({ file, judgment: strict });
      continue;
    }
    const checks: IndexCheck[] = [];
    const facts = await describeMigrationFile(file.text, undefined, true, async (target, piece) => {
      if (!tx || !(await hasBuiltinComparisons(tx, target))) return false;
      checks.push({ ...target, piece });
      return true;
    });
    const judgment = judgeMigration(facts, allowed);
    judged.push({
      file,
      judgment,
      ...(!judgment.needsApproval && { requiresCatalogFirst: true }),
      ...(!judgment.needsApproval && checks.length > 0 && { indexChecks: checks }),
    });
  }
  return judged;
}

/** The metadata for the ask that approves these migrations, ready to paste. */
export function formatApprovalMetadata(files: MigrationFile[]): string {
  return JSON.stringify({
    [APPROVAL_METADATA_KEY]: { migrations: files.map(({ tag, hash }) => ({ tag, hash })) },
  });
}

/** What the preview and the refusal say about each pending migration. */
export function formatJudgedMigrations(judged: JudgedMigration[]): string[] {
  return judged.flatMap(({ file, judgment }) =>
    judgment.needsApproval
      ? [
          `  - ${file.tag}.sql: needs the operator's yes`,
          ...judgment.reasons.flatMap((fact) => [
            `      because it ${fact.reason}:`,
            `        ${fact.statement}`,
          ]),
        ]
      : [`  - ${file.tag}.sql: goes in by itself`]
  );
}

/** How to get the yes. Shared by the preview and the refusal. */
export function formatHowToApprove(needing: MigrationFile[], applyCommand: string): string[] {
  return [
    "To get the yes, file one ask of kind authorization.approve that says what is lost or",
    "rewritten, the way back, and the copy of the affected tables (see",
    "docs/local-migration-workflow.md). Name each migration in its title or question:",
    `  ${needing.map((file) => file.tag).join(", ")}`,
    "The yes counts only for a migration that the operator could read there. Also give it",
    "this metadata, which ties the yes to these exact files:",
    `  ${formatApprovalMetadata(needing)}`,
    `When the operator has answered with yes, run: ${applyCommand}`,
    "An approval may also allow a longer run, for example 300 seconds:",
    `  add "maxSeconds": 300 inside "${APPROVAL_METADATA_KEY}".`,
  ];
}

interface Approval {
  tag: string;
  hash: string;
  maxSeconds?: number;
}

/** Whether a text names a migration as a whole word: `0007_a` is not read into `0007_ab`. */
function namesTag(text: string, tag: string): boolean {
  const partOfName = /[A-Za-z0-9_]/;
  for (let at = text.indexOf(tag); at !== -1; at = text.indexOf(tag, at + 1)) {
    const before = text[at - 1] ?? "";
    const after = text[at + tag.length] ?? "";
    if (!partOfName.test(before) && !partOfName.test(after)) return true;
  }
  return false;
}

interface FoundApprovals {
  approvals: Approval[];
  /**
   * Approved asks whose metadata names a migration that their text does not, as
   * sentences. Such a yes does not count: the operator reads title and question,
   * not the metadata, so a mistake there must not widen what was approved.
   */
  unread: string[];
}

/** The migrations that the operator approved, read from the asks of this database. */
async function findApprovals(tx: Tx): Promise<FoundApprovals> {
  const [table] = (await tx.unsafe("SELECT to_regclass('public.asks') IS NOT NULL AS exists")) as {
    exists: boolean;
  }[];
  if (!table?.exists) return { approvals: [], unread: [] };
  const rows = (await tx.unsafe(
    `SELECT id::text AS id, kind, state, title, question, response, metadata FROM public.asks ` +
      `WHERE kind = 'authorization.approve' AND metadata -> '${APPROVAL_METADATA_KEY}' IS NOT NULL`
  )) as (AskRow & {
    id: string;
    title: string | null;
    question: string | null;
    metadata: Record<string, unknown> | null;
  })[];
  const unread: string[] = [];
  const approvals = rows.flatMap((row) => {
    if (evaluateAskRows([row], row.id).verdict !== "approved") return [];
    const text = `${row.title ?? ""}\n${row.question ?? ""}`;
    const approval = row.metadata?.[APPROVAL_METADATA_KEY] as
      | { migrations?: unknown; maxSeconds?: unknown }
      | undefined;
    const migrations = Array.isArray(approval?.migrations) ? approval.migrations : [];
    const maxSeconds =
      typeof approval?.maxSeconds === "number" && approval.maxSeconds > 0
        ? approval.maxSeconds
        : undefined;
    return migrations.flatMap((entry: { tag?: unknown; hash?: unknown } | null) => {
      if (typeof entry?.tag !== "string" || typeof entry.hash !== "string") return [];
      if (!namesTag(text, entry.tag)) {
        unread.push(
          `The approved ask ${row.id} names ${entry.tag} in its metadata but not in its title ` +
            `or question, so its yes does not cover that migration.`
        );
        return [];
      }
      return [{ tag: entry.tag, hash: entry.hash, maxSeconds }];
    });
  });
  return { approvals, unread };
}

/**
 * The tables that the tree's files create and that the database already has.
 * With an empty ledger they tell a first installation from a lost ledger.
 * Null when any part of the tree could not be read, so its table list cannot prove absence.
 */
async function existingTreeTables(tx: Tx, files: MigrationFile[]): Promise<string[] | null> {
  const facts = await readTreeFacts(files.map((file) => file.text));
  if (!facts.readable) return null;
  if (facts.createdTables.length === 0) return [];
  // A lost ledger also loses the original search_path. For a bare name, a
  // matching table in any schema rules out a provably empty installation.
  // Send names as data, preserving quoted dots and case.
  const rows = (await tx.unsafe(
    `SELECT DISTINCT n.nspname AS namespace, c.relname AS relation
       FROM pg_catalog.json_to_recordset($1::pg_catalog.text::pg_catalog.json)
            AS t("schema" pg_catalog.text, "name" pg_catalog.text)
       JOIN pg_catalog.pg_class c ON c.relname = t.name
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE (t.schema IS NULL OR n.nspname = t.schema)
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
    [JSON.stringify(facts.createdTables)]
  )) as { namespace: string; relation: string }[];
  return rows.map((row) => `${quote(row.namespace)}.${quote(row.relation)}`);
}

/** Both preview and execution must distinguish a new installation from lost history. */
export async function inspectMigrationHistory(
  tx: Tx,
  files: MigrationFile[],
  ledger: LedgerRow[],
  freshAtStart = false
) {
  const empty = ledger.length === 0;
  const treeTables = !freshAtStart && empty ? await existingTreeTables(tx, files) : [];
  const isNew = freshAtStart || (empty && treeTables?.length === 0);
  return { treeTables, isNew, requiresReplayApproval: empty && !isNew };
}

export interface GuardedMigrateOptions {
  migrationsFolder: string;
  tree: MigrationTree;
  /** The database, with credentials already removed. */
  target: string;
  /** Progress and the closing line, for the operator. */
  say: (line: string) => void;
  /**
   * True when this run found the database empty and filled it from the snapshot.
   * Such a database holds nothing that a migration could lose, so no yes is needed.
   * Without it, a tree counts as new here only if its ledger is empty and none of
   * the tables that its files create exists.
   */
  freshAtStart?: boolean;
  /** For tests of another rule. Production never passes it. */
  approvalFreeKinds?: readonly StatementKind[];
  limits?: Partial<MigrationLimits>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Injectable migration tree reader for fixture tests. Defaults to `readMigrationTree`. */
  readTree?: (migrationsFolder: string) => MigrationFile[];
}

export interface GuardedMigrateResult {
  /** Tags applied by this run. Empty when there was nothing to do. */
  applied: string[];
  newerInLedger: number;
  /** The one-line comparison of ledger and files. */
  comparison: string;
}

const LOCK_NOT_AVAILABLE = "55P03";
const QUERY_CANCELED = "57014";
const codeOf = (error: unknown): string | undefined =>
  (error as { code?: unknown } | null)?.code === undefined
    ? undefined
    : String((error as { code: unknown }).code);

/**
 * Whether a session holds the run lock, read from pg_locks without touching a table.
 * A bigint key shows there as its upper half in classid and its lower half in objid.
 */
const RUN_LOCK_IS_HELD =
  `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted ` +
  `AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) ` +
  `AND classid = (${MIGRATION_RUN_LOCK_KEY}::bigint >> 32)::oid ` +
  `AND objid = (${MIGRATION_RUN_LOCK_KEY}::bigint & 4294967295)::oid AND objsubid = 1) AS held`;

/** A cancel that reached this run before it held the run lock. Its own limit had not begun. */
const cancelledWhileWaiting = (target: string, waitedFor: string, cause: unknown) =>
  new MigrationRefusedError(
    `Stopped on the database ${target}: this run was cancelled from outside while it waited ` +
      `${waitedFor}, which another session holds. Nothing was applied by this run. Start it ` +
      `again when the other session is done.`,
    { cause }
  );

const nameList = (files: MigrationFile[]): string =>
  files.length === 1
    ? `migration ${files[0]?.tag}`
    : `migrations ${files[0]?.tag} and ${files.length - 1} more`;

/**
 * Apply what is pending, or refuse all of it. See the head of this file.
 *
 * Nothing pending is a success, also when the ledger holds entries that this
 * version does not know: that is an older version running after a newer one.
 */
export async function applyMigrationsGuarded(
  sql: MigrationClient,
  options: GuardedMigrateOptions
): Promise<GuardedMigrateResult> {
  const { tree, target, say } = options;
  const limits = { ...MIGRATION_LIMITS, ...options.limits };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const files = (options.readTree ?? readMigrationTree)(options.migrationsFolder);
  const ledgerName = `"drizzle"."${tree.ledgerTable}"`;
  /** When the run first held the run lock. The limit counts from here, across all tries. */
  let startedAt: number | undefined;

  /**
   * The longest run that an approved ask allows, in milliseconds: another run may hold
   * the run lock that long. Only the length of the wait comes from here. Whether a
   * migration may be applied is read again under the run lock.
   *
   * In a transaction of its own, so that its lock on `asks` is gone before the wait for
   * the run lock begins. A waiting run that kept it would block a run that alters `asks`,
   * and Postgres would end one of the two with "deadlock detected" (mt#6311).
   *
   * The run that holds the run lock may hold `asks` too, for as long as its approval
   * allows, and that length cannot be read while it does. So the read is tried in pieces
   * of `tableWaitMs`. A piece that fails while another session holds the run lock is
   * tried again: that wait ends when the other run does, which its own limit sees to.
   * Pieces that fail while nobody holds the run lock add up to the usual wait at most.
   * Then the answer is 0, and the run goes on with the usual wait.
   */
  const readLongestApprovedMs = async (): Promise<number> => {
    const usualWaitMs = limits.totalMs + limits.runLockMarginMs;
    let waitedWithoutRunMs = 0;
    let toldOfRun = false;
    while (waitedWithoutRunMs < usualWaitMs) {
      const pieceMs = Math.min(limits.tableWaitMs, usualWaitMs - waitedWithoutRunMs);
      try {
        return (await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = 0`);
          await tx.unsafe(`SET LOCAL lock_timeout = ${pieceMs}`);
          const { approvals } = await findApprovals(tx);
          return Math.max(0, ...approvals.map((a) => (a.maxSeconds ?? 0) * 1000));
        })) as number;
      } catch (error) {
        if (codeOf(error) === QUERY_CANCELED) {
          throw cancelledWhileWaiting(target, "to read the asks table", error);
        }
        if (codeOf(error) !== LOCK_NOT_AVAILABLE) throw error;
      }
      const [runLock] = (await sql.unsafe(RUN_LOCK_IS_HELD)) as { held: boolean }[];
      if (!runLock?.held) {
        waitedWithoutRunMs += pieceMs;
      } else if (!toldOfRun) {
        toldOfRun = true;
        say(
          `Another migration run holds the run lock and the asks table. ` +
            `Waiting for it to end before reading how long it may take.`
        );
      }
    }
    say(
      `The asks table stayed in use by another session for ${usualWaitMs / 1000} seconds while ` +
        `no migration run held the run lock, so it is not known whether an approved ask ` +
        `allows a longer run. Going on with the usual wait for the run lock.`
    );
    return 0;
  };

  const attempt = async (): Promise<GuardedMigrateResult> => {
    let waitingFor: "run lock" | "table" = "run lock";
    let totalMs = limits.totalMs;
    const longestApprovedMs = await readLongestApprovedMs();
    const runLockWaitMs = Math.max(limits.totalMs, longestApprovedMs) + limits.runLockMarginMs;
    try {
      return (await sql.begin(async (tx) => {
        const readLedger = async () =>
          (await tx.unsafe(`SELECT hash, created_at FROM ${ledgerName}`)) as LedgerRow[];

        // Nothing that locks a table may come before the run lock: see readLongestApprovedMs.
        // lock_timeout alone bounds the wait. A statement_timeout that the role or the server
        // or the session sets would end it early, so it is off for the wait. Afterwards the
        // value from before is put back as it was read: TO DEFAULT would lose a session's SET.
        const [limitBefore] = (await tx.unsafe(
          `SELECT current_setting('statement_timeout') AS value`
        )) as { value: string }[];
        await tx.unsafe(`SET LOCAL statement_timeout = 0`);
        await tx.unsafe(`SET LOCAL lock_timeout = ${runLockWaitMs}`);
        await tx.unsafe(`SELECT pg_advisory_xact_lock(${MIGRATION_RUN_LOCK_KEY})`);
        await tx.unsafe(
          `SET LOCAL statement_timeout = '${(limitBefore?.value ?? "0").replaceAll("'", "''")}'`
        );
        waitingFor = "table";
        startedAt ??= now();
        await tx.unsafe(`SET LOCAL lock_timeout = ${limits.tableWaitMs}`);
        await tx.unsafe(`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
        await tx.unsafe(
          `CREATE TABLE IF NOT EXISTS ${ledgerName} ` +
            `(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`
        );
        const before = await readLedger();
        const plan = planMigrations(files, before);

        if (plan.skipped.length > 0) {
          throw new MigrationRefusedError(
            `Refused to change the database ${target}: ${nameList(plan.skipped)} would be passed ` +
              `over, because the ledger already has a newer entry. Nothing was applied.\n\n` +
              `Not in ${tree.ledgerTable}, but dated before its newest entry:\n` +
              `${plan.skipped.map((file) => `  - ${file.tag}.sql`).join("\n")}\n\n` +
              `A migration is applied only when its date in meta/_journal.json is later than ` +
              `every applied one. Give the file a later date (\`when\`) in a new merge, or, if ` +
              `its change is in the database already, record it in the ledger by hand.`
          );
        }
        if (plan.edited.length > 0) {
          throw new MigrationRefusedError(
            `Refused to change the database ${target}: ${nameList(plan.edited)} was applied ` +
              `with other contents than the file has now. Nothing was applied.\n\n` +
              `In ${tree.ledgerTable} under the same date, with another file hash:\n` +
              `${plan.edited.map((file) => `  - ${file.tag}.sql`).join("\n")}\n\n` +
              `An applied migration is not edited. Restore the file as it was applied ` +
              `(git log shows it) and put the change into a new migration. Do not give the ` +
              `file a later date: that would run it a second time.`
          );
        }
        if (plan.pending.length === 0) {
          return {
            applied: [],
            newerInLedger: plan.newerInLedger,
            comparison: formatLedgerComparison(files, before, tree.ledgerTable),
          };
        }

        const { treeTables, isNew, requiresReplayApproval } = await inspectMigrationHistory(
          tx,
          files,
          before,
          options.freshAtStart
        );
        const whyLive = isNew ? null : await whyDatabaseIsLive(tx);
        const whyNotNew = !requiresReplayApproval
          ? ""
          : `${tree.ledgerTable} is empty, but this is not taken for a first installation, ${
              treeTables === null
                ? `because the migration files could not be read to see which tables they create.`
                : `because the database already has ${treeTables.length} table(s) that these ` +
                  `migrations create (${treeTables.slice(0, 5).join(", ")}` +
                  `${treeTables.length > 5 ? ", ..." : ""}). If the ledger was lost, restore ` +
                  `it first: applying everything again is not the way.`
            }\n\n`;
        const checkCatalog = new Map<MigrationFile, IndexCheck[]>();
        if (whyLive !== null) {
          // A missing history beside existing tables makes even a replay of additions
          // uncertain. Keep the previous requirement for approval of every file here.
          const allowed = requiresReplayApproval ? [] : options.approvalFreeKinds;
          const catalogFirst = !requiresReplayApproval && (await hasCatalogPrecedence(tx));
          const judged = await judgeMigrationFiles(files, plan.pending, allowed, catalogFirst, tx);
          for (const entry of judged) {
            if (entry.requiresCatalogFirst) checkCatalog.set(entry.file, entry.indexChecks ?? []);
          }
          const asking = judged.filter((entry) => entry.judgment.needsApproval);
          // The early read is only a hint. Recheck any possible extension under
          // the run lock, even for a file that normally goes in by itself.
          const { approvals, unread } =
            asking.length > 0 || longestApprovedMs > limits.totalMs
              ? await findApprovals(tx)
              : { approvals: [], unread: [] };
          const approvalOf = (file: MigrationFile) =>
            approvals.filter((a) => a.tag === file.tag && a.hash === file.hash);
          const missing = asking.filter((entry) => approvalOf(entry.file).length === 0);
          if (missing.length > 0) {
            const needing = missing.map((entry) => entry.file);
            const message =
              `Refused to change the database ${target}: ${nameList(needing)} ` +
              `${needing.length === 1 ? "needs" : "need"} the operator's yes, and this counts ` +
              `as a live database because ${whyLive}. Nothing was applied, also not the ` +
              `migrations that need no yes: all pending ones go in together.\n\n${
                whyNotNew
              }Pending:\n${formatJudgedMigrations(judged).join("\n")}\n\n${
                unread.length > 0 ? `${unread.join("\n")}\n\n` : ""
              }${formatHowToApprove(needing, tree.applyCommand).join("\n")}\n\n` +
              `A service that applies its migrations when it starts does not start its new ` +
              `version until then.\n\n` +
              `Only if this is a disposable test database: start its server with ` +
              `\`-c cluster_name=minsky-throwaway\`. It then needs no yes.`;
            const validatedTags = validateMigrationApprovalTags(needing.map((file) => file.tag));
            if (validatedTags) {
              throw new MigrationApprovalRequiredError(message, validatedTags);
            }
            throw new MigrationRefusedError(message);
          }
          for (const entry of judged) {
            for (const approval of approvalOf(entry.file)) {
              totalMs = Math.max(totalMs, (approval.maxSeconds ?? 0) * 1000);
            }
          }
          if (asking.length > 0)
            say(`The operator's yes was found for ${nameList(asking.map((e) => e.file))}.`);
        }

        const deadline = (startedAt ?? now()) + totalMs;
        const outOfTime = () => Object.assign(new Error("out of time"), { code: QUERY_CANCELED });
        for (const file of plan.pending) {
          const checks = checkCatalog.get(file);
          for (const [piece, statement] of file.statements.entries()) {
            if (statement.trim() === "") continue;
            // An earlier file (even an approved one) or statement can change search_path.
            // Use the very connection that will execute this piece. Refuse and roll back on drift.
            if (checks && !(await hasCatalogPrecedence(tx))) {
              throw new MigrationRefusedError(
                `Refused ${file.tag}: pg_catalog is no longer first in search_path. Nothing was applied.`
              );
            }
            const remaining = Math.floor(deadline - now());
            if (remaining <= 0) throw outOfTime();
            await tx.unsafe(`SET LOCAL statement_timeout = ${remaining}`);
            for (const check of checks ?? []) {
              if (check.piece !== piece) continue;
              // Use the same lock as a non-concurrent index build. Earlier approved
              // DDL can replace a column or relation after the initial judgment.
              await tx.unsafe(`LOCK TABLE ONLY ${tableName(check)} IN SHARE MODE`);
              if (!(await hasBuiltinComparisons(tx, check))) {
                throw new MigrationRefusedError(
                  `Refused ${file.tag}: index comparisons are no longer proven. Nothing was applied.`
                );
              }
            }
            await tx.unsafe(statement);
            // The server counts that limit for each statement of a piece by itself, so a
            // piece with several statements can end after the deadline. It is then undone.
            // Not cancelled from here: a cancel that arrives late hits the next query.
            if (now() > deadline) throw outOfTime();
          }
          await tx.unsafe(
            `INSERT INTO ${ledgerName} ("hash", "created_at") ` +
              `VALUES ('${file.hash}', ${file.folderMillis})`
          );
        }
        await tx.unsafe(`SET LOCAL statement_timeout = 0`);
        const after = await readLedger();
        const comparison = formatLedgerComparison(files, after, tree.ledgerTable);
        if (planMigrations(files, after).pending.length > 0) throw new Error(comparison);
        return {
          applied: plan.pending.map((file) => file.tag),
          newerInLedger: plan.newerInLedger,
          comparison,
        };
      })) as GuardedMigrateResult;
    } catch (error) {
      if (error instanceof MigrationRefusedError) throw error;
      const code = codeOf(error);
      if (code === LOCK_NOT_AVAILABLE && waitingFor === "run lock") {
        throw new MigrationRefusedError(
          `Gave up on the database ${target}: another migration run has held the run lock for ` +
            `more than ${runLockWaitMs / 1000} seconds. Nothing was ` +
            `applied by this run. Find the other run before starting again (pg_locks, locktype ` +
            `'advisory', key ${MIGRATION_RUN_LOCK_KEY}).`,
          { cause: error }
        );
      }
      if (code === LOCK_NOT_AVAILABLE) throw new TableBusyError({ cause: error });
      if (code === QUERY_CANCELED && waitingFor === "run lock") {
        // Not the run's own limit: that counts only from the moment it holds the run lock.
        throw cancelledWhileWaiting(target, "for the run lock", error);
      }
      if (code === QUERY_CANCELED) {
        throw new MigrationRefusedError(
          `Stopped on the database ${target}: the run took longer than its limit of ` +
            `${totalMs / 1000} seconds. Nothing stays changed. A change this slow needs the ` +
            `operator's yes with a longer limit ("maxSeconds" in the ask's metadata); an index ` +
            `on JSON contents or vectors needs CREATE INDEX CONCURRENTLY, outside the usual run.`,
          { cause: error }
        );
      }
      throw error;
    }
  };

  for (let tries = 1; ; tries++) {
    try {
      const result = await attempt();
      say(
        result.applied.length === 0
          ? `Nothing to do. ${result.comparison}`
          : `Applied ${result.applied.length} migration(s): ${result.applied.join(", ")}. ${
              result.comparison
            }`
      );
      return result;
    } catch (error) {
      if (!(error instanceof TableBusyError)) throw error;
      if (tries >= limits.tableWaitTries) {
        throw new MigrationRefusedError(
          `Gave up on the database ${target}: a table that a migration needs stayed in use by ` +
            `another session. Waited ${limits.tableWaitMs / 1000} seconds, ${tries} times. ` +
            `Nothing stays changed. Run it again when the other session is done ` +
            `(pg_stat_activity shows long transactions).`,
          { cause: error.cause }
        );
      }
      say(
        `A table is in use by another session. Nothing was changed. ` +
          `Trying again in ${limits.tableWaitPauseMs / 1000} seconds (${tries} of ${limits.tableWaitTries}).`
      );
      await sleep(limits.tableWaitPauseMs);
    }
  }
}

class TableBusyError extends Error {
  constructor(options: { cause: unknown }) {
    super("a table stayed locked", options);
  }
}
