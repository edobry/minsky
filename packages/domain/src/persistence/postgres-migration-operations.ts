/**
 * Postgres Migration Operations
 *
 * PostgreSQL-specific schema migration logic.
 * Extracted from migration-operations.ts to keep file sizes manageable.
 */

import { join, dirname } from "path";
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";
import { existsSync, readFileSync } from "fs";
import { createHash } from "crypto";
import { log } from "@minsky/shared/logger";
import { getErrorMessage } from "../errors/index";
import { logPostgresNotice } from "./postgres-notice-handler";
import { directPostgresOptions } from "./postgres-socket";
import { maskConnectionString } from "./connection-string";
import {
  createPostgresClientForTarget,
  createPostgresClientWithOptionalTls,
  tlsDirectoryDeps,
} from "./postgres-tls";
import { assertPgvectorAvailableForMigration } from "./pgvector-preflight";
import {
  applyMigrationsGuarded,
  formatHowToApprove,
  formatJudgedMigrations,
  hasCatalogPrecedence,
  inspectMigrationHistory,
  judgeMigrationFiles,
  MigrationRefusedError,
  planMigrations,
  readMigrationTree,
  type JudgedMigration,
  type LedgerRow,
  type MigrationFile,
} from "./guarded-migrate";
import { reportOpsMigrationApprovalRequired } from "./migration-approval-message";
import type { StatementFact, StatementKind } from "./migration-rule";
import {
  MINSKY_MIGRATIONS,
  refuseUnmergedMigrationsOnLiveDatabase,
} from "./unmerged-migration-guard";
// mt#4515: the drain budget for every teardown. These `end()` calls sit in
// `finally` blocks on the migration path, which runs at boot under auto-migrate
// and in the deploy-keyed runner — an unbounded one there stalls startup rather
// than merely leaking, since nothing downstream of the `finally` executes.
import { CLOSE_TIMEOUT_SECONDS } from "./providers/postgres-provider";

/**
 * Resolve the absolute path of the Postgres migrations folder.
 *
 * Native installs use the assets embedded in their executable exclusively.
 * JavaScript launches try three cases in order, returning the first with `meta/_journal.json`:
 *
 * (a) **Dev/source** — `import.meta.dir` is
 *     `packages/domain/src/persistence/` inside the Minsky checkout, so
 *     `../storage/migrations/pg` resolves to the correct source-tree path
 *     regardless of the current working directory.
 *
 * (b) **Bundled dist** — `bun run build` copies migrations to
 *     `dist/storage/migrations/pg` (relative to repo root). When the binary
 *     is installed or run from an arbitrary directory, `import.meta.dir` is
 *     the directory containing `dist/minsky.js`, so
 *     `./storage/migrations/pg` resolves correctly.
 *     Also tries `<dirname(process.argv[1])>/storage/migrations/pg` as a
 *     secondary probe for environments where `import.meta.dir` differs from
 *     the binary location (`process.argv[1]` is the invoked script path —
 *     i.e. `dist/minsky.js` — which is co-located with the migrations;
 *     `process.execPath` is the bun/node runtime binary and is NOT the right
 *     anchor for asset resolution).
 *
 * (c) **Legacy fallback** — preserves the original cwd-relative path so
 *     `minsky persistence migrate` continues to work when invoked from the
 *     Minsky repo root (e.g. `bun run src/cli.ts`).
 *
 * If none of the candidates contains `meta/_journal.json`, throws with the
 * full list of tried paths so the operator can diagnose the issue.
 *
 * @see mt#2369 — originating task (Phase 0 portability floor)
 */
export function resolvePgMigrationsFolder(): string {
  const nativeMigrations = resolveNativeAssetDir("storage/migrations/pg", "meta/_journal.json");
  if (nativeMigrations) return nativeMigrations;
  const candidates: string[] = [
    // (a) Dev / source-tree path: this file lives at
    //     packages/domain/src/persistence/postgres-migration-operations.ts
    //     so the migrations folder is one directory-level up + storage/migrations/pg.
    join(import.meta.dir, "../storage/migrations/pg"),

    // (b-1) Bundled binary: migrations are copied next to minsky.js as
    //       dist/storage/migrations/pg. `import.meta.dir` is the directory
    //       containing the compiled JS file, so ./storage/migrations/pg is correct.
    join(import.meta.dir, "storage/migrations/pg"),

    // (b-2) Secondary bundled path: resolves from the invoked script path.
    // process.argv[1] is the path to the invoked script (dist/minsky.js),
    // which is co-located with the migrations at dist/storage/migrations/pg.
    // NOTE: process.argv[0] and process.execPath are the bun/node runtime binary
    // — NOT co-located with the bundle assets — so they are the WRONG anchor here.
    join(dirname(process.argv[1] ?? ""), "storage/migrations/pg"),

    // (c) Legacy cwd-relative fallback: preserves the behaviour that existed
    //     before mt#2369 when run from the Minsky repo root.
    join(process.cwd(), MINSKY_MIGRATIONS.sourceDir),
  ];

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "meta", "_journal.json"))) {
      return candidate;
    }
  }

  throw new Error(
    `Cannot find Postgres migrations folder. Tried:\n${candidates
      .map((c) => `  - ${c}`)
      .join("\n")}\n\nEnsure the migrations folder exists at one of the above paths. ` +
      `If running the bundled dist/minsky.js, verify that 'bun run build' ` +
      `completed successfully (it copies migrations to dist/storage/migrations/pg).`
  );
}

/** Shape of a single journal entry from _journal.json */
export interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

/** Shape of the full _journal.json file */
export interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

/**
 * Compute the sha256 hex digest of a migration file's raw content.
 *
 * Matches drizzle-orm's own hash computation in `readMigrationFiles`
 * (`node_modules/drizzle-orm/migrator.js`): `sha256(rawFileContent)` where
 * `rawFileContent` is the FULL, un-split `.sql` file text (computed BEFORE
 * splitting on `--> statement-breakpoint`). Using the identical algorithm
 * means a hash computed here will match a hash drizzle itself would have
 * recorded in `__drizzle_migrations` for the same file content.
 */
export function computeMigrationHash(fileContent: string): string {
  return createHash("sha256").update(fileContent).digest("hex");
}

/**
 * Resolve which local migration journal entries are PENDING — i.e. whose
 * file hash is NOT present in the set of hashes already recorded in
 * `drizzle.__drizzle_migrations` — via a per-migration hash SET DIFFERENCE.
 *
 * This is deliberately NOT count-based (`fileCount - appliedCount`, the
 * mt#2936 bug). The two raw counts can diverge from the true pending set for
 * reasons that have nothing to do with whether any SPECIFIC migration was
 * applied — a historical ledger squash/consolidation, a duplicate or
 * orphaned ledger row, or an out-of-band insert can all make
 * `appliedCount >= fileCount` while a genuinely-unapplied migration goes
 * silently unreported. Comparing per-migration identity (hash) instead of
 * raw counts is robust to any such offset, regardless of its cause or sign.
 *
 * Note: drizzle-orm's own `migrate()` (`pg-core/dialect.js`) does NOT decide
 * what to apply by hash-set membership — it applies by a single-row
 * timestamp high-water-mark (`created_at` of the latest ledger row vs. each
 * journal entry's `when`). This function intentionally does NOT replicate
 * that algorithm: for REPORTING "has this migration ever been applied?", hash
 * presence in the ledger is the correct ground-truth check regardless of
 * drizzle's own apply-time decision procedure (see mt#2936 spec + memory
 * `0c2427e5` for the full mechanics and why the two questions are distinct).
 *
 * @param journalEntries  All local journal entries (in order), from `_journal.json`.
 * @param migrationsFolder  Absolute path to the migrations folder (used to locate `<tag>.sql`).
 * @param appliedHashes  The full set of `hash` values currently recorded in `__drizzle_migrations`.
 * @param readFile  Injectable file reader (defaults to a real `fs.readFileSync`), so this can be
 *   unit-tested without touching disk.
 */
export function resolvePendingMigrations(
  journalEntries: JournalEntry[],
  migrationsFolder: string,
  appliedHashes: ReadonlySet<string>,
  readFile: (absPath: string) => string = (p) => readFileSync(p, { encoding: "utf8" }) as string
): JournalEntry[] {
  return journalEntries.filter((entry) => {
    const filePath = join(migrationsFolder, `${entry.tag}.sql`);
    let content: string;
    try {
      content = readFile(filePath);
    } catch (err) {
      // Fail LOUD, not silent. The old count-only code never touched the
      // filesystem, so a missing/renamed/unreadable migration file (partial
      // checkout, in-flight rename, permissions issue) is a NEW failure mode
      // introduced by this hash-based comparison — PR #2088 review R1. A
      // detector that silently swallowed the read failure and dropped the
      // entry would reintroduce exactly the silent-miss bug class mt#2936
      // fixed, just from a different angle. Treat an unreadable file's
      // applied status as unknown and report it PENDING (a false pending is
      // safe — it surfaces for investigation; a false 0-pending is not), and
      // emit a warning so the operator sees the read failure explicitly
      // instead of only an unexplained pending count.
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        `[resolvePendingMigrations] could not read migration file for ${entry.tag} ` +
          `(${filePath}): ${message}. Treating as PENDING — investigate before applying.`
      );
      return true;
    }
    const hash = computeMigrationHash(content);
    return !appliedHashes.has(hash);
  });
}

/**
 * Format a labeled, informational CLI listing of pending migrations.
 *
 * PR #2088 review (BLOCKING #2): `resolvePendingMigrations` reports the
 * per-migration HASH-MISSING set — every journal entry whose file hash is
 * absent from the ledger. That is NOT the same computation drizzle-orm's own
 * `migrate()` uses to decide what to actually apply: drizzle applies via a
 * single-row TIMESTAMP HIGH-WATER-MARK (the latest `created_at` already in
 * the ledger vs. each journal entry's `when` — `pg-core/dialect.js`), not by
 * hash-set membership (see mt#2936 PR body + memory `0c2427e5`). When the
 * ledger has an anomaly — a duplicate/orphaned row, an out-of-band insert,
 * migrations recorded out of `when`-order — the two computations can
 * diverge: a migration this list names may be silently skipped by drizzle's
 * high-water-mark check (permanently shadowed), or the reverse. This
 * function exists so every CLI surface that prints the hash-missing set
 * labels it as informational rather than an exact preview of what
 * `migrate()` is about to do, and explains why the two can differ.
 *
 * @param heading  The listing's heading line (varies by call site — dry-run
 *   preview vs. execute-mode pre-apply summary).
 * @param pendingTags  Migration tags (without `.sql`) reported pending by hash.
 * @returns  An array of lines to print, or `[]` when there is nothing pending
 *   (callers should skip printing entirely in that case).
 */
export function formatPendingMigrationsListing(heading: string, pendingTags: string[]): string[] {
  if (pendingTags.length === 0) {
    return [];
  }
  return [
    heading,
    "  NOTE: informational — hash-missing set. drizzle's own migrate() applies by",
    "  a DIFFERENT mechanism (a timestamp high-water-mark, not hash-set membership;",
    "  see mt#2936 PR body). The two can diverge when the ledger has anomalies",
    "  (duplicate/orphaned rows, out-of-order applies) — this is not a guaranteed",
    "  preview of exactly what migrate() will do.",
    ...pendingTags.map((tag) => `  - ${tag}.sql`),
  ];
}

/**
 * Validate that journal entry timestamps are monotonically increasing.
 * Drizzle-orm uses these as created_at in __drizzle_migrations and processes
 * migrations by timestamp order. Out-of-order timestamps cause silent skips.
 */
export function validateJournalTimestamps(journal: Journal): void {
  let prev: JournalEntry | undefined;
  for (const curr of journal.entries) {
    if (prev && curr.when <= prev.when) {
      throw new Error(
        `Migration journal timestamps out of order: ` +
          `${prev.tag} (idx=${prev.idx}, when=${prev.when}) >= ` +
          `${curr.tag} (idx=${curr.idx}, when=${curr.when}). ` +
          `Fix the 'when' values in _journal.json to be monotonically increasing.`
      );
    }
    prev = curr;
  }
}

/**
 * Stop while the database is still unchanged when the journal lists a migration
 * whose file is not in the folder, as in a folder that is half copied (mt#5890).
 *
 * drizzle notices this too, but on an empty database only after the bootstrap
 * below has filled it.
 */
export function assertMigrationFilesExist(migrationsFolder: string, journal: Journal): void {
  const missing = journal.entries
    .map((entry) => `${entry.tag}.sql`)
    .filter((file) => !existsSync(join(migrationsFolder, file)));
  if (missing.length === 0) return;
  const which =
    missing.length === 1
      ? `${missing[0]} is listed in ${migrationsFolder} but is not there`
      : `${missing[0]} and ${missing.length - 1} more are listed in ${migrationsFolder} but are not there`;
  throw new Error(
    `Nothing was applied: ${which}.\n\n` +
      `Missing:\n${missing.map((file) => `  - ${file}`).join("\n")}\n\n` +
      `If Minsky is being rebuilt right now, run the command again when that is done. ` +
      `Otherwise the copy is damaged: run \`bun run build\` in the Minsky checkout, or ` +
      `install Minsky again.`
  );
}

/**
 * Assert that the DB migration count matches the journal entry count.
 * A mismatch means drizzle silently skipped one or more migrations.
 */
export function assertMigrationCountMatch(dbCount: number, journalCount: number): void {
  if (dbCount !== journalCount) {
    const skipped = journalCount - dbCount;
    throw new Error(
      `Migration count mismatch: DB has ${dbCount} applied migrations but journal has ${journalCount} entries. ` +
        `${skipped} migration(s) may have been silently skipped by drizzle's high-water-mark behavior. ` +
        `Check that _journal.json timestamps are monotonically increasing.`
    );
  }
}

/**
 * The closing line of an executed migration. A fresh database records the
 * migrations that the bootstrap snapshot covers without running them, so those
 * are counted apart from the ones that ran (mt#3509).
 */
export function formatMigrationSummary(counts: {
  fromSnapshot: number;
  ran: number;
  ms: number;
}): string {
  const ran = `Applied ${counts.ran} migration(s) in ${counts.ms}ms`;
  return counts.fromSnapshot > 0
    ? `${ran}. ${counts.fromSnapshot} more came from the bootstrap snapshot and were not run.`
    : ran;
}

/** Typed result shape for dry-run migration plan */
export interface PostgresMigrationPlan {
  success: boolean;
  backend: string;
  dryRun: boolean;
  connection: string;
  migrationsFolder: string;
  status: {
    schema: string;
    metaTable: string;
  };
  plan: {
    files: string[];
    fileCount: number;
    appliedCount: number;
    pendingCount: number;
    pendingFiles?: string[];
    /** For each pending file: whether a live database takes it without the operator's yes. */
    pendingJudgments?: { file: string; needsApproval: boolean; reasons: StatementFact[] }[];
    /** Files that `--execute` refuses whatever the operator says, each with the reason. */
    refusedFiles?: { file: string; reason: string }[];
    latestHash?: string;
    latestAt?: string;
  };
  printed?: boolean;
  nothingToDo?: boolean;
}

/** Typed result shape for executed migration */
export interface PostgresMigrationResult {
  success: boolean;
  applied: boolean;
  backend: string;
  migrationsFolder: string;
  printed?: boolean;
}

/**
 * Compute Postgres migration status (reused by dry-run and execute paths)
 */
export async function getPostgresMigrationsStatus(
  connectionString: string,
  migrationsFolder: string = resolvePgMigrationsFolder(),
  tlsDir?: string,
  previewTree?: MigrationFile[],
  approvalFreeKinds?: readonly StatementKind[]
): Promise<{
  schemaExists: boolean;
  metaExists: boolean;
  appliedCount: number;
  latestHash?: string;
  latestAt?: string;
  fileCount: number;
  pendingCount: number;
  pendingTags: string[];
  /** Every ledger row, for choosing pending files by date as `--execute` does. */
  ledger: LedgerRow[];
  /** Only the preview checks for existing tree tables beside an empty ledger. */
  requiresReplayApproval?: boolean;
  /** Computed only for a target preview, before the catalog connection closes. */
  judgments?: JudgedMigration[];
  migrationsFolder: string;
  maskedConn: string;
}> {
  const { readdirSync } = await import("fs");

  // Validate journal timestamps before doing anything else
  const journalRaw = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
    encoding: "utf8",
  }) as string;
  const journal: Journal = JSON.parse(journalRaw);
  validateJournalTimestamps(journal);

  const maskedConn = maskConnectionString(connectionString);

  const postgres = (await import("postgres")).default;
  const sql = createPostgresClientWithOptionalTls(
    postgres,
    connectionString,
    { ...directPostgresOptions(), prepare: false, onnotice: logPostgresNotice, max: 5 },
    tlsDirectoryDeps(tlsDir)
  );

  let schemaExists = false;
  let metaExists = false;
  let appliedCount = 0;
  let latestHash: string | undefined;
  let latestAt: string | undefined;
  let appliedHashes = new Set<string>();
  let ledger: LedgerRow[] = [];
  let requiresReplayApproval: boolean | undefined;
  let judgments: JudgedMigration[] | undefined;
  try {
    const sch = await sql<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.schemata WHERE schema_name = 'drizzle'
      ) as exists;
    `;
    schemaExists = Boolean(sch?.[0]?.exists);
    const meta = await sql<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.tables WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'
      ) as exists;
    `;
    metaExists = Boolean(meta?.[0]?.exists);
    if (metaExists) {
      const rows = await sql<{ hash: string | null; created_at: string | null }[]>`
        SELECT hash, created_at::text FROM "drizzle"."__drizzle_migrations" ORDER BY created_at DESC LIMIT 1;
      `;
      latestHash = rows?.[0]?.hash || undefined;
      latestAt = rows?.[0]?.created_at || undefined;
      const cnt = await sql<{ count: string }[]>`
        SELECT COUNT(*)::text as count FROM "drizzle"."__drizzle_migrations";
      `;
      appliedCount = parseInt(cnt?.[0]?.count || "0", 10);
      // Full hash set — the per-migration identity comparison below needs
      // EVERY recorded hash, not just the single `latestHash` row (which
      // cannot detect a specific migration missing from an otherwise
      // larger-than-expected ledger; see mt#2936).
      const hashRows = await sql<{ hash: string | null; created_at: string | null }[]>`
        SELECT hash, created_at::text FROM "drizzle"."__drizzle_migrations";
      `;
      ledger = hashRows.flatMap((r) =>
        r.hash ? [{ hash: r.hash, created_at: r.created_at }] : []
      );
      appliedHashes = new Set(hashRows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
    }
    if (previewTree) {
      requiresReplayApproval = (await inspectMigrationHistory(sql, previewTree, ledger))
        .requiresReplayApproval;
      const { pending } = planMigrations(previewTree, ledger);
      const catalogFirst = !requiresReplayApproval && (await hasCatalogPrecedence(sql));
      judgments = await judgeMigrationFiles(
        previewTree,
        pending,
        requiresReplayApproval ? [] : approvalFreeKinds,
        catalogFirst,
        sql
      );
    }
  } finally {
    // Bounded (mt#4515, PR #3308 R1) — see CLOSE_TIMEOUT_SECONDS.
    await sql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
  }

  let fileCount = 0;
  try {
    fileCount = readdirSync(migrationsFolder)
      .filter((n) => n.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b)).length;
  } catch {
    fileCount = 0;
  }

  // Pending = the set of journal entries whose file hash is NOT present in
  // the ledger — a per-migration identity comparison (mt#2936), NOT
  // `fileCount - appliedCount`. A raw count difference silently reports 0
  // pending whenever the ledger's row count meets or exceeds the local file
  // count for ANY reason unrelated to whether a specific migration was
  // applied, while a genuinely-unapplied migration goes undetected.
  const pendingEntries = resolvePendingMigrations(journal.entries, migrationsFolder, appliedHashes);
  const pendingCount = pendingEntries.length;
  const pendingTags = pendingEntries.map((e) => e.tag);

  return {
    schemaExists,
    metaExists,
    appliedCount,
    latestHash,
    latestAt,
    fileCount,
    pendingCount,
    pendingTags,
    ledger,
    ...(previewTree && { requiresReplayApproval, judgments }),
    migrationsFolder,
    maskedConn,
  };
}

export interface OpsMigrationFinalizeDeps {
  close: () => Promise<void> | void;
  reportApprovalRequired?: (error: unknown) => void;
}

/**
 * Run the Ops migration execute body, await bounded connection teardown, and emit missing-approval
 * evidence only if the original error survives cleanup without being supplanted by a close failure.
 */
export async function runWithOpsMigrationFinalize<T>(
  run: () => Promise<T>,
  deps: OpsMigrationFinalizeDeps
): Promise<T> {
  let survivingError: unknown;
  let hasError = false;
  let result!: T;
  try {
    result = await run();
  } catch (error) {
    survivingError = error;
    hasError = true;
  } finally {
    await deps.close();
  }
  if (hasError) {
    if (deps.reportApprovalRequired) {
      try {
        deps.reportApprovalRequired(survivingError);
      } catch {
        // intentional-swallow: delivery failure must never mask the migration refusal
      }
    }
    throw survivingError;
  }
  return result;
}

/**
 * Run PostgreSQL schema migrations (dry-run or execute)
 *
 * `tlsDir` holds the client certificate of a login other than the process's own.
 */
export async function runPostgresSchemaMigrations(
  connectionString: string,
  options: {
    dryRun: boolean;
    migrationsFolder?: string;
    tlsDir?: string;
    /** For tests of another rule than the one in force. Production never passes it. */
    approvalFreeKinds?: readonly StatementKind[];
  }
): Promise<PostgresMigrationPlan | PostgresMigrationResult> {
  const { dryRun, migrationsFolder = resolvePgMigrationsFolder(), tlsDir } = options;
  const backend = "postgres";

  if (dryRun) {
    // Build preview plan
    const tree = readMigrationTree(migrationsFolder);
    const status = await getPostgresMigrationsStatus(
      connectionString,
      migrationsFolder,
      tlsDir,
      tree,
      options.approvalFreeKinds
    );
    const maskedConn = status.maskedConn;
    let fileNames: string[] = [];
    try {
      const { readdirSync } = await import("fs");
      fileNames = readdirSync(migrationsFolder)
        .filter((n) => n.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      // ignore
    }

    const plan: PostgresMigrationPlan = {
      success: true,
      backend,
      dryRun: true,
      connection: maskedConn,
      migrationsFolder,
      status: {
        schema: status.schemaExists ? "present" : "missing",
        metaTable: status.metaExists ? "present" : "missing",
      },
      plan: {
        files: fileNames,
        fileCount: fileNames.length,
        appliedCount: status.appliedCount,
        pendingCount: status.pendingCount,
        pendingFiles: status.pendingTags.map((tag) => `${tag}.sql`),
        latestHash: status.latestHash,
        latestAt: status.latestAt,
      },
    };

    // The same judgment that --execute makes (mt#6081).
    // Chosen as --execute chooses: by date against the newest ledger row.
    const ledgerPlan = planMigrations(tree, status.ledger);
    const judged = status.judgments;
    if (!judged) throw new Error("Missing target migration judgments");
    const refused = [
      ...ledgerPlan.skipped.map((file) => ({
        file: `${file.tag}.sql`,
        reason: "is dated before the newest applied migration, so it would be passed over",
      })),
      ...ledgerPlan.edited.map((file) => ({
        file: `${file.tag}.sql`,
        reason: "was applied with other contents than the file has now",
      })),
    ];
    plan.plan.refusedFiles = refused;
    plan.plan.pendingJudgments = judged.map(({ file, judgment }) => ({
      file: `${file.tag}.sql`,
      ...judgment,
    }));

    {
      plan.printed = true;
    }

    {
      // Mark plan metadata
      plan.nothingToDo = status.pendingCount === 0;

      log.cli("=== Persistence Schema Migration (postgres) — DRY RUN ===");
      log.cli("");
      log.cli(`Database: ${maskedConn}`);
      log.cli(`Migrations: ${migrationsFolder}`);
      log.cli("");
      log.cli(
        `Status: schema=${status.schemaExists ? "present" : "missing"}, metaTable=${
          status.metaExists ? "present" : "missing"
        }`
      );
      if (status.metaExists) {
        log.cli(
          `Meta: applied=${status.appliedCount}${
            status.latestHash ? `, latest=${status.latestHash}` : ""
          }${status.latestAt ? `, last_at=${status.latestAt}` : ""}`
        );
      }
      log.cli(
        `Plan: ${fileNames.length} file(s), ${status.appliedCount} applied, ` +
          `${status.pendingCount} pending`
      );
      log.cli("");
      if (status.requiresReplayApproval) {
        log.cli(
          "The ledger is empty and a new installation could not be confirmed. Check the history before replaying any file."
        );
      } else if (!status.metaExists || status.appliedCount === 0) {
        // Fresh-DB preview (mt#2439): the execute path bootstraps from the
        // snapshot instead of replaying the tree (empty 0000 baseline). The
        // gate mirrors the execute path exactly — absent meta table OR an
        // empty ledger (left behind by a prior failed replay) both bootstrap.
        const { loadBootstrapSnapshot } = await import("./postgres-bootstrap");
        const snapshot = loadBootstrapSnapshot(migrationsFolder);
        if (snapshot) {
          log.cli(
            `Fresh database: --execute will bootstrap from the full-schema snapshot ` +
              `(through ${snapshot.meta.throughTag}), then apply newer migrations incrementally.`
          );
        }
      }
      if (status.pendingCount > 0) {
        for (const line of formatPendingMigrationsListing(
          "Pending migration(s):",
          status.pendingTags
        )) {
          log.cli(line);
        }
        log.cli("");
        if (refused.length > 0) {
          log.cli("--execute will refuse, on any database:");
          for (const { file, reason } of refused) log.cli(`  - ${file} ${reason}`);
          log.cli("");
        }
        log.cli("On a live database:");
        for (const line of formatJudgedMigrations(judged)) log.cli(line);
        const needing = judged.filter((entry) => entry.judgment.needsApproval);
        if (needing.length > 0) {
          log.cli("");
          for (const line of formatHowToApprove(
            needing.map((entry) => entry.file),
            MINSKY_MIGRATIONS.applyCommand
          )) {
            log.cli(line);
          }
        }
        log.cli("");
        log.cli("(use --execute to apply)");
      } else {
        log.cli("✅ No pending migrations.");
      }
      log.cli("");
    }

    return plan;
  }

  // Execute mode
  const postgres = (await import("postgres")).default;
  const { readdirSync } = await import("fs");

  const sql = createPostgresClientWithOptionalTls(
    postgres,
    connectionString,
    { prepare: false, onnotice: logPostgresNotice, max: 10 },
    tlsDirectoryDeps(tlsDir)
  );
  return runWithOpsMigrationFinalize(
    async () => {
      const masked = (() => {
        try {
          const u = new URL(connectionString);
          return `${u.host}${u.pathname}`;
        } catch {
          return "<connection>";
        }
      })();

      // Read and validate journal timestamps before executing
      const journalRawExec = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
        encoding: "utf8",
      }) as string;
      const journal: Journal = JSON.parse(journalRawExec);
      validateJournalTimestamps(journal);
      assertMigrationFilesExist(migrationsFolder, journal);

      const files = (() => {
        try {
          return readdirSync(migrationsFolder)
            .filter((n) => n.endsWith(".sql"))
            .sort((a, b) => a.localeCompare(b));
        } catch {
          return [] as string[];
        }
      })();

      // Pre-check applied vs files
      let appliedCount = 0;
      let latestHash: string | undefined;
      let latestAt: string | undefined;
      let schemaExists = false;
      let metaExists = false;
      let appliedHashes = new Set<string>();
      try {
        const sch = await sql<{ exists: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM information_schema.schemata WHERE schema_name = 'drizzle'
          ) as exists;
        `;
        schemaExists = Boolean(sch?.[0]?.exists);
        const meta = await sql<{ exists: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM information_schema.tables WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'
          ) as exists;
        `;
        metaExists = Boolean(meta?.[0]?.exists);
        if (metaExists) {
          const cnt = await sql<{ count: string }[]>`
            SELECT COUNT(*)::text as count FROM "drizzle"."__drizzle_migrations";
          `;
          appliedCount = parseInt(cnt?.[0]?.count || "0", 10);
          const rows = await sql<{ hash: string | null; created_at: string | null }[]>`
            SELECT hash, created_at::text
            FROM "drizzle"."__drizzle_migrations"
            ORDER BY created_at DESC LIMIT 1;
          `;
          latestHash = rows?.[0]?.hash || undefined;
          latestAt = rows?.[0]?.created_at || undefined;
          const hashRows = await sql<{ hash: string | null }[]>`
            SELECT hash FROM "drizzle"."__drizzle_migrations";
          `;
          appliedHashes = new Set(
            hashRows.map((r) => r.hash).filter((h): h is string => Boolean(h))
          );
        }
      } catch {
        // best-effort pre-checks
      }

      // Pending = per-migration hash set difference (mt#2936), not a raw count
      // subtraction — see getPostgresMigrationsStatus above for the full
      // rationale. Reused below both for the CLI summary and for the
      // "Running migrations (in order)" listing right before `migrate()`.
      const pendingEntries = resolvePendingMigrations(
        journal.entries,
        migrationsFolder,
        appliedHashes
      );

      // ── pgvector preflight (mt#5016) ────────────────────────────────────────
      // Runs BEFORE anything is printed as "Executing", and before the bootstrap
      // branch below, because BOTH downstream paths need it and both fail badly
      // without it: the bootstrap snapshot dies on its own first statement with a
      // raw `0A000`, and the numbered-migration replay dies later at `0005`'s
      // `vector(1536)` column with a `type "vector" does not exist` that names
      // neither the extension nor a remedy. Throws only when the server has
      // explicitly said it cannot load pgvector; an unreadable probe proceeds.
      await assertPgvectorAvailableForMigration(sql);

      {
        log.cli("=== Persistence Schema Migration (postgres) ===");
        log.cli("");
        log.cli(`Database: ${masked}`);
        log.cli(`Migrations: ${migrationsFolder}`);
        log.cli("");
        log.cli(
          `Status: schema=${schemaExists ? "present" : "missing"}, metaTable=${
            metaExists ? "present" : "missing"
          }`
        );
        if (metaExists) {
          log.cli(
            `Meta: applied=${appliedCount}${
              latestHash ? `, latest=${latestHash}` : ""
            }${latestAt ? `, last_at=${latestAt}` : ""}`
          );
        }
        log.cli(
          `Plan: ${files.length} file(s), ${appliedCount} applied, ${pendingEntries.length} pending`
        );
        // Show file list once below right before execution
        log.cli("");
        log.cli(`Executing...`);
        log.cli("");
      }

      // Before the bootstrap below, which already changes the database and whose
      // snapshot can include a branch's own migration.
      try {
        await refuseUnmergedMigrationsOnLiveDatabase(
          sql,
          migrationsFolder,
          pendingEntries,
          masked,
          (line) => log.cliError(line)
        );
      } catch (error) {
        // The CLI error handler shows the first line only, so print all of it here.
        log.cli(getErrorMessage(error));
        log.cli("");
        throw error;
      }

      // ── Fresh-DB bootstrap (mt#2439) ────────────────────────────────────────
      // The migration tree starts at an empty baseline (0000) that assumes the
      // pre-baseline schema already exists, so a truly empty database cannot be
      // bootstrapped by replaying the tree. When the drizzle ledger is absent OR
      // empty (drizzle creates the ledger table outside its apply transaction,
      // so a previously failed replay leaves an empty ledger), apply the
      // committed full-schema snapshot and stamp the covered journal entries as
      // applied; migrate() below then applies only entries NEWER than the
      // snapshot. Non-empty (already-migrated) databases never enter this branch.
      let fromSnapshot = 0;
      if (!metaExists || appliedCount === 0) {
        const { bootstrapFreshPostgres } = await import("./postgres-bootstrap");
        const bootstrap = await bootstrapFreshPostgres(sql, migrationsFolder, journal);
        if (bootstrap) {
          appliedCount = bootstrap.stampedCount;
          fromSnapshot = bootstrap.stampedCount;
          log.cli(
            `Bootstrapped fresh database through ${bootstrap.throughTag} ` +
              `(${bootstrap.statementCount} statement(s), ${bootstrap.stampedCount} journal ` +
              `entrie(s) stamped). ${Math.max(
                journal.entries.length - bootstrap.stampedCount,
                0
              )} newer migration(s) pending.`
          );
          log.cli("");
        }
        // bootstrap === null → no snapshot artifact (older bundle); fall through
        // to the plain migrate path, which preserves pre-mt#2439 behavior.
      }

      const start = Date.now();
      if (files.length > 0 && pendingEntries.length > 0) {
        for (const line of formatPendingMigrationsListing(
          "Running migrations (in order):",
          pendingEntries.map((e) => e.tag)
        )) {
          log.cli(line);
        }
        log.cli("");
      }
      // Lock, limits, the operator's yes and the comparison afterwards: guarded-migrate.ts.
      try {
        const result = await applyMigrationsGuarded(sql, {
          migrationsFolder,
          tree: MINSKY_MIGRATIONS,
          target: masked,
          say: (line) => log.cli(line),
          freshAtStart: fromSnapshot > 0,
          approvalFreeKinds: options.approvalFreeKinds,
        });
        log.cli(
          formatMigrationSummary({
            fromSnapshot,
            ran: result.applied.length,
            ms: Date.now() - start,
          })
        );
      } catch (error) {
        // The CLI error handler shows the first line only, so print all of it here.
        if (error instanceof MigrationRefusedError) {
          log.cli(error.message);
          log.cli("");
        }
        throw error;
      }

      const appliedPg: PostgresMigrationResult = {
        success: true,
        applied: true,
        backend,
        migrationsFolder,
      };
      {
        appliedPg.printed = true;
      }
      return appliedPg;
    },
    {
      // Bounded (mt#4515, PR #3308 R1) — see CLOSE_TIMEOUT_SECONDS.
      close: () => sql.end({ timeout: CLOSE_TIMEOUT_SECONDS }),
      reportApprovalRequired: (error) => {
        reportOpsMigrationApprovalRequired(error, {
          dryRun,
          tlsDir,
          env: process.env,
          argv: process.argv,
        });
      },
    }
  );
}

/**
 * Run Postgres schema migrations for an explicit connection string
 * (used during data migrations to prep target DB)
 */
export async function runPostgresSchemaMigrationsForBackend(
  connectionString: string,
  /** The configured persistence source; the verified-TLS opt-in applies only to it. */
  sourceConnectionString?: string
): Promise<void> {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const { migrate } = await import("drizzle-orm/postgres-js/migrator");
  const postgres = (await import("postgres")).default;
  const { readFileSync } = await import("fs");
  const sql = createPostgresClientForTarget(postgres, connectionString, sourceConnectionString, {
    prepare: false,
    onnotice: logPostgresNotice,
    max: 10,
  });
  try {
    const migrationsFolder = resolvePgMigrationsFolder();

    // Fresh-DB bootstrap (mt#2439) — same gate as runPostgresSchemaMigrations:
    // a database with an absent-or-empty drizzle ledger cannot replay the tree
    // (empty 0000 baseline); bootstrap from the snapshot first, then migrate()
    // applies only newer entries.
    const { bootstrapFreshPostgres, isMigrationLedgerEmpty } = await import("./postgres-bootstrap");
    if (await isMigrationLedgerEmpty(sql)) {
      const journalRaw = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
        encoding: "utf8",
      }) as string;
      await bootstrapFreshPostgres(sql, migrationsFolder, JSON.parse(journalRaw) as Journal);
    }

    const db = drizzle(sql, { logger: false });
    await migrate(db, { migrationsFolder });
  } finally {
    // Bounded (mt#4515, PR #3308 R1) — see CLOSE_TIMEOUT_SECONDS.
    await sql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
  }
}
