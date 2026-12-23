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
  readTreeIndexFacts,
  KINDS_APPLIED_WITHOUT_APPROVAL,
  type MigrationJudgment,
  type StatementKind,
} from "./migration-rule";
import type { MigrationTree } from "./unmerged-migration-guard";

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
  unsafe(query: string, parameters?: never[]): PromiseLike<unknown>;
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
  /** Ledger rows that match none of the files: written by a newer version. */
  newerInLedger: number;
}

export function planMigrations(files: MigrationFile[], ledger: LedgerRow[]): MigrationPlan {
  const newest = ledger.reduce((max, row) => Math.max(max, Number(row.created_at)), -Infinity);
  const recorded = new Set(ledger.map((row) => row.hash));
  const ours = new Set(files.map((file) => file.hash));
  return {
    pending: files.filter((file) => file.folderMillis > newest),
    skipped: files.filter((file) => file.folderMillis <= newest && !recorded.has(file.hash)),
    newerInLedger: ledger.filter((row) => !ours.has(row.hash)).length,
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
  if (missing.length > 0) {
    return `Ledger and files DIFFER: ${ledgerTable} lacks ${missing.join(", ")}.`;
  }
  const newer =
    plan.newerInLedger > 0
      ? ` It also has ${plan.newerInLedger} newer one(s) that this version does not know, ` +
        `from a newer version of Minsky. That is fine.`
      : "";
  return `Ledger and files agree: ${ledgerTable} has all ${files.length} migration(s).${newer}`;
}

export interface JudgedMigration {
  file: MigrationFile;
  judgment: MigrationJudgment;
}

/** Judge `pending` with the rule. Preview and execution both call this. */
export async function judgeMigrationFiles(
  tree: MigrationFile[],
  pending: MigrationFile[],
  allowed: readonly StatementKind[] = KINDS_APPLIED_WITHOUT_APPROVAL
): Promise<JudgedMigration[]> {
  const indexFacts = await readTreeIndexFacts(tree.map((file) => file.text));
  const judged: JudgedMigration[] = [];
  for (const file of pending) {
    judged.push({
      file,
      judgment: judgeMigration(await describeMigrationFile(file.text, indexFacts), allowed),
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
    "docs/local-migration-workflow.md). Give it this metadata, which ties the yes to these",
    "exact files:",
    `  ${formatApprovalMetadata(needing)}`,
    `When the operator has answered with yes, run: ${applyCommand}`,
    "An approval may also allow a longer run, for example 300 seconds:",
    `  add "maxSeconds": 300 inside "${APPROVAL_METADATA_KEY}".`,
  ];
}

/** Thrown before anything was changed. The message says what to do. */
export class MigrationRefusedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MigrationRefusedError";
  }
}

interface Approval {
  tag: string;
  hash: string;
  maxSeconds?: number;
}

/** The migrations that the operator approved, read from the asks of this database. */
async function findApprovals(tx: Tx): Promise<Approval[]> {
  const [table] = (await tx.unsafe("SELECT to_regclass('public.asks') IS NOT NULL AS exists")) as {
    exists: boolean;
  }[];
  if (!table?.exists) return [];
  const rows = (await tx.unsafe(
    `SELECT id::text AS id, kind, state, response, metadata FROM public.asks ` +
      `WHERE kind = 'authorization.approve' AND metadata -> '${APPROVAL_METADATA_KEY}' IS NOT NULL`
  )) as (AskRow & { id: string; metadata: Record<string, unknown> | null })[];
  return rows.flatMap((row) => {
    if (evaluateAskRows([row], row.id).verdict !== "approved") return [];
    const approval = row.metadata?.[APPROVAL_METADATA_KEY] as
      | { migrations?: unknown; maxSeconds?: unknown }
      | undefined;
    const migrations = Array.isArray(approval?.migrations) ? approval.migrations : [];
    const maxSeconds =
      typeof approval?.maxSeconds === "number" && approval.maxSeconds > 0
        ? approval.maxSeconds
        : undefined;
    return migrations.flatMap((entry: { tag?: unknown; hash?: unknown } | null) =>
      typeof entry?.tag === "string" && typeof entry.hash === "string"
        ? [{ tag: entry.tag, hash: entry.hash, maxSeconds }]
        : []
    );
  });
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
   */
  freshAtStart?: boolean;
  /** For tests of another rule. Production never passes it. */
  approvalFreeKinds?: readonly StatementKind[];
  limits?: Partial<MigrationLimits>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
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
  const files = readMigrationTree(options.migrationsFolder);
  const ledgerName = `"drizzle"."${tree.ledgerTable}"`;

  const attempt = async (): Promise<GuardedMigrateResult> => {
    let waitingFor: "run lock" | "table" = "run lock";
    let totalMs = limits.totalMs;
    try {
      return (await sql.begin(async (tx) => {
        const readLedger = async () =>
          (await tx.unsafe(`SELECT hash, created_at FROM ${ledgerName}`)) as LedgerRow[];

        await tx.unsafe(`SET LOCAL lock_timeout = ${limits.totalMs + limits.runLockMarginMs}`);
        await tx.unsafe(`SELECT pg_advisory_xact_lock(${MIGRATION_RUN_LOCK_KEY})`);
        waitingFor = "table";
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
        if (plan.pending.length === 0) {
          return {
            applied: [],
            newerInLedger: plan.newerInLedger,
            comparison: formatLedgerComparison(files, before, tree.ledgerTable),
          };
        }

        const whyLive =
          options.freshAtStart || before.length === 0 ? null : await whyDatabaseIsLive(tx);
        if (whyLive !== null) {
          const judged = await judgeMigrationFiles(files, plan.pending, options.approvalFreeKinds);
          const asking = judged.filter((entry) => entry.judgment.needsApproval);
          const approvals = asking.length > 0 ? await findApprovals(tx) : [];
          const approvalOf = (file: MigrationFile) =>
            approvals.filter((a) => a.tag === file.tag && a.hash === file.hash);
          const missing = asking.filter((entry) => approvalOf(entry.file).length === 0);
          if (missing.length > 0) {
            const needing = missing.map((entry) => entry.file);
            throw new MigrationRefusedError(
              `Refused to change the database ${target}: ${nameList(needing)} ` +
                `${needing.length === 1 ? "needs" : "need"} the operator's yes, and this counts ` +
                `as a live database because ${whyLive}. Nothing was applied, also not the ` +
                `migrations that need no yes: all pending ones go in together.\n\n` +
                `Pending:\n${formatJudgedMigrations(judged).join("\n")}\n\n` +
                `${formatHowToApprove(needing, tree.applyCommand).join("\n")}\n\n` +
                `A service that applies its migrations when it starts does not start its new ` +
                `version until then. The previous version keeps running.\n\n` +
                `Only if this is a disposable test database: start its server with ` +
                `\`-c cluster_name=minsky-throwaway\`. It then needs no yes.`
            );
          }
          for (const entry of asking) {
            for (const approval of approvalOf(entry.file)) {
              totalMs = Math.max(totalMs, (approval.maxSeconds ?? 0) * 1000);
            }
          }
          if (asking.length > 0)
            say(`The operator's yes was found for ${nameList(asking.map((e) => e.file))}.`);
        }

        const deadline = now() + totalMs;
        for (const file of plan.pending) {
          for (const statement of file.statements) {
            if (statement.trim() === "") continue;
            const remaining = Math.floor(deadline - now());
            if (remaining <= 0)
              throw Object.assign(new Error("out of time"), { code: QUERY_CANCELED });
            await tx.unsafe(`SET LOCAL statement_timeout = ${remaining}`);
            await tx.unsafe(statement);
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
            `more than ${(limits.totalMs + limits.runLockMarginMs) / 1000} seconds. Nothing was ` +
            `applied by this run. Find the other run before starting again (pg_locks, locktype ` +
            `'advisory', key ${MIGRATION_RUN_LOCK_KEY}).`,
          { cause: error }
        );
      }
      if (code === LOCK_NOT_AVAILABLE) throw new TableBusyError({ cause: error });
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
