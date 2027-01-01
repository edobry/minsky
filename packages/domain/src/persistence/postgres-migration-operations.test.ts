/**
 * Tests for postgres-migration-operations.ts — unmerged-migration guard
 * (mt#2277)
 *
 * This file tests the pure decision predicates that are separated from
 * git and connection I/O so they can be unit-tested without real DB or
 * real git infrastructure.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createHash } from "crypto";
import { join } from "path";
// Only used by the hash-scheme-drift-guard test below, which reads real
// shipped migration files by design (see that describe block for the full
// justification).
// eslint-disable-next-line custom/no-real-fs-in-tests
import { readFileSync } from "fs";
import {
  computeMigrationHash,
  resolvePendingMigrations,
  formatPendingMigrationsListing,
  resolvePgMigrationsFolder,
  runWithOpsMigrationFinalize,
  type JournalEntry,
  type Journal,
} from "./postgres-migration-operations";
import {
  APPROVAL_REQUIRED_CODE,
  MIGRATION_JOB_DATABASE_ENV_VAR,
  MIGRATION_JOB_TLS_DIR,
  MigrationApprovalRequiredError,
  MigrationRefusedError,
  reportOpsMigrationApprovalRequired,
  type TerminationMessageSink,
} from "./migration-approval-message";
import {
  checkUnmergedMigrations,
  formatUnmergedMigrationBlockMessage,
  UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV,
  type ExecFileAsync,
} from "./unmerged-migration-guard";

// ---------------------------------------------------------------------------
// Shared fixtures for the mt#2936 / PR #2088 hash-based pending-migration
// tests below (resolvePendingMigrations, formatPendingMigrationsListing).
// ---------------------------------------------------------------------------

const FAKE_MIGRATIONS_FOLDER = "/fake/migrations/pg";
const SQL_INITIAL = "CREATE TABLE initial (id serial primary key);";
const SQL_SECOND = "CREATE TABLE second (id serial primary key);";
const SCHEDULED_FOLLOW_UPS_TAG = "0002_scheduled_follow_ups";

/** Build a fake file reader over an in-memory tag → content map. */
function fakeReader(contents: Record<string, string>): (absPath: string) => string {
  return (absPath: string) => {
    // The entry's tag is embedded in the constructed filename
    // (`<migrationsFolder>/<tag>.sql`); match by suffix so the fake
    // reader doesn't need to replicate path-joining logic.
    const tag = Object.keys(contents).find((t) => absPath.endsWith(`${t}.sql`));
    if (!tag) {
      throw new Error(`fakeReader: no fixture content for path ${absPath}`);
    }
    return fixture(contents, tag);
  };
}

/**
 * Fixture lookup that fails loudly rather than yielding `undefined`.
 *
 * Indexing a `Record<string, string>` is `string | undefined` under
 * `noUncheckedIndexedAccess`, and hashing `undefined` would silently produce a
 * hash that matches nothing — a green test asserting the wrong thing.
 */
function fixture(contents: Record<string, string>, tag: string): string {
  const sql = contents[tag];
  if (sql === undefined) throw new Error(`fixture: no content for tag ${tag}`);
  return sql;
}

// ---------------------------------------------------------------------------
// checkUnmergedMigrations
// ---------------------------------------------------------------------------

/**
 * Helper to build a JournalEntry with defaults.
 */
function makeEntry(idx: number, tag: string): JournalEntry {
  return { idx, version: "7", when: 1000000 + idx, tag, breakpoints: false };
}

describe("checkUnmergedMigrations", () => {
  // We inject a fake execFileAsync directly (mt#3622) so we can control
  // git's exit code without a real git repo, real filesystem, or spying on
  // the child_process module namespace object.

  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  });

  test("returns not-blocked when there are no pending entries", async () => {
    const entries = [makeEntry(0, "0000_initial"), makeEntry(1, "0001_second")];
    // appliedCount = entries.length → no pending
    const result = await checkUnmergedMigrations("migrations/pg", entries, entries.length);
    expect(result.blocked).toBe(false);
    expect(result.unmergedTags).toEqual([]);
  });

  test("returns not-blocked when all pending entries are present on origin/main", async () => {
    // Inject a git fake that always succeeds (all files present on main)
    const execFileAsync: ExecFileAsync = async () => ({ stdout: "", stderr: "" });

    const entries = [makeEntry(0, "0000_initial"), makeEntry(1, "0001_second")];
    // 0 applied → both are pending; fake says both are on main
    const result = await checkUnmergedMigrations("migrations/pg", entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(false);
    expect(result.unmergedTags).toEqual([]);
  });

  test("a result with nothing unmerged carries no checkedPaths field", async () => {
    const execFileAsync: ExecFileAsync = async () => ({ stdout: "", stderr: "" });

    const result = await checkUnmergedMigrations(
      "migrations/pg",
      [makeEntry(0, "0000_initial")],
      0,
      "/repo",
      { execFileAsync }
    );

    expect(result).toEqual({ blocked: false, unmergedTags: [] });
  });

  const SOURCE_DIR = "packages/domain/src/storage/migrations/pg";
  /** What the check asks git for to tell a Minsky checkout from another repository. */
  const MINSKY_SOURCE = `HEAD:${SOURCE_DIR}`;

  // Args-aware fake: `git rev-parse ... origin/main` succeeds (ref resolves);
  // `git cat-file -e origin/main:<path>` succeeds unless the path is in `absent`.
  function gitMock(absentTags: string[]): ExecFileAsync {
    return async (_file, args) => {
      if (args[0] === "rev-parse") {
        // `--show-toplevel` returns the repo root; `--verify origin/main` resolves.
        return { stdout: args[1] === "--show-toplevel" ? "/repo\n" : "", stderr: "" };
      }
      const target = args[2] ?? ""; // "origin/main:<path>"
      if (absentTags.some((tag) => target.includes(tag))) {
        throw new Error("not found");
      }
      return { stdout: "", stderr: "" };
    };
  }

  // mt#3296. The mock above matches by TAG, which cannot express the bug: the
  // same migration present at one path and absent at another. This one matches
  // the exact repo-relative path `git cat-file` is asked for.
  function gitMockByPath(presentPaths: string[]): ExecFileAsync {
    return async (_file, args) => {
      if (args[0] === "rev-parse") {
        return { stdout: args[1] === "--show-toplevel" ? "/repo\n" : "", stderr: "" };
      }
      if (args[2] === MINSKY_SOURCE) return { stdout: "", stderr: "" };
      const target = (args[2] ?? "").replace("origin/main:", "");
      if (presentPaths.includes(target)) return { stdout: "", stderr: "" };
      throw new Error("not found");
    };
  }

  const DIST_DIR = "dist/storage/migrations/pg";
  const TARGET = "127.0.0.1:55432/minsky";
  const WHY_LIVE = "its server is not marked as a throwaway";

  test("does not block a merged migration applied from the dist build folder", async () => {
    // The regression. The MCP server resolves migrationsFolder to dist/, which
    // is gitignored, so the file can never be found there — while the SAME
    // migration is on origin/main at its source path. Before mt#3296 this
    // blocked every merged migration applied through MCP.
    const execFileAsync = gitMockByPath([`${SOURCE_DIR}/0076_merged.sql`]);
    const entries = [makeEntry(0, "0076_merged")];
    const result = await checkUnmergedMigrations(`/repo/${DIST_DIR}`, entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(false);
    expect(result.unmergedTags).toEqual([]);
  });

  test("still blocks a genuinely unmerged migration when run from dist", async () => {
    // The load-bearing half: the fix must not become "skip the check for dist".
    const execFileAsync = gitMockByPath([]);
    const entries = [makeEntry(0, "0077_unmerged")];
    const result = await checkUnmergedMigrations(`/repo/${DIST_DIR}`, entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(true);
    expect(result.unmergedTags).toEqual(["0077_unmerged"]);
  });

  test("still blocks a genuinely unmerged migration when run from source", async () => {
    const execFileAsync = gitMockByPath([]);
    const entries = [makeEntry(0, "0077_unmerged")];
    const result = await checkUnmergedMigrations(`/repo/${SOURCE_DIR}`, entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(true);
    expect(result.unmergedTags).toEqual(["0077_unmerged"]);
  });

  test("reports every path it searched when it blocks", async () => {
    // So a future false positive is diagnosable from the error alone, instead
    // of needing a hand-run `git cat-file` to discover where the guard looked.
    const execFileAsync = gitMockByPath([]);
    const entries = [makeEntry(0, "0077_unmerged")];
    const result = await checkUnmergedMigrations(`/repo/${DIST_DIR}`, entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.checkedPaths?.["0077_unmerged"]).toEqual([
      `${DIST_DIR}/0077_unmerged.sql`,
      `${SOURCE_DIR}/0077_unmerged.sql`,
    ]);
  });

  test("does not double-check the same path when run from the canonical source dir", async () => {
    const execFileAsync = gitMockByPath([]);
    const entries = [makeEntry(0, "0077_unmerged")];
    const result = await checkUnmergedMigrations(`/repo/${SOURCE_DIR}`, entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.checkedPaths?.["0077_unmerged"]).toEqual([`${SOURCE_DIR}/0077_unmerged.sql`]);
  });

  // PR #2378 R1: assert what the OPERATOR sees, not just what the check
  // returns. The searched paths only matter if they reach the failure message.
  test("the block message names every path that was searched", () => {
    const message = formatUnmergedMigrationBlockMessage(
      {
        blocked: true,
        unmergedTags: ["0077_unmerged"],
        checkedPaths: {
          "0077_unmerged": [`${DIST_DIR}/0077_unmerged.sql`, `${SOURCE_DIR}/0077_unmerged.sql`],
        },
      },
      TARGET,
      WHY_LIVE
    );

    expect(message).toContain("0077_unmerged.sql");
    expect(message).toContain(`looked at: ${DIST_DIR}/0077_unmerged.sql`);
    expect(message).toContain(`looked at: ${SOURCE_DIR}/0077_unmerged.sql`);
    // The override is still offered, but only after the operator can see where
    // the guard looked — otherwise reaching for it is the path of least effort.
    expect(message).toContain(UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV);
    // A checkout that has not fetched since the merge gets the same refusal.
    expect(message).toContain("git fetch origin main");
  });

  test.each([
    [["0077_unmerged"], "migration 0077_unmerged is not on origin/main"],
    [["0077_a", "0078_b", "0079_c"], "migrations 0077_a and 2 more are not on origin/main"],
  ])("the block message's first line says what was refused and why: %p", (unmergedTags, what) => {
    // The CLI error handler shows this line only, cut at 300 characters.
    const [firstLine = ""] = formatUnmergedMigrationBlockMessage(
      { blocked: true, unmergedTags },
      TARGET,
      WHY_LIVE
    ).split("\n");
    expect(firstLine).toContain(TARGET);
    expect(firstLine).toContain(what);
    expect(firstLine).toContain(WHY_LIVE);
    expect(firstLine.length).toBeLessThanOrEqual(300);
  });

  test("the block message degrades gracefully when no paths were recorded", () => {
    // `checkedPaths` is optional on the result type; an older or partial result
    // must still produce a usable message rather than throwing or printing
    // "undefined" at the operator.
    const message = formatUnmergedMigrationBlockMessage(
      { blocked: true, unmergedTags: ["0077_unmerged"] },
      TARGET,
      WHY_LIVE
    );
    expect(message).toContain("  - 0077_unmerged.sql");
    expect(message).not.toContain("undefined");
  });

  test("returns blocked when a pending entry is NOT on origin/main", async () => {
    const execFileAsync = gitMock(["0002_third"]);
    const entries = [
      makeEntry(0, "0000_initial"),
      makeEntry(1, "0001_second"),
      makeEntry(2, "0002_third"),
    ];
    // 1 applied → entries[1] and entries[2] are pending; only 0002_third is absent
    const result = await checkUnmergedMigrations("migrations/pg", entries, 1, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(true);
    expect(result.unmergedTags).toEqual(["0002_third"]);
  });

  test("returns all unmerged tags when multiple pending entries are absent from origin/main", async () => {
    const execFileAsync = gitMock(["0000_initial", "0001_second", "0002_third"]);
    const entries = [
      makeEntry(0, "0000_initial"),
      makeEntry(1, "0001_second"),
      makeEntry(2, "0002_third"),
    ];
    // 0 applied → all 3 are pending; none on origin/main
    const result = await checkUnmergedMigrations("migrations/pg", entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(true);
    expect(result.unmergedTags).toEqual(["0000_initial", "0001_second", "0002_third"]);
  });

  test("FAILS OPEN (not blocked, skippedReason set) when origin/main does not resolve", async () => {
    // A missing/unfetched/differently-named remote is an infra issue, not a true
    // unmerged migration (mt#2277 review fix).
    const execFileAsync: ExecFileAsync = async (_file, args) => {
      if (args[1] === "--show-toplevel") return { stdout: "/repo\n", stderr: "" };
      if (args[2] === MINSKY_SOURCE) return { stdout: "", stderr: "" };
      if (args[1] === "--verify") throw new Error("fatal: bad revision 'origin/main'");
      throw new Error("should not be called");
    };
    const entries = [makeEntry(0, "0000_initial"), makeEntry(1, "0001_second")];
    const result = await checkUnmergedMigrations("migrations/pg", entries, 0, "/repo", {
      execFileAsync,
    });
    expect(result.blocked).toBe(false);
    expect(result.unmergedTags).toEqual([]);
    expect(result.skippedReason).toContain("git fetch origin main");
  });

  describe("which checkout it compares with", () => {
    const entries = [makeEntry(0, "0077_unmerged")];

    /** Only `minskyDirs` lie in a Minsky checkout. Every directory lies in some repository. */
    function gitWithMinskyAt(...minskyDirs: string[]): ExecFileAsync {
      return async (_file, args, { cwd }) => {
        if (args[0] === "rev-parse") return { stdout: "/repo\n", stderr: "" };
        if (args[2] === MINSKY_SOURCE && minskyDirs.includes(cwd)) {
          return { stdout: "", stderr: "" };
        }
        throw new Error("not found");
      };
    }

    test("the one its files are in, when the command starts somewhere else", async () => {
      const folder = `/repo/${SOURCE_DIR}`;
      const result = await checkUnmergedMigrations(folder, entries, 0, "/elsewhere", {
        execFileAsync: gitWithMinskyAt(folder),
      });
      expect(result.unmergedTags).toEqual(["0077_unmerged"]);
    });

    test("the current one, when an executable carries the files inside itself", async () => {
      const result = await checkUnmergedMigrations("/$bunfs/root/pg", entries, 0, "/repo", {
        execFileAsync: gitWithMinskyAt("/repo"),
      });
      expect(result.unmergedTags).toEqual(["0077_unmerged"]);
    });

    test("none, when an installed Minsky runs inside another project", async () => {
      const result = await checkUnmergedMigrations(
        "/project/node_modules/minsky/dist/storage/migrations/pg",
        entries,
        0,
        "/project",
        { execFileAsync: gitWithMinskyAt() }
      );
      expect(result.blocked).toBe(false);
      expect(result.skippedReason).toContain("installed copy");
    });
  });

  test("computes a REPO-ROOT-relative cat-file path (no '../') even when cwd is a subdirectory (mt#2278)", async () => {
    // Repo root is /repo; the CLI is invoked from a subdirectory /repo/services/x,
    // and migrationsFolder is an ABSOLUTE path. The cat-file path must be relative
    // to the repo root ("packages/.../<tag>.sql"), NOT cwd-relative (which would
    // contain "../" and make git report the file absent → false block).
    const catFileTargets: string[] = [];
    const execFileAsync: ExecFileAsync = async (_file, args) => {
      if (args[0] === "rev-parse") {
        return { stdout: args[1] === "--show-toplevel" ? "/repo\n" : "", stderr: "" };
      }
      if (args[2] !== MINSKY_SOURCE) catFileTargets.push(args[2] ?? ""); // "origin/main:<path>"
      return { stdout: "", stderr: "" }; // present on main
    };
    const entries = [makeEntry(0, "0000_initial")];
    const result = await checkUnmergedMigrations(
      "/repo/packages/domain/src/storage/migrations/pg",
      entries,
      0,
      "/repo/services/x", // subdirectory, NOT the repo root
      { execFileAsync }
    );
    expect(result.blocked).toBe(false);
    expect(catFileTargets).toHaveLength(1);
    const target = catFileTargets[0] ?? "";
    expect(target).toBe("origin/main:packages/domain/src/storage/migrations/pg/0000_initial.sql");
    expect(target).not.toContain(".."); // the bug this fixes
  });
});

// ---------------------------------------------------------------------------
// UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV constant
// ---------------------------------------------------------------------------

describe("UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV", () => {
  test("constant is the correct env var name", () => {
    expect(UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV).toBe("MINSKY_SKIP_UNMERGED_MIGRATION_CHECK");
  });
});

// ---------------------------------------------------------------------------
// computeMigrationHash / resolvePendingMigrations — the mt#2936 fix
// ---------------------------------------------------------------------------
//
// mt#2936: getPostgresMigrationsStatus previously computed
// `pendingCount = Math.max(fileCount - appliedCount, 0)` — a raw row-COUNT
// subtraction. When the DB's applied-row count meets or exceeds the local
// file count (for ANY reason unrelated to whether a SPECIFIC migration was
// applied — e.g. a historical ledger squash/consolidation, a duplicate or
// orphaned ledger row), this formula silently clamps to 0 pending even
// though a real migration was never applied. The fix replaces the count
// subtraction with a per-migration HASH set difference: pending = journal
// entries whose file hash is not present in the full set of hashes recorded
// in `__drizzle_migrations`, regardless of raw counts on either side.
//
// These tests exercise the pure core of the fix (`resolvePendingMigrations`)
// with an injected file reader, so they run without touching disk or a real
// DB connection — mirroring the `checkUnmergedMigrations` tests above.

describe("computeMigrationHash", () => {
  test("computes the sha256 hex digest of the raw file content", () => {
    const content = "CREATE TABLE foo (id serial primary key);";
    const expected = createHash("sha256").update(content).digest("hex");
    expect(computeMigrationHash(content)).toBe(expected);
  });

  test("is sensitive to the full raw content, not just a prefix", () => {
    const a = computeMigrationHash("CREATE TABLE foo (id serial);");
    const b = computeMigrationHash("CREATE TABLE foo (id serial); -- trailing comment");
    expect(a).not.toBe(b);
  });

  test("is deterministic — same content always yields the same hash", () => {
    const content = "ALTER TABLE bar ADD COLUMN baz text;";
    expect(computeMigrationHash(content)).toBe(computeMigrationHash(content));
  });
});

describe("resolvePendingMigrations", () => {
  test(
    "mt#2936 repro: DB ledger row count >= local file count, but a specific " +
      "migration's hash is absent — reports it pending, NOT silently 0",
    () => {
      // Mirrors the exact reported shape: 62 applied rows vs 61 files (ledger
      // AHEAD of files by 1, due to a historical squash/consolidation offset
      // unrelated to any specific migration's apply state), yet the NEWEST
      // migration (0060-equivalent) was never actually applied. Scaled down
      // to 3 journal entries / 4 ledger hashes for a minimal repro.
      const entries: JournalEntry[] = [
        { idx: 0, version: "7", when: 1000, tag: "0000_initial", breakpoints: false },
        { idx: 1, version: "7", when: 2000, tag: "0001_second", breakpoints: false },
        { idx: 2, version: "7", when: 3000, tag: SCHEDULED_FOLLOW_UPS_TAG, breakpoints: false },
      ];
      const contents: Record<string, string> = {
        "0000_initial": SQL_INITIAL,
        "0001_second": SQL_SECOND,
        // The genuinely-unapplied migration — its hash was never recorded.
        [SCHEDULED_FOLLOW_UPS_TAG]: "CREATE TABLE scheduled_follow_ups (id serial primary key);",
      };

      // Ledger has 4 rows (MORE than the 3 local files): the two genuinely
      // applied migrations' hashes, PLUS two extra/orphaned rows (simulating
      // the historical duplicate/consolidation offset) whose hashes match
      // NEITHER local file. Raw count math would compute
      // `Math.max(3 - 4, 0) = 0 pending` — the exact false-0 this task fixes.
      const appliedHashes = new Set<string>([
        computeMigrationHash(fixture(contents, "0000_initial")),
        computeMigrationHash(fixture(contents, "0001_second")),
        "orphan-hash-from-historical-squash-1",
        "orphan-hash-from-historical-squash-2",
      ]);
      expect(appliedHashes.size).toBeGreaterThanOrEqual(entries.length);

      const pending = resolvePendingMigrations(
        entries,
        FAKE_MIGRATIONS_FOLDER,
        appliedHashes,
        fakeReader(contents)
      );

      expect(pending).toHaveLength(1);
      expect(pending[0]?.tag).toBe(SCHEDULED_FOLLOW_UPS_TAG);
    }
  );

  test("normal case: fewer ledger rows than files — pending computed correctly (no regression)", () => {
    const entries: JournalEntry[] = [
      { idx: 0, version: "7", when: 1000, tag: "0000_initial", breakpoints: false },
      { idx: 1, version: "7", when: 2000, tag: "0001_second", breakpoints: false },
      { idx: 2, version: "7", when: 3000, tag: "0002_third", breakpoints: false },
    ];
    const contents: Record<string, string> = {
      "0000_initial": SQL_INITIAL,
      "0001_second": SQL_SECOND,
      "0002_third": "CREATE TABLE third (id serial primary key);",
    };

    // Only the first migration has been applied — the common/expected shape
    // (ledger behind the file tree).
    const appliedHashes = new Set<string>([
      computeMigrationHash(fixture(contents, "0000_initial")),
    ]);
    expect(appliedHashes.size).toBeLessThan(entries.length);

    const pending = resolvePendingMigrations(
      entries,
      FAKE_MIGRATIONS_FOLDER,
      appliedHashes,
      fakeReader(contents)
    );

    expect(pending.map((e) => e.tag)).toEqual(["0001_second", "0002_third"]);
  });

  test("fully applied: every entry's hash is present in the ledger — 0 pending", () => {
    const entries: JournalEntry[] = [
      { idx: 0, version: "7", when: 1000, tag: "0000_initial", breakpoints: false },
      { idx: 1, version: "7", when: 2000, tag: "0001_second", breakpoints: false },
    ];
    const contents: Record<string, string> = {
      "0000_initial": SQL_INITIAL,
      "0001_second": SQL_SECOND,
    };
    const appliedHashes = new Set<string>([
      computeMigrationHash(fixture(contents, "0000_initial")),
      computeMigrationHash(fixture(contents, "0001_second")),
    ]);

    const pending = resolvePendingMigrations(
      entries,
      FAKE_MIGRATIONS_FOLDER,
      appliedHashes,
      fakeReader(contents)
    );

    expect(pending).toEqual([]);
  });

  test("empty journal — 0 pending regardless of ledger contents", () => {
    const pending = resolvePendingMigrations(
      [],
      FAKE_MIGRATIONS_FOLDER,
      new Set(["some-hash"]),
      fakeReader({})
    );
    expect(pending).toEqual([]);
  });

  test("a migration whose content changed after apply is treated as pending (hash no longer matches)", () => {
    // Not the immutable-migration scenario itself (out of scope here — see
    // memory 59f68687) — just confirms the comparison is content-hash-based,
    // not tag-based: if the recorded hash doesn't match the CURRENT file
    // content, the entry is reported pending.
    const entries: JournalEntry[] = [
      { idx: 0, version: "7", when: 1000, tag: "0000_initial", breakpoints: false },
    ];
    const oldContent = SQL_INITIAL;
    const newContent = "CREATE TABLE initial (id serial primary key, extra text);";
    const appliedHashes = new Set<string>([computeMigrationHash(oldContent)]);

    const pending = resolvePendingMigrations(
      entries,
      FAKE_MIGRATIONS_FOLDER,
      appliedHashes,
      fakeReader({ "0000_initial": newContent })
    );

    expect(pending).toHaveLength(1);
  });

  test(
    "PR #2088 review R1 (BLOCKING): a missing/unreadable migration file is " +
      "treated as PENDING (fail-loud), sibling entries still resolve correctly",
    () => {
      // The old count-only code never touched the filesystem, so a missing,
      // renamed, or unreadable .sql file (partial checkout, in-flight rename,
      // permissions issue) is a NEW failure mode introduced by the hash-based
      // comparison. It must NOT crash the caller, and it must NOT be silently
      // dropped (that would reintroduce the mt#2936 silent-miss bug class from
      // a different angle) — it must be reported PENDING so the operator sees
      // it and investigates.
      const entries: JournalEntry[] = [
        { idx: 0, version: "7", when: 1000, tag: "0000_initial", breakpoints: false },
        { idx: 1, version: "7", when: 2000, tag: "0001_missing", breakpoints: false },
        { idx: 2, version: "7", when: 3000, tag: "0002_second", breakpoints: false },
      ];
      const contents: Record<string, string> = {
        "0000_initial": SQL_INITIAL,
        "0002_second": SQL_SECOND,
        // "0001_missing" deliberately absent from the fixture map — fakeReader
        // throws for it, simulating an unreadable/missing file on disk.
      };
      const appliedHashes = new Set<string>([
        computeMigrationHash(fixture(contents, "0000_initial")),
        computeMigrationHash(fixture(contents, "0002_second")),
      ]);

      const pending = resolvePendingMigrations(
        entries,
        FAKE_MIGRATIONS_FOLDER,
        appliedHashes,
        fakeReader(contents)
      );

      // The unreadable entry is reported pending; the two readable,
      // fully-applied entries are NOT swept up as false-pending just because
      // a sibling read failed (no crash, no over-broad fallback).
      expect(pending.map((e) => e.tag)).toEqual(["0001_missing"]);
    }
  );
});

// ---------------------------------------------------------------------------
// formatPendingMigrationsListing — labeled/informational CLI output
// (PR #2088 review R1, BLOCKING #2)
// ---------------------------------------------------------------------------
//
// resolvePendingMigrations reports the per-migration HASH-MISSING set, which
// is NOT the same computation drizzle-orm's own migrate() uses to decide
// what to actually apply (a timestamp high-water-mark — see memory
// 0c2427e5). formatPendingMigrationsListing exists so every CLI surface
// labels the hash-missing set as informational and explains that it can
// diverge from what migrate() will really do when the ledger has anomalies.

describe("formatPendingMigrationsListing", () => {
  const SAMPLE_HEADING = "Pending migration(s):";

  test("empty pending list produces no output lines", () => {
    expect(formatPendingMigrationsListing(SAMPLE_HEADING, [])).toEqual([]);
  });

  test("includes the heading, the informational/divergence caveat, and every tag", () => {
    const lines = formatPendingMigrationsListing(SAMPLE_HEADING, ["0001_second", "0002_third"]);

    expect(lines[0]).toBe(SAMPLE_HEADING);
    // The caveat must explicitly name BOTH halves of the divergence: this is
    // a hash comparison, and drizzle's migrate() uses a different mechanism.
    const caveatText = lines.join(" ");
    expect(caveatText).toContain("informational");
    expect(caveatText).toMatch(/hash/i);
    expect(caveatText).toMatch(/high-water-mark/i);
    expect(caveatText).toMatch(/migrate\(\)/);
    expect(lines).toContain("  - 0001_second.sql");
    expect(lines).toContain("  - 0002_third.sql");
  });

  test(
    "divergence scenario: a ledger anomaly makes the hash-missing set differ from " +
      "what drizzle's high-water-mark would actually apply — labeled output still " +
      "names the affected migration",
    () => {
      // Mirrors the "permanently shadowed migration" mechanics from memory
      // 0c2427e5: drizzle's migrate() applies a journal entry only when the
      // ledger's single MAX(created_at) is below that entry's `when`. If an
      // out-of-band process recorded a ledger row with a `created_at` HIGHER
      // than a genuinely-unapplied migration's `when` (e.g. a later migration
      // was applied first, or a reconciliation script inserted a row with a
      // future timestamp), drizzle's high-water-mark check will SILENTLY SKIP
      // that migration forever — even though `resolvePendingMigrations`
      // correctly flags it pending by hash (its hash was never recorded).
      //
      // Concretely: journal has two entries, `when` = 1000 and 5000. The
      // ledger's only recorded hash belongs to neither file, but its
      // (unmodeled here) created_at would be > 5000 in the shadowed scenario
      // — so drizzle's own algorithm would apply NEITHER entry on the next
      // migrate(), while the hash comparison correctly reports BOTH pending.
      // This is exactly the divergence the caveat warns about: the two
      // computations disagree, and only the labeled/informational framing
      // (not a bare "pending" claim) is honest about what the list means.
      const ALSO_PENDING_TAG = "0001_also_pending";
      const entries: JournalEntry[] = [
        { idx: 0, version: "7", when: 1000, tag: "0000_shadowed", breakpoints: false },
        { idx: 1, version: "7", when: 5000, tag: ALSO_PENDING_TAG, breakpoints: false },
      ];
      const contents: Record<string, string> = {
        "0000_shadowed": "CREATE TABLE shadowed (id serial primary key);",
        [ALSO_PENDING_TAG]: "CREATE TABLE also_pending (id serial primary key);",
      };
      // Ledger has ONE row, whose hash matches neither local file (e.g. an
      // out-of-band/reconciliation insert) — by hash comparison BOTH entries
      // are pending, even though a real drizzle ledger with this row's
      // created_at set above 5000 would silently skip both on migrate().
      const appliedHashes = new Set<string>(["out-of-band-reconciliation-row-hash"]);

      const pending = resolvePendingMigrations(
        entries,
        FAKE_MIGRATIONS_FOLDER,
        appliedHashes,
        fakeReader(contents)
      );
      expect(pending.map((e) => e.tag)).toEqual(["0000_shadowed", ALSO_PENDING_TAG]);

      const lines = formatPendingMigrationsListing(
        "Running migrations (in order):",
        pending.map((e) => e.tag)
      );

      // The labeled output must still name both migrations (the detector
      // isn't suppressing anything) AND carry the caveat explaining that
      // this hash-missing set is not a guaranteed preview of what
      // migrate()'s own high-water-mark logic will actually do.
      expect(lines).toContain("  - 0000_shadowed.sql");
      expect(lines).toContain(`  - ${ALSO_PENDING_TAG}.sql`);
      expect(lines.join(" ")).toContain("informational");
    }
  );
});

// ---------------------------------------------------------------------------
// computeMigrationHash vs. drizzle-orm's own readMigrationFiles
// (NON-BLOCKING, PR #2088 review — hash-scheme-drift guard)
// ---------------------------------------------------------------------------
//
// Reads a REAL migration fixture from this repo's actual migrations folder
// and cross-checks computeMigrationHash's output against drizzle-orm's own
// hash computation (drizzle-orm/migrator.js `readMigrationFiles`), so a
// future drizzle-orm version bump that changes the hash scheme (algorithm,
// input normalization, etc.) fails this test loudly instead of silently
// producing hashes that never match a real ledger.

describe("computeMigrationHash matches drizzle-orm (hash-scheme-drift guard)", () => {
  test("hash of a real migration file matches drizzle-orm's readMigrationFiles output", async () => {
    const { readMigrationFiles } = await import("drizzle-orm/migrator");
    const migrationsFolder = resolvePgMigrationsFolder();

    const drizzleMigrations = readMigrationFiles({ migrationsFolder });
    expect(drizzleMigrations.length).toBeGreaterThan(0);

    // Reading the repo's actual shipped _journal.json IS the point of this
    // hash-scheme-drift guard.
    // eslint-disable-next-line custom/no-real-fs-in-tests
    const journalRaw = readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8");
    const journal: Journal = JSON.parse(journalRaw);
    expect(journal.entries.length).toBe(drizzleMigrations.length);

    // Cross-check every entry, not just the first — a scheme-drift bug could
    // plausibly affect only some file shapes (e.g. one with breakpoints).
    journal.entries.forEach((entry, i) => {
      // Reading the repo's actual shipped migration .sql files IS the point
      // of this drift guard.
      // eslint-disable-next-line custom/no-real-fs-in-tests
      const fileContent = readFileSync(join(migrationsFolder, `${entry.tag}.sql`), "utf8");
      const ourHash = computeMigrationHash(fileContent);
      const drizzleHash = drizzleMigrations[i]?.hash;
      // Assert presence separately: `toBe(undefined)` would pass vacuously if
      // the journal were shorter than the entry list.
      if (drizzleHash === undefined) {
        throw new Error(`drizzle journal has no entry at index ${i}`);
      }
      expect(ourHash).toBe(drizzleHash);
    });
  });
});

describe("runWithOpsMigrationFinalize and Ops approval-required reporting", () => {
  const OPS_ARGV = [
    "/usr/local/bin/bun",
    "/app/dist/minsky.js",
    "persistence",
    "migrate",
    "--execute",
  ];
  const FAKE_DB_URL = "postgres://migrate@db.local:5432/minsky";
  const DROP_COLUMN_TAG = "0042_drop_column";

  function makeOpsJobEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      KUBERNETES_SERVICE_HOST: "10.96.0.1",
      KUBERNETES_SERVICE_PORT: "443",
      HOME: "/tmp",
      NODE_ENV: "production",
      PORT: "3000",
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: MIGRATION_JOB_TLS_DIR,
      [MIGRATION_JOB_DATABASE_ENV_VAR]: FAKE_DB_URL,
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
    return env;
  }

  test("emits compact v1 evidence only after clean close and preserves the surviving refusal", async () => {
    const events: string[] = [];
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload) {
        events.push("write");
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };
    const approvalErr = new MigrationApprovalRequiredError("needs approval", [
      DROP_COLUMN_TAG,
      "0043_rewrite-rows",
    ]);

    let caught: unknown;
    try {
      await runWithOpsMigrationFinalize(
        async () => {
          events.push("run");
          throw approvalErr;
        },
        {
          close: async () => {
            events.push("close");
          },
          reportApprovalRequired: (err) => {
            reportOpsMigrationApprovalRequired(err, {
              dryRun: false,
              tlsDir: undefined,
              env: makeOpsJobEnv(),
              argv: OPS_ARGV,
              sink,
            });
          },
        }
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(approvalErr);
    expect(caught).toBeInstanceOf(MigrationRefusedError);
    expect(events).toEqual(["run", "close", "write"]);
    expect(written).toEqual([
      `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0042_drop_column","0043_rewrite-rows"]}`,
    ]);
  });

  test("stays silent when synchronous or asynchronous cleanup supplants the approval error", async () => {
    for (const closeFn of [
      () => {
        throw new Error("sync close failure");
      },
      async () => {
        throw new Error("async close failure");
      },
    ]) {
      const written: string[] = [];
      let reportedCalls = 0;
      const sink: TerminationMessageSink = {
        write(payload) {
          written.push(payload);
          return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
        },
      };

      await expect(
        runWithOpsMigrationFinalize(
          async () => {
            throw new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
          },
          {
            close: closeFn,
            reportApprovalRequired: (err) => {
              reportedCalls += 1;
              reportOpsMigrationApprovalRequired(err, {
                dryRun: false,
                tlsDir: undefined,
                env: makeOpsJobEnv(),
                argv: OPS_ARGV,
                sink,
              });
            },
          }
        )
      ).rejects.toThrow("close failure");

      expect(reportedCalls).toBe(0);
      expect(written).toEqual([]);
    }
  });

  test("stays silent on non-approval refusals, non-Job contexts, dry run, and success", async () => {
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload) {
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };

    const timeoutErr = new MigrationRefusedError("timed out");
    await expect(
      runWithOpsMigrationFinalize(
        async () => {
          throw timeoutErr;
        },
        {
          close: async () => {},
          reportApprovalRequired: (err) => {
            reportOpsMigrationApprovalRequired(err, {
              dryRun: false,
              tlsDir: undefined,
              env: makeOpsJobEnv(),
              argv: OPS_ARGV,
              sink,
            });
          },
        }
      )
    ).rejects.toBe(timeoutErr);

    const approvalErr = new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
    for (const context of [
      { dryRun: true, tlsDir: undefined, env: makeOpsJobEnv(), argv: OPS_ARGV, sink },
      { dryRun: false, tlsDir: "/tmp/local-tls", env: makeOpsJobEnv(), argv: OPS_ARGV, sink },
      {
        dryRun: false,
        tlsDir: undefined,
        env: makeOpsJobEnv({
          MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/run/db-tls",
          MINSKY_LOG_MODE: "STRUCTURED",
          OPS_EXCLUSIVE_STATE: "true",
        }),
        argv: OPS_ARGV,
        sink,
      },
      {
        dryRun: false,
        tlsDir: undefined,
        env: makeOpsJobEnv(),
        argv: ["/usr/local/bin/bun", "/app/dist/minsky.js", "setup", "db"],
        sink,
      },
    ]) {
      await expect(
        runWithOpsMigrationFinalize(
          async () => {
            throw approvalErr;
          },
          {
            close: async () => {},
            reportApprovalRequired: (err) => {
              reportOpsMigrationApprovalRequired(err, context);
            },
          }
        )
      ).rejects.toBe(approvalErr);
    }

    const ok = await runWithOpsMigrationFinalize(async () => "applied", {
      close: async () => {},
      reportApprovalRequired: (err) => {
        reportOpsMigrationApprovalRequired(err, {
          dryRun: false,
          tlsDir: undefined,
          env: makeOpsJobEnv(),
          argv: OPS_ARGV,
          sink,
        });
      },
    });
    expect(ok).toBe("applied");
    expect(written).toEqual([]);
  });

  test("preserves the original approval refusal when the sink fails or throws", async () => {
    const approvalErr = new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
    await expect(
      runWithOpsMigrationFinalize(
        async () => {
          throw approvalErr;
        },
        {
          close: async () => {},
          reportApprovalRequired: () => {
            throw new Error("EACCES: sink denied");
          },
        }
      )
    ).rejects.toBe(approvalErr);
  });
});
