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
import { logPostgresNotice } from "./postgres-notice-handler";
import { maskConnectionString } from "./connection-string";
import { createPostgresClientForTarget, createPostgresClientWithOptionalTls } from "./postgres-tls";
import { assertPgvectorAvailableForMigration } from "./pgvector-preflight";
// mt#4515: the drain budget for every teardown. These `end()` calls sit in
// `finally` blocks on the migration path, which runs at boot under auto-migrate
// and in the deploy-keyed runner — an unbounded one there stalls startup rather
// than merely leaking, since nothing downstream of the `finally` executes.
import { CLOSE_TIMEOUT_SECONDS } from "./providers/postgres-provider";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";

/**
 * Where migration SQL lives in the repository, relative to the repo root.
 *
 * POSIX separators: this is used both as a path segment and as a `git <tree>:<path>`
 * tree-ish, and git tree paths require forward slashes on every platform.
 *
 * Single definition on purpose (PR #2378 R1). It is consumed by BOTH
 * `resolvePgMigrationsFolder`'s cwd-relative fallback and the unmerged-migration
 * guard's origin/main lookup; two copies could drift apart, and the guard
 * failing to find a file the resolver happily loaded is exactly the class of bug
 * mt#3296 fixes.
 */
const CANONICAL_MIGRATIONS_SOURCE_DIR = "packages/domain/src/storage/migrations/pg";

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
    join(process.cwd(), CANONICAL_MIGRATIONS_SOURCE_DIR),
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

/**
 * Override env-var name for the unmerged-migration guard.
 * Exported so the guard, tests, and documentation cannot drift.
 * Registered in HOOK_ONLY_ENV_VARS (packages/domain/src/configuration/sources/environment.ts).
 */
export const UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV = "MINSKY_SKIP_UNMERGED_MIGRATION_CHECK";

/**
 * Classify whether a Postgres connection string targets a shared production
 * database. The classifier is intentionally conservative: any connection whose
 * host is NOT a known local/test pattern is treated as a shared remote DB.
 *
 * **Assumption (documented per spec):**  the only "local" Postgres hosts are
 * `localhost`, `127.0.0.1`, and Docker/testcontainer aliases
 * (`host.docker.internal`, `postgres`, `db`). Everything else — Supabase
 * pooler hosts (*.pooler.supabase.com), direct Supabase hosts (*.supabase.co),
 * Neon hosts (*.neon.tech), AWS RDS hosts (*.amazonaws.com), and any other
 * remote hostname — is classified as prod.
 *
 * The conservative choice (remote ⇒ prod) is intentional: applying an
 * unmerged migration to ANY remote Postgres is dangerous because you can't
 * easily undo it if the migration is later abandoned.
 */
export function isProdPostgresConnection(connectionString: string): boolean {
  let host: string;
  try {
    const url = new URL(connectionString);
    host = url.hostname.toLowerCase();
  } catch {
    // Unparseable connection string — treat as prod (fail-closed)
    return true;
  }

  // Known local/test hostnames — NOT prod.
  // IPv6 loopback is matched in BOTH bracketed and unbracketed forms: Bun's
  // `URL.hostname` keeps the brackets (`[::1]`) while Node's WHATWG URL strips
  // them (`::1`). Matching both makes the classifier runtime-agnostic.
  const localPatterns: Array<string | RegExp> = [
    "localhost",
    "127.0.0.1",
    "[::1]", // IPv6 loopback (Bun's URL.hostname form)
    "::1", // IPv6 loopback (Node's URL.hostname form)
    "host.docker.internal",
    // Common Docker service aliases used in docker-compose and testcontainers
    "postgres",
    "db",
    "database",
  ];

  for (const pattern of localPatterns) {
    if (typeof pattern === "string" ? host === pattern : pattern.test(host)) {
      return false;
    }
  }

  return true;
}

/**
 * Result of the unmerged-migration check.
 */
export interface UnmergedMigrationCheckResult {
  /** Whether any pending migration is absent from origin/main */
  blocked: boolean;
  /** Tags of migrations that are pending but NOT on origin/main */
  unmergedTags: string[];
  /**
   * Set when the check could NOT be performed (e.g. `origin/main` does not
   * resolve locally — no remote, different remote name, or not fetched). When
   * present, the guard FAILS OPEN: it does not block, but the operator is warned
   * so an infra/setup issue is never silently conflated with a true unmerged
   * migration. Distinguishing this from per-file absence is the mt#2277 review fix.
   */
  skippedReason?: string;
  /**
   * Repo-relative paths the guard looked for on `origin/main`, per unmerged tag
   * (mt#3296). Surfaced so a block names what was actually checked: the previous
   * message asserted a migration was "NOT present on origin/main" without
   * saying at which path, which is what made a false positive take a hand-run
   * `git cat-file` to diagnose.
   */
  checkedPaths?: Record<string, string[]>;
}

/**
 * Injectable `execFile`-as-promise seam (mt#3622). `promisify(execFile)`
 * resolves to `{ stdout, stderr }` in normal runtime (`execFile` carries the
 * custom-promisify symbol) — the real default below preserves that shape, and
 * an injected fake is expected to match it too.
 */
export type ExecFileAsync = (
  command: string,
  args: string[],
  options: { cwd: string }
) => Promise<{ stdout: string; stderr: string }>;

export interface CheckUnmergedMigrationsDeps {
  execFileAsync: ExecFileAsync;
}

async function getDefaultExecFileAsync(): Promise<ExecFileAsync> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileP = promisify(execFile);
  // Force `encoding: "utf8"` explicitly rather than relying on the default.
  // `ExecFileAsync`'s contract is `{ stdout: string; stderr: string }`; Node's
  // documented default encoding for `execFile` IS 'utf8' (not Buffer) and this
  // is also what's observed on Bun's `child_process` shim, but pinning it here
  // removes any ambiguity across runtimes rather than depending on an
  // unstated default. The cast remains for the same overload-shape reason as
  // before — `promisify(execFile)`'s inferred type doesn't structurally
  // collapse to this file's narrower `ExecFileAsync` signature.
  return ((cmd, args, opts) =>
    execFileP(cmd, args, { ...opts, encoding: "utf8" })) as ExecFileAsync;
}

/**
 * For each pending migration file (journal entries beyond `appliedCount`),
 * verify that the file is present on `origin/main` via
 * `git cat-file -e origin/main:<path>`. Returns `blocked: true` if any
 * pending migration is absent from origin/main.
 *
 * @param migrationsFolder  Absolute or CWD-relative path to the migrations folder
 * @param journalEntries    All journal entries (in order)
 * @param appliedCount      Number already applied in the DB (may be 0 on fresh DB)
 * @param cwd               Working directory for git commands (default: process.cwd())
 * @param deps              Injectable `execFileAsync` (default: real `child_process.execFile`,
 *   promisified). Tests inject a fake directly instead of `spyOn`-patching the
 *   `child_process` module namespace object.
 */
export async function checkUnmergedMigrations(
  migrationsFolder: string,
  journalEntries: JournalEntry[],
  appliedCount: number,
  cwd: string = process.cwd(),
  deps?: Partial<CheckUnmergedMigrationsDeps>
): Promise<UnmergedMigrationCheckResult> {
  const execFileAsync = deps?.execFileAsync ?? (await getDefaultExecFileAsync());

  const pendingEntries = journalEntries.slice(appliedCount);
  if (pendingEntries.length === 0) {
    return { blocked: false, unmergedTags: [] };
  }

  // Verify origin/main resolves locally BEFORE interpreting per-file absence.
  // Without this, a missing/unfetched/differently-named remote makes every
  // `git cat-file` fail and falsely blocks (mt#2277 review). If the ref can't be
  // resolved, fail OPEN with a reason so the operator sees it's an infra issue,
  // not a real unmerged migration.
  try {
    await execFileAsync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], { cwd });
  } catch {
    return {
      blocked: false,
      unmergedTags: [],
      skippedReason:
        "`origin/main` does not resolve locally (no remote, different remote/branch name, " +
        "or not fetched). Run `git fetch origin main` to enable the unmerged-migration guard.",
    };
  }

  // Resolve the repository root so migration paths are computed relative to it,
  // NOT to `cwd` (mt#2278). `git <tree>:<path>` interprets <path> relative to the
  // repo top-level; if the CLI is invoked from a subdirectory, a cwd-relative path
  // (with `../` segments) would not resolve and a merged migration would be
  // falsely reported absent → false block. Fail OPEN if the root can't be found.
  const { resolve, relative, sep } = await import("path");
  let repoRoot: string;
  try {
    const top = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd });
    repoRoot = top.stdout.trim();
  } catch {
    return {
      blocked: false,
      unmergedTags: [],
      skippedReason:
        "could not determine the git repository root (`git rev-parse --show-toplevel` failed); " +
        "skipping the unmerged-migration guard.",
    };
  }

  const unmergedTags: string[] = [];
  const checkedPaths: Record<string, string[]> = {};

  /** True when `<repoRelPath>` exists in the `origin/main` tree. */
  const existsOnOriginMain = async (repoRelPath: string): Promise<boolean> => {
    try {
      // `git cat-file -e origin/main:<path>` exits 0 if the object exists,
      // non-zero if it doesn't (file not on origin/main)
      await execFileAsync("git", ["cat-file", "-e", `origin/main:${repoRelPath}`], { cwd });
      return true;
    } catch {
      return false;
    }
  };

  for (const entry of pendingEntries) {
    const sqlFileName = `${entry.tag}.sql`;
    // Absolute path of the migration file. `resolve` honours an absolute
    // `migrationsFolder` and otherwise resolves a relative one against `cwd`.
    const absSqlPath = resolve(cwd, migrationsFolder, sqlFileName);
    // Path relative to the REPO ROOT — what `git <tree>:<path>` expects. This is
    // correct regardless of the directory the CLI was invoked from. Normalize to
    // POSIX separators: git tree-ish paths require forward slashes, but
    // `path.relative` yields backslashes on Windows (mt#2278 review). The path is
    // derived from a controlled migration filename under the repo root, so it has
    // no `..` segments, no leading `-`, and no `:` — safe to interpolate.
    const repoRelPath = relative(repoRoot, absSqlPath).split(sep).join("/");

    // Look for the migration where it was resolved from AND at its canonical
    // source location (mt#3296). Both, not just the latter, because a migration
    // applied from the source tree must still be checked at the path it was
    // actually read from — narrowing to the canonical path alone would stop
    // verifying the file in front of us.
    //
    // Checking both cannot weaken the guard: a genuinely unmerged migration is
    // absent from origin/main at EVERY path, so it still blocks. What it fixes
    // is the case where the file is merged but was resolved from a build-output
    // copy that is gitignored by design.
    const canonicalRelPath = `${CANONICAL_MIGRATIONS_SOURCE_DIR}/${sqlFileName}`;
    const candidates =
      repoRelPath === canonicalRelPath ? [repoRelPath] : [repoRelPath, canonicalRelPath];

    let present = false;
    for (const candidate of candidates) {
      if (await existsOnOriginMain(candidate)) {
        present = true;
        break;
      }
    }

    if (!present) {
      unmergedTags.push(entry.tag);
      checkedPaths[entry.tag] = candidates;
    }
  }

  return {
    blocked: unmergedTags.length > 0,
    unmergedTags,
    ...(Object.keys(checkedPaths).length > 0 ? { checkedPaths } : {}),
  };
}

/**
 * Build the operator-facing message for a blocked apply.
 *
 * Extracted so the message itself is testable (PR #2378 R1): it was previously
 * inline in `runPgMigrate`, which needs a live connection, so nothing asserted
 * that the searched paths actually reach the operator — only that the check
 * returned them. The whole point of mt#3296's message change is what the person
 * reading the failure sees, so that is what the test should pin.
 *
 * @param check   A blocked result from {@link checkUnmergedMigrations}
 * @param masked  The connection string with credentials already redacted
 */
export function formatUnmergedMigrationBlockMessage(
  check: UnmergedMigrationCheckResult,
  masked: string
): string {
  // Name the paths actually searched. The previous message asserted absence
  // without saying where it looked, so diagnosing a false positive meant
  // hand-running `git cat-file` to discover the guard had checked a gitignored
  // build-output path.
  const tagList = check.unmergedTags
    .map((tag) => {
      const paths = check.checkedPaths?.[tag] ?? [];
      const where = paths.map((p) => `\n      looked at: ${p}`).join("");
      return `  - ${tag}.sql${where}`;
    })
    .join("\n");

  return (
    `\n🚫 Unmerged-migration guard blocked apply to shared production DB (${masked})\n\n` +
    `The following pending migration(s) are NOT present on origin/main:\n` +
    `${tagList}\n\n` +
    `Merge the originating branch to main FIRST, then re-run:\n` +
    `  minsky persistence migrate --execute\n\n` +
    `Break-glass override (use only when the migration IS intentionally\n` +
    `applied ahead of merge — will be audit-logged):\n` +
    `  ${UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV}=1 minsky persistence migrate --execute`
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
export async function getPostgresMigrationsStatus(connectionString: string): Promise<{
  schemaExists: boolean;
  metaExists: boolean;
  appliedCount: number;
  latestHash?: string;
  latestAt?: string;
  fileCount: number;
  pendingCount: number;
  pendingTags: string[];
  migrationsFolder: string;
  maskedConn: string;
}> {
  const migrationsFolder = resolvePgMigrationsFolder();
  const { readdirSync } = await import("fs");

  // Validate journal timestamps before doing anything else
  const journalRaw = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
    encoding: "utf8",
  }) as string;
  const journal: Journal = JSON.parse(journalRaw);
  validateJournalTimestamps(journal);

  const maskedConn = maskConnectionString(connectionString);

  const postgres = (await import("postgres")).default;
  const sql = createPostgresClientWithOptionalTls(postgres, connectionString, {
    prepare: false,
    onnotice: logPostgresNotice,
    max: 5,
  });

  let schemaExists = false;
  let metaExists = false;
  let appliedCount = 0;
  let latestHash: string | undefined;
  let latestAt: string | undefined;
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
      const hashRows = await sql<{ hash: string | null }[]>`
        SELECT hash FROM "drizzle"."__drizzle_migrations";
      `;
      appliedHashes = new Set(hashRows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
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
    migrationsFolder,
    maskedConn,
  };
}

/**
 * Run PostgreSQL schema migrations (dry-run or execute)
 */
export async function runPostgresSchemaMigrations(
  connectionString: string,
  options: { dryRun: boolean }
): Promise<PostgresMigrationPlan | PostgresMigrationResult> {
  const { dryRun } = options;
  const backend = "postgres";

  if (dryRun) {
    // Build preview plan
    const status = await getPostgresMigrationsStatus(connectionString);
    const maskedConn = status.maskedConn;
    const migrationsFolder = status.migrationsFolder;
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
      if (!status.metaExists || status.appliedCount === 0) {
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
        log.cli("(use --execute to apply)");
      } else {
        log.cli("✅ No pending migrations.");
      }
      log.cli("");
    }

    return plan;
  }

  // Execute mode
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const { migrate } = await import("drizzle-orm/postgres-js/migrator");
  const postgres = (await import("postgres")).default;
  const { readdirSync } = await import("fs");

  const sql = createPostgresClientWithOptionalTls(postgres, connectionString, {
    prepare: false,
    onnotice: logPostgresNotice,
    max: 10,
  });
  try {
    const db = drizzle(sql, { logger: true });

    const masked = (() => {
      try {
        const u = new URL(connectionString);
        return `${u.host}${u.pathname}`;
      } catch {
        return "<connection>";
      }
    })();

    const migrationsFolder = resolvePgMigrationsFolder();

    // Read and validate journal timestamps before executing
    const journalRawExec = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
      encoding: "utf8",
    }) as string;
    const journal: Journal = JSON.parse(journalRawExec);
    validateJournalTimestamps(journal);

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
        appliedHashes = new Set(hashRows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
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

    // ── Fresh-DB bootstrap (mt#2439) ────────────────────────────────────────
    // The migration tree starts at an empty baseline (0000) that assumes the
    // pre-baseline schema already exists, so a truly empty database cannot be
    // bootstrapped by replaying the tree. When the drizzle ledger is absent OR
    // empty (drizzle creates the ledger table outside its apply transaction,
    // so a previously failed replay leaves an empty ledger), apply the
    // committed full-schema snapshot and stamp the covered journal entries as
    // applied; migrate() below then applies only entries NEWER than the
    // snapshot. Non-empty (already-migrated) databases never enter this branch.
    if (!metaExists || appliedCount === 0) {
      const { bootstrapFreshPostgres } = await import("./postgres-bootstrap");
      const bootstrap = await bootstrapFreshPostgres(sql, migrationsFolder, journal);
      if (bootstrap) {
        appliedCount = bootstrap.stampedCount;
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

    // ── Unmerged-migration guard (mt#2277) ─────────────────────────────────
    // When targeting a shared production database, refuse to apply any pending
    // migration whose .sql file is not committed AND present on origin/main.
    // This prevents the mt#2229 class: applying a feature-branch-only migration
    // to prod, then closing the branch without merging, leaving the DB and the
    // repo in a diverged state.
    if (isProdPostgresConnection(connectionString)) {
      const override = process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV];
      const isOverrideActive = isTruthyEnvValue(override);

      if (isOverrideActive) {
        log.cli(
          `[unmerged-migration-guard] override active (${UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV}=${override}) — ` +
            `skipping origin/main presence check. Applied to: ${masked} at ${new Date().toISOString()}`
        );
      } else {
        const check = await checkUnmergedMigrations(
          migrationsFolder,
          journal.entries,
          appliedCount,
          process.cwd(),
          undefined // deps: production always uses the real execFileAsync default; the
          // seam is threaded through here explicitly so this call site names the
          // parameter rather than silently relying on the function's own default.
        );
        if (check.skippedReason) {
          // Fail-open: the guard could not run (origin/main unresolvable). Warn
          // loudly so an infra issue is never silently treated as "all merged".
          log.cli(
            `[unmerged-migration-guard] could not verify against origin/main — ` +
              `${check.skippedReason} Proceeding WITHOUT the guard.`
          );
        }
        if (check.blocked) {
          throw new Error(formatUnmergedMigrationBlockMessage(check, masked));
        }
      }
    }
    // ── end unmerged-migration guard ────────────────────────────────────────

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
    await migrate(db, { migrationsFolder });
    {
      const ms = Date.now() - start;
      // Post-flight: verify that DB count matches journal entries (catches silent skips)
      const cnt2 = await sql<{ count: string }[]>`
        SELECT COUNT(*)::text as count FROM "drizzle"."__drizzle_migrations";
      `;
      const applied2 = parseInt(cnt2?.[0]?.count || "0", 10);
      assertMigrationCountMatch(applied2, journal.entries.length);
      log.cli(`Applied ${Math.max(applied2 - appliedCount, 0)} migration(s) in ${ms}ms`);
    }
  } finally {
    // Bounded (mt#4515, PR #3308 R1) — see CLOSE_TIMEOUT_SECONDS.
    await sql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
  }

  const appliedPg: PostgresMigrationResult = {
    success: true,
    applied: true,
    backend,
    migrationsFolder: resolvePgMigrationsFolder(),
  };
  {
    appliedPg.printed = true;
  }
  return appliedPg;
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
