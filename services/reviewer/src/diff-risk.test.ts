import { describe, test, expect } from "bun:test";
import { assessDiffRisk, describeDiffRisk, type DiffRiskKind } from "./diff-risk";

interface Lines {
  added?: string[];
  removed?: string[];
  /** Unchanged lines the hunk shows before the changed ones. */
  context?: string[];
}

/** A unified diff of one changed file, in the form GitHub returns it. */
function fileDiff(path: string, { added = [], removed = [], context = [] }: Lines): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${context.length + removed.length} +1,${context.length + added.length} @@`,
    ...context.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

function kindsOf(diff: string): DiffRiskKind[] {
  return assessDiffRisk(diff).reasons.map((reason) => reason.kind);
}

const MIGRATION: DiffRiskKind = "migration-folder";
const DESTRUCTIVE_SQL: DiffRiskKind = "destructive-sql";
const RECURSIVE: DiffRiskKind = "recursive-delete";
const LIVE_DATA: DiffRiskKind = "live-data-script";
const INSTALL_SH = "deploy/minikube/install.sh";
const RESET_SH = "deploy/minikube/reset.sh";
const LOGINS_SQL = "deploy/minikube/logins.sql";
const RM_HOME = 'rm -rf "$HOME/$name"';
const PSQL_DROP = "psql -c 'DROP TABLE t'";
const REVIEWER_MIGRATION = "services/reviewer/migrations/pg/0014_new_table.sql";
const DOMAIN_MIGRATION = "packages/domain/src/storage/migrations/pg/0129_add_column.sql";
const SCRIPT = "scripts/backfill-task-kinds.ts";
const SOURCE = "src/domain/cleanup.ts";
const RECURSIVE_RM = "rmSync(dir, { recursive: true, force: true });";

describe("assessDiffRisk names a change in a migration folder", () => {
  test.each([[REVIEWER_MIGRATION], [DOMAIN_MIGRATION]])("%s", (path) => {
    const risk = assessDiffRisk(
      fileDiff(path, { added: ['ALTER TABLE "t" ADD COLUMN "c" text;'] })
    );
    expect(risk.reasons).toEqual([{ kind: MIGRATION, path }]);
  });

  test("the journal beside the migrations, which holds no SQL", () => {
    const path = "services/reviewer/migrations/pg/meta/_journal.json";
    expect(kindsOf(fileDiff(path, { added: ['{ "idx": 14 }'] }))).toEqual([MIGRATION]);
  });

  test("a deleted migration, which has no new path", () => {
    const diff = [
      `diff --git a/${REVIEWER_MIGRATION} b/${REVIEWER_MIGRATION}`,
      "deleted file mode 100644",
      "index 1111111..0000000",
      `--- a/${REVIEWER_MIGRATION}`,
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      '-CREATE TABLE "t" ();',
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([{ kind: MIGRATION, path: REVIEWER_MIGRATION }]);
  });

  test("a file moved out of a migration folder, by its old path", () => {
    const diff = [
      `diff --git a/${REVIEWER_MIGRATION} b/docs/old.sql`,
      "similarity index 100%",
      `rename from ${REVIEWER_MIGRATION}`,
      "rename to docs/old.sql",
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([{ kind: MIGRATION, path: REVIEWER_MIGRATION }]);
  });

  test("a test file in a migration folder, although its lines are not read", () => {
    const path = "packages/domain/src/storage/migrations/runner.test.ts";
    expect(kindsOf(fileDiff(path, { added: [RECURSIVE_RM] }))).toEqual([MIGRATION]);
  });
});

describe("assessDiffRisk names SQL that drops, deletes or truncates", () => {
  test.each([
    [SOURCE, "await sql`DROP TABLE reviewer_old`;"],
    [SOURCE, "await sql`DELETE FROM reviewer_inflight_reviews WHERE id = ${id}`;"],
    [SOURCE, 'await sql.unsafe("TRUNCATE TABLE sessions");'],
    [SOURCE, "await sql`TRUNCATE sessions`;"],
    [SOURCE, 'const q = "ALTER TABLE tasks DROP COLUMN kind";'],
    [SOURCE, 'const q = "ALTER TABLE tasks DROP kind";'],
    [SOURCE, "const q = `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`;"],
    [SOURCE, "await db.delete(reviewTimingTable).where(eq(reviewTimingTable.prNumber, n));"],
    [SOURCE, "await tx.delete(sessions);"],
    [LOGINS_SQL, "drop role if exists reviewer;"],
    [LOGINS_SQL, "delete from public.sessions;"],
  ])("%s: %s", (path, line) => {
    expect(kindsOf(fileDiff(path, { added: [line] }))).toContain(DESTRUCTIVE_SQL);
  });
});

describe("assessDiffRisk names a recursive deletion of files", () => {
  test.each([
    [INSTALL_SH, RM_HOME],
    [INSTALL_SH, "rm -fr build"],
    [INSTALL_SH, "rm -r build"],
    [INSTALL_SH, "rm -R build"],
    [INSTALL_SH, "rm -f -r build"],
    [INSTALL_SH, "rm --force --recursive build"],
    [INSTALL_SH, "find dist -mindepth 1 -delete"],
    [INSTALL_SH, "find . -name '*.tmp' -exec rm {} +"],
    [INSTALL_SH, "ls old | xargs rm"],
    [INSTALL_SH, "git clean -fdx"],
    ["package.json", '    "clean": "rimraf dist",'],
    ["evals/agent/runner.py", "shutil.rmtree(child)"],
    [SOURCE, RECURSIVE_RM],
    [SOURCE, "await rm(profile, { recursive: true, force: true });"],
    [SOURCE, "await fs.rmdir(dir, { recursive: true });"],
    [SOURCE, "await $`rm -rf ${dir}`;"],
    [SOURCE, "await fse.remove(dir);"],
  ])("%s: %s", (path, line) => {
    expect(kindsOf(fileDiff(path, { added: [line] }))).toContain(RECURSIVE);
  });

  test("an rm call whose options a formatter put on the following lines", () => {
    const added = ["await rm(join(root, name), {", "  recursive: true,", "  force: true,", "});"];
    expect(assessDiffRisk(fileDiff(SOURCE, { added })).reasons).toEqual([
      { kind: RECURSIVE, path: SOURCE, line: "await rm(join(root, name), {" },
    ]);
  });

  test("an unchanged rm call that gains the recursive option", () => {
    const diff = fileDiff(SOURCE, {
      context: ["await rm(target, {"],
      added: ["  recursive: true,"],
    });
    expect(kindsOf(diff)).toEqual([RECURSIVE]);
  });
});

describe("assessDiffRisk names a script that changes live data", () => {
  test.each([
    ["deploy/minikube/install-steps.ts", 'exec(["psql", "-X", "-c", text]);'],
    ["deploy/minikube/restore.sh", 'pg_restore --clean -d "$DATABASE" dump'],
    [SCRIPT, 'const execute = process.argv.includes("--execute");'],
    [SCRIPT, "if (args.has('--apply')) await write();"],
    [SCRIPT, "await sql`UPDATE tasks SET kind = ${kind} WHERE id = ${id}`;"],
    [SCRIPT, "await sql`INSERT INTO tasks ${sql(rows)}`;"],
    [SCRIPT, 'import { migrate } from "drizzle-orm/postgres-js/migrator";'],
    ["package.json", '    "db:migrate": "drizzle-kit migrate",'],
    ["scripts/ci/deploy.sh", "bun run src/cli.ts persistence migrate --execute"],
    [RESET_SH, "kubectl -n minsky delete pvc postgres-data"],
    [RESET_SH, "minikube delete --profile local-minsky"],
    [RESET_SH, "docker compose down --volumes"],
    [".github/workflows/deploy.yml", "        run: supabase db push"],
  ])("%s: %s", (path, line) => {
    expect(kindsOf(fileDiff(path, { added: [line] }))).toContain(LIVE_DATA);
  });
});

describe("assessDiffRisk does not name", () => {
  test.each([
    ["an ordinary change", SOURCE, "export const answer = 42;"],
    ["deleting one file", INSTALL_SH, 'rm -f "$lock"'],
    ["a word that ends in rm", INSTALL_SH, "confirm -r now"],
    ["mkdir with recursive", SOURCE, "mkdirSync(dir, { recursive: true });"],
    ["deleting a map entry", SOURCE, "cache.delete(key);"],
    ["a sentence in a string", SOURCE, 'const hint = "delete from the list what you do not need";'],
    ["a database client in service code", SOURCE, 'const tool = "psql";'],
    ["the dry-run flag in service code", SOURCE, 'const flag = "--execute";'],
    ["a row written by service code", SOURCE, "await sql`INSERT INTO tasks ${sql(row)}`;"],
    ["a longer flag that begins alike", SCRIPT, 'const flag = "--executeLater";'],
    ["a comment in code", SOURCE, "// earlier this ran rm -rf on the folder"],
    ["a comment in a block", SCRIPT, " * Only --execute acts. DROP TABLE is never sent."],
    ["a comment in a shell script", INSTALL_SH, "# psql is not needed here"],
    ["a comment in SQL", LOGINS_SQL, "-- run with psql; never DROP ROLE here"],
    [
      "a test that removes its temporary folder",
      "src/domain/cleanup.test.ts",
      "afterEach(() => rmSync(tmp, { recursive: true, force: true }));",
    ],
    ["a test helper", "services/reviewer/src/test-helpers/tmp.ts", RECURSIVE_RM],
    ["a file under tests/", "tests/setup.ts", RECURSIVE_RM],
    [
      "a sentence in a document",
      "docs/runbook.md",
      "Never run `rm -rf` on the state folder; use `psql` and `DROP TABLE` with care.",
    ],
  ])("%s", (_name, path, line) => {
    expect(assessDiffRisk(fileDiff(path, { added: [line] })).reasons).toEqual([]);
  });

  test("a line that is only removed", () => {
    const diff = fileDiff(INSTALL_SH, {
      removed: [RM_HOME, 'psql -c "DROP TABLE t"'],
      added: ['echo "nothing is deleted any more"'],
    });
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });

  test("an unchanged dangerous line beside an unrelated added one", () => {
    const diff = fileDiff(INSTALL_SH, {
      context: [RM_HOME],
      added: ['echo "done"'],
    });
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });

  test("an rm of one file followed by a recursive mkdir", () => {
    const added = ["rmSync(lockFile);", "mkdirSync(dir, { recursive: true });"];
    expect(assessDiffRisk(fileDiff(SOURCE, { added })).reasons).toEqual([]);
  });

  test("an unchanged recursive rm whose neighbouring line changed", () => {
    const diff = fileDiff(SOURCE, { context: [RECURSIVE_RM], added: ["const next = 1;"] });
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });
});

describe("assessDiffRisk reads a document only where it gives a command", () => {
  const RUNBOOK = "deploy/minikube/INSTALL.md";

  test("a command inside a code fence the hunk shows", () => {
    const added = ["Then clear the old copy:", "", "```sh", 'rm -rf "$HOME/minsky-old"', "```"];
    expect(assessDiffRisk(fileDiff(RUNBOOK, { added })).reasons).toEqual([
      { kind: RECURSIVE, path: RUNBOOK, line: 'rm -rf "$HOME/minsky-old"' },
    ]);
  });

  test("a line added inside a fence that opened in the unchanged lines", () => {
    const diff = fileDiff(RUNBOOK, {
      context: ["```sh"],
      added: ["bun install.ts install --execute"],
    });
    expect(kindsOf(diff)).toEqual([LIVE_DATA]);
  });

  test.each([["    psql -f logins.sql"], ["$ psql -f logins.sql"]])(
    "the command line %p",
    (line) => {
      expect(kindsOf(fileDiff(RUNBOOK, { added: [line] }))).toEqual([LIVE_DATA]);
    }
  );

  test("the sentence after a fence closed is prose again", () => {
    const added = ["```sh", "echo ok", "```", "Do not use rm -rf here."];
    expect(assessDiffRisk(fileDiff(RUNBOOK, { added })).reasons).toEqual([]);
  });
});

describe("assessDiffRisk reports", () => {
  test("one reason per kind and file, with the first matching line", () => {
    const diff = fileDiff(RESET_SH, {
      added: ["rm -rf one", "rm -rf two", PSQL_DROP],
    });
    expect(assessDiffRisk(diff).reasons).toEqual([
      { kind: RECURSIVE, path: RESET_SH, line: "rm -rf one" },
      { kind: DESTRUCTIVE_SQL, path: RESET_SH, line: PSQL_DROP },
      {
        kind: LIVE_DATA,
        path: RESET_SH,
        line: PSQL_DROP,
      },
    ]);
  });

  test("every file of a diff with several, also with Windows line ends", () => {
    const diff = [
      fileDiff(SOURCE, { added: ["export const a = 1;"] }),
      fileDiff(REVIEWER_MIGRATION, { added: ["SELECT 1;"] }),
      fileDiff(RESET_SH, { added: ["rm -rf build"] }),
    ]
      .join("\n")
      .replaceAll("\n", "\r\n");
    expect(assessDiffRisk(diff).reasons).toEqual([
      { kind: MIGRATION, path: REVIEWER_MIGRATION },
      { kind: RECURSIVE, path: RESET_SH, line: "rm -rf build" },
    ]);
  });

  test("a matched line trimmed and cut to 160 characters", () => {
    const long = `    rm -rf ${"x".repeat(300)}`;
    const [reason] = assessDiffRisk(fileDiff(RESET_SH, { added: [long] })).reasons;
    expect(reason?.line).toBe(`rm -rf ${"x".repeat(153)}`);
  });

  test("nothing for an empty diff", () => {
    expect(assessDiffRisk("").reasons).toEqual([]);
  });
});

describe("describeDiffRisk", () => {
  test("says each kind once with its files, and never a matched line", () => {
    const diff = [
      fileDiff(REVIEWER_MIGRATION, { added: ["DROP TABLE t;"] }),
      fileDiff(RESET_SH, { added: ["rm -rf @someone/build"] }),
    ].join("\n");
    const text = describeDiffRisk(assessDiffRisk(diff));
    expect(text).toBe(
      `a file in a migration folder (\`${REVIEWER_MIGRATION}\`); ` +
        `SQL that drops, deletes or truncates (\`${REVIEWER_MIGRATION}\`); ` +
        "a recursive deletion of files (`deploy/minikube/reset.sh`)"
    );
    expect(text).not.toContain("@someone");
  });

  test("counts the files beyond the first three", () => {
    const diff = ["a", "b", "c", "d", "e"]
      .map((name) => fileDiff(`deploy/${name}.sh`, { added: ["rm -rf build"] }))
      .join("\n");
    expect(describeDiffRisk(assessDiffRisk(diff))).toBe(
      "a recursive deletion of files (`deploy/a.sh`, `deploy/b.sh`, `deploy/c.sh` and 2 more)"
    );
  });

  test("takes a backtick out of a path, so that the path cannot end its own code span", () => {
    const text = describeDiffRisk({
      reasons: [{ kind: MIGRATION, path: "a`b/migrations/x" }],
    });
    expect(text).toBe("a file in a migration folder (`ab/migrations/x`)");
  });
});
