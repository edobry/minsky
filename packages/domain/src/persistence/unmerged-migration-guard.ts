/**
 * Refuses to apply a migration that is not on `origin/main` to a live database.
 *
 * Otherwise a branch can change the live schema and then be closed without merging,
 * which leaves the database and the repository apart (mt#2229, mt#2277). Three callers
 * use it before their first change: `persistence migrate --execute`, Minsky with
 * `MINSKY_AUTO_MIGRATE`, and the Reviewer (mt#5911). What counts as live is decided in
 * `live-database.ts`.
 *
 * Kept apart from the migrate command, because the Reviewer imports it and must not
 * load the persistence providers for it.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { log } from "@minsky/shared/logger";
import {
  THROWAWAY_CLUSTER_NAME,
  whyDatabaseIsLive,
  type ServerSettingsClient,
} from "./live-database";
import type { Journal, JournalEntry } from "./postgres-migration-operations";

/** A set of migrations with a ledger of its own. */
export interface MigrationTree {
  /**
   * Where its files live, relative to the repository root. Forward slashes on every
   * platform: git needs them in `<tree>:<path>`.
   */
  sourceDir: string;
  /** Its ledger table in the `drizzle` schema. */
  ledgerTable: string;
  /** The command that applies it, named in the refusal. */
  applyCommand: string;
}

/** Minsky's own migrations. */
export const MINSKY_MIGRATIONS: MigrationTree = {
  sourceDir: "packages/domain/src/storage/migrations/pg",
  ledgerTable: "__drizzle_migrations",
  applyCommand: "minsky persistence migrate --execute",
};

/**
 * Override env-var name for the unmerged-migration guard.
 * Exported so the guard, tests, and documentation cannot drift.
 * Registered in HOOK_ONLY_ENV_VARS (packages/domain/src/configuration/sources/environment.ts).
 */
export const UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV = "MINSKY_SKIP_UNMERGED_MIGRATION_CHECK";

/**
 * Result of the unmerged-migration check.
 */
export interface UnmergedMigrationCheckResult {
  /** Whether any pending migration is absent from origin/main */
  blocked: boolean;
  /** Tags of migrations that are pending but NOT on origin/main */
  unmergedTags: string[];
  /**
   * Set when the check could NOT be performed: the migrations belong to no
   * Minsky checkout (an installed copy), or `origin/main` does not resolve in it
   * (no remote, different remote name, or not fetched). When present, the guard
   * FAILS OPEN: it does not block, but the operator is warned so an infra/setup
   * issue is never silently conflated with a true unmerged migration.
   * Distinguishing this from per-file absence is the mt#2277 review fix.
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
 * Find the Minsky checkout to compare migrations with: the first of `dirs` that
 * lies in one and can resolve `origin/main`.
 *
 * Any other repository is passed over. An installed Minsky often runs inside its
 * user's own project, where none of its migrations are on `origin/main`.
 */
async function findMinskyCheckout(
  dirs: string[],
  sourceDir: string,
  execFileAsync: ExecFileAsync
): Promise<{ dir: string; root: string } | { skippedReason: string }> {
  let skippedReason =
    "they belong to no Minsky source checkout, so there is no `origin/main` to compare with. " +
    "This is normal for an installed copy of Minsky.";
  for (const dir of dirs) {
    let root: string;
    try {
      const top = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: dir });
      root = top.stdout.trim();
      const source = `HEAD:${sourceDir}`;
      await execFileAsync("git", ["cat-file", "-e", source], { cwd: dir });
    } catch {
      // intentional-swallow: `dir` is not in a Minsky checkout, so try the next one.
      continue;
    }
    try {
      await execFileAsync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], { cwd: dir });
      return { dir, root };
    } catch {
      // intentional-swallow: reported to the operator through `skippedReason`.
      skippedReason =
        `\`origin/main\` does not resolve in ${root} (no remote, different remote/branch name, ` +
        "or not fetched). Run `git fetch origin main` there to enable the check.";
    }
  }
  return { skippedReason };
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
 * @param cwd               Resolves a relative folder, and is the fallback place to look for the
 *   checkout (default: process.cwd())
 * @param deps              Injectable `execFileAsync` (default: real `child_process.execFile`,
 *   promisified). Tests inject a fake directly instead of `spyOn`-patching the
 *   `child_process` module namespace object.
 * @param tree              Which set of migrations these are (default: Minsky's own)
 */
export async function checkUnmergedMigrations(
  migrationsFolder: string,
  journalEntries: JournalEntry[],
  appliedCount: number,
  cwd: string = process.cwd(),
  deps?: Partial<CheckUnmergedMigrationsDeps>,
  tree: MigrationTree = MINSKY_MIGRATIONS
): Promise<UnmergedMigrationCheckResult> {
  const execFileAsync = deps?.execFileAsync ?? (await getDefaultExecFileAsync());

  const pendingEntries = journalEntries.slice(appliedCount);
  if (pendingEntries.length === 0) {
    return { blocked: false, unmergedTags: [] };
  }

  // Compare with the checkout the files belong to, wherever the command was
  // started: a workspace's CLI can run from any directory. `cwd` still serves an
  // executable that carries its migrations inside itself.
  const { resolve, relative, sep } = await import("path");
  const checkout = await findMinskyCheckout(
    [resolve(cwd, migrationsFolder), cwd],
    tree.sourceDir,
    execFileAsync
  );
  if ("skippedReason" in checkout) {
    return { blocked: false, unmergedTags: [], skippedReason: checkout.skippedReason };
  }
  const { dir: checkoutDir, root: repoRoot } = checkout;

  const unmergedTags: string[] = [];
  const checkedPaths: Record<string, string[]> = {};

  /** True when `<repoRelPath>` exists in the `origin/main` tree. */
  const existsOnOriginMain = async (repoRelPath: string): Promise<boolean> => {
    try {
      // `git cat-file -e origin/main:<path>` exits 0 if the object exists,
      // non-zero if it doesn't (file not on origin/main)
      await execFileAsync("git", ["cat-file", "-e", `origin/main:${repoRelPath}`], {
        cwd: checkoutDir,
      });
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
    const canonicalRelPath = `${tree.sourceDir}/${sqlFileName}`;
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
 * The first line has to stand alone: the CLI error handler shows only that line,
 * up to 300 characters. The rest names the paths that were searched, so that a
 * wrong refusal can be diagnosed from the message (mt#3296).
 *
 * @param check    A blocked result from {@link checkUnmergedMigrations}
 * @param target   The database, with credentials already removed
 * @param whyLive  From {@link whyDatabaseIsLive}
 * @param applyCommand  From {@link MigrationTree}
 */
export function formatUnmergedMigrationBlockMessage(
  check: UnmergedMigrationCheckResult,
  target: string,
  whyLive: string,
  applyCommand: string = MINSKY_MIGRATIONS.applyCommand
): string {
  const tags = check.unmergedTags;
  const missing =
    tags.length === 1
      ? `migration ${tags[0]} is not`
      : `migrations ${tags[0]} and ${tags.length - 1} more are not`;
  const tagList = tags
    .map((tag) => {
      const paths = check.checkedPaths?.[tag] ?? [];
      const where = paths.map((p) => `\n      looked at: ${p}`).join("");
      return `  - ${tag}.sql${where}`;
    })
    .join("\n");

  return (
    `Refused to change the database ${target}: ${missing} on origin/main, and this ` +
    `counts as a live database because ${whyLive}. Nothing was applied.\n\n` +
    `Not on origin/main:\n${tagList}\n\n` +
    `Merge the branch first. Then, or if it is merged already, run:\n` +
    `  git fetch origin main\n` +
    `  ${applyCommand}\n\n` +
    `Only if this is a disposable test database: start its server with\n` +
    `\`-c cluster_name=${THROWAWAY_CLUSTER_NAME}\`. It then accepts unmerged migrations.\n\n` +
    `To change a live database ahead of the merge on purpose (this is logged):\n` +
    `  ${UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV}=1 ${applyCommand}`
  );
}

/**
 * Throw when one of `pendingEntries` is not on `origin/main` and the database is live.
 * Call it before the first change.
 *
 * @param say  Tells the operator that the check was skipped, and why
 */
export async function refuseUnmergedMigrationsOnLiveDatabase(
  sql: ServerSettingsClient,
  migrationsFolder: string,
  pendingEntries: JournalEntry[],
  target: string,
  say: (line: string) => void,
  tree: MigrationTree = MINSKY_MIGRATIONS
): Promise<void> {
  const whyLive = await whyDatabaseIsLive(sql);
  if (whyLive === null) return;

  const override = process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV];
  if (isTruthyEnvValue(override)) {
    say(
      `[unmerged-migration-guard] override active (${UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV}=${override}) — ` +
        `skipping origin/main presence check. Applied to: ${target} at ${new Date().toISOString()}`
    );
    return;
  }

  const check = await checkUnmergedMigrations(
    migrationsFolder,
    pendingEntries,
    0,
    undefined,
    undefined,
    tree
  );
  if (check.skippedReason) {
    say(
      `[unmerged-migration-guard] These migrations were not compared with origin/main: ` +
        `${check.skippedReason} Continuing without the check.`
    );
  }
  if (check.blocked) {
    throw new Error(formatUnmergedMigrationBlockMessage(check, target, whyLive, tree.applyCommand));
  }
}

/** The part of a postgres.js client that a starting process hands over. */
export interface StartupClient extends ServerSettingsClient {
  options: { host: string[]; port: number[]; database: string };
}

async function readLedgerHashes(sql: StartupClient, table: string): Promise<Set<string>> {
  const [ledger] = (await sql.unsafe(
    `SELECT to_regclass('drizzle.${table}') IS NOT NULL AS exists`
  )) as { exists: boolean }[];
  if (!ledger?.exists) return new Set();
  const rows = (await sql.unsafe(`SELECT hash FROM "drizzle"."${table}"`)) as { hash: string }[];
  return new Set(rows.map((row) => row.hash));
}

/**
 * The same refusal for a process that applies migrations while it starts. It finds out
 * what is pending by itself, and it writes to the error output only: such a process may
 * use its standard output for a protocol.
 */
export async function refuseUnmergedMigrationsAtStart(
  sql: StartupClient,
  migrationsFolder: string,
  tree: MigrationTree
): Promise<void> {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8") as string
  ) as Journal;
  // In journal order. Throws when a listed file is missing.
  const files = readMigrationFiles({ migrationsFolder });
  const applied = await readLedgerHashes(sql, tree.ledgerTable);
  const pending = journal.entries.filter((_, index) => !applied.has(files[index]?.hash ?? ""));
  if (pending.length === 0) return;

  const { host, port, database } = sql.options;
  await refuseUnmergedMigrationsOnLiveDatabase(
    sql,
    migrationsFolder,
    pending,
    `${host[0]}:${port[0]}/${database}`,
    // `cliError`, not `warn`: `warn` is dropped in a one-shot command and at a terminal,
    // and `cliWarn` under `LOGLEVEL=error` (mt#6033). Error output only, so a protocol on
    // standard output is untouched.
    (line) => log.cliError(line),
    tree
  );
}
