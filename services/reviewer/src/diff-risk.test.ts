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

/** One changed file from its hunk lines, each written with its marker: " ", "+" or "-". */
function hunkDiff(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    ...lines,
  ].join("\n");
}

/** A file that moved, with lines added to it. `renameLines: false` is the form the reviewer rebuilds from GitHub's file list. */
function movedDiff(from: string, to: string, added: string[], renameLines = true): string {
  return [
    `diff --git a/${from} b/${to}`,
    ...(renameLines ? ["similarity index 90%", `rename from ${from}`, `rename to ${to}`] : []),
    `--- a/${from}`,
    `+++ b/${to}`,
    `@@ -1 +1,${1 + added.length} @@`,
    " echo start",
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

const CLEANUP_SCRIPT = "scripts/cleanup.sh";
const CLEANUP_TEST = "tests/cleanup.sh";
const TOOL_SCRIPT = "scripts/tool.ts";
const TOOL_SOURCE = "src/tool.ts";
const PSQL_LINE = "psql -f logins.sql";
const PSQL_CALL = 'execSync("psql -f logins.sql");';

describe("assessDiffRisk reads a moved file as what it is after the move", () => {
  test.each([[true], [false]])(
    "a test moved to scripts/ is a script now (rename lines: %p)",
    (renameLines) => {
      const risk = assessDiffRisk(movedDiff(CLEANUP_TEST, CLEANUP_SCRIPT, [RM_HOME], renameLines));
      expect(risk.reasons).toEqual([{ kind: RECURSIVE, path: CLEANUP_SCRIPT, line: RM_HOME }]);
    }
  );

  test.each([[true], [false]])(
    "service code moved to scripts/ is a script now (rename lines: %p)",
    (renameLines) => {
      const risk = assessDiffRisk(movedDiff(TOOL_SOURCE, TOOL_SCRIPT, [PSQL_CALL], renameLines));
      expect(risk.reasons).toEqual([{ kind: LIVE_DATA, path: TOOL_SCRIPT, line: PSQL_CALL }]);
    }
  );

  test("a document moved to deploy/ as a shell script is no longer prose", () => {
    const risk = assessDiffRisk(movedDiff("docs/reset.md", RESET_SH, [PSQL_LINE]));
    expect(risk.reasons).toEqual([{ kind: LIVE_DATA, path: RESET_SH, line: PSQL_LINE }]);
  });

  test("a script moved to tests/ is a test now, and its lines are not read", () => {
    expect(assessDiffRisk(movedDiff(CLEANUP_SCRIPT, CLEANUP_TEST, [RM_HOME])).reasons).toEqual([]);
  });

  test("a script moved to service code is no longer a script", () => {
    expect(assessDiffRisk(movedDiff(TOOL_SCRIPT, TOOL_SOURCE, [PSQL_CALL])).reasons).toEqual([]);
  });

  test("a file moved into a migration folder is named by its new path", () => {
    const risk = assessDiffRisk(movedDiff("docs/draft.sql", REVIEWER_MIGRATION, []));
    expect(risk.reasons).toEqual([{ kind: MIGRATION, path: REVIEWER_MIGRATION }]);
  });

  test("a file moved from one migration folder to another is named once, by its new path", () => {
    const risk = assessDiffRisk(movedDiff(REVIEWER_MIGRATION, DOMAIN_MIGRATION, []));
    expect(risk.reasons).toEqual([{ kind: MIGRATION, path: DOMAIN_MIGRATION }]);
  });
});

const EVENTS_SOURCE = "services/reviewer/src/webhook-events.ts";
const AWAIT_DB = "  const deleted = await db";
const DELETE_EVENTS = "    .delete(webhookEventsTable)";
const WHERE_OLD = "    .where(lt(webhookEventsTable.receivedAt, cutoff))";
const RETURNING = "    .returning({ id: webhookEventsTable.id });";
const DELETE_EVENTS_SHOWN = ".delete(webhookEventsTable)";

describe("assessDiffRisk names a Drizzle delete that the formatter wrapped", () => {
  const chain = [AWAIT_DB, DELETE_EVENTS, WHERE_OLD, RETURNING];
  const named = [{ kind: DESTRUCTIVE_SQL, path: EVENTS_SOURCE, line: DELETE_EVENTS_SHOWN }];

  test("the whole statement is new", () => {
    const diff = hunkDiff(
      EVENTS_SOURCE,
      chain.map((line) => `+${line}`)
    );
    expect(assessDiffRisk(diff).reasons).toEqual(named);
  });

  test("only the .delete( line is new", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [` ${AWAIT_DB}`, `+${DELETE_EVENTS}`, ` ${WHERE_OLD}`]);
    expect(assessDiffRisk(diff).reasons).toEqual(named);
  });

  test("only the receiver is new", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [
      "-  const deleted = await tx",
      `+${AWAIT_DB}`,
      ` ${DELETE_EVENTS}`,
      ` ${WHERE_OLD}`,
      ` ${RETURNING}`,
    ]);
    expect(assessDiffRisk(diff).reasons).toEqual(named);
  });

  test("only its condition is new, which decides what is deleted", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [
      ` ${AWAIT_DB}`,
      ` ${DELETE_EVENTS}`,
      "-    .where(eq(webhookEventsTable.id, id))",
      `+${WHERE_OLD}`,
      ` ${RETURNING}`,
    ]);
    expect(assessDiffRisk(diff).reasons).toEqual(named);
  });

  test("the hunk begins at the .delete( line, so the receiver is not shown", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [`+    .delete(events)`, `+${WHERE_OLD}`]);
    expect(kindsOf(diff)).toEqual([DESTRUCTIVE_SQL]);
  });

  test("the hunk ends at the .delete( line", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [` ${AWAIT_DB}`, `+${DELETE_EVENTS}`]);
    expect(assessDiffRisk(diff).reasons).toEqual(named);
  });

  test.each([
    ["    const result = await this.db"],
    ["      const deleted = await executor"],
    ["      await tx"],
    ["  return this.deps.db"],
    ["  await getDatabase()"],
  ])("after the receiver %p", (receiver) => {
    const diff = hunkDiff(EVENTS_SOURCE, [
      `+${receiver}`,
      "+    .delete(sessions)",
      "+    .execute();",
    ]);
    expect(kindsOf(diff)).toEqual([DESTRUCTIVE_SQL]);
  });

  test("a receiver it does not know, by the table's name", () => {
    const diff = hunkDiff(EVENTS_SOURCE, ["+  await connection()", `+${DELETE_EVENTS};`]);
    expect(kindsOf(diff)).toEqual([DESTRUCTIVE_SQL]);
  });

  test.each([
    ["await ndb.delete(agentTranscriptsTable);"],
    ["await this.deps.db.delete(tasksTable).where(eq(tasksTable.id, id));"],
    ["await executor.delete(workPackageMembersTable);"],
  ])("on one line with another handle: %s", (line) => {
    expect(kindsOf(fileDiff(SOURCE, { added: [line] }))).toEqual([DESTRUCTIVE_SQL]);
  });
});

describe("assessDiffRisk does not name a delete that is not a database's", () => {
  test("a wrapped delete on a set", () => {
    const diff = hunkDiff(SOURCE, ["+  const removed = seenIds", "+    .delete(key);"]);
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });

  test.each([["ctx.delete(key);"], ["pending.delete(id);"], ["headers.delete(name);"]])(
    "%s",
    (line) => {
      expect(assessDiffRisk(fileDiff(SOURCE, { added: [line] })).reasons).toEqual([]);
    }
  );

  test("an unchanged wrapped delete with a new line after the statement's end", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [
      ` ${AWAIT_DB}`,
      ` ${DELETE_EVENTS}`,
      ` ${WHERE_OLD}`,
      ` ${RETURNING}`,
      "+  log.info(`pruned ${deleted.length} rows`);",
    ]);
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });

  test("an unchanged wrapped delete with a new line before it", () => {
    const diff = hunkDiff(EVENTS_SOURCE, [
      "+  const cutoff = daysAgo(30);",
      ` ${AWAIT_DB}`,
      ` ${DELETE_EVENTS}`,
      ` ${WHERE_OLD}`,
      ` ${RETURNING}`,
    ]);
    expect(assessDiffRisk(diff).reasons).toEqual([]);
  });
});

const CASE_DEFAULT = '*) rm -rf "$target" ;;';

describe("assessDiffRisk tells a comment from code by the kind of file", () => {
  test("the default branch of a shell case runs, though it begins with a star", () => {
    const risk = assessDiffRisk(fileDiff(INSTALL_SH, { added: [`  ${CASE_DEFAULT}`] }));
    expect(risk.reasons).toEqual([{ kind: RECURSIVE, path: INSTALL_SH, line: CASE_DEFAULT }]);
  });

  test.each([
    ["a line inside a block comment", SOURCE, " * rm -rf build before the next run"],
    ["the end of a block comment", SOURCE, " */ // rm -rf build"],
    ["a block comment on one line", SOURCE, "/* rm -rf build */"],
    ["a line comment", SOURCE, "// rm -rf build"],
    ["a comment in a workflow", ".github/workflows/ci.yml", "# rm -rf build"],
    ["a comment in a Dockerfile", "services/reviewer/Dockerfile", "# RUN rm -rf /var/cache"],
  ])("%s is a comment", (_name, path, line) => {
    expect(assessDiffRisk(fileDiff(path, { added: [line] })).reasons).toEqual([]);
  });

  test("a line that begins with a star in TypeScript and is not a comment is read", () => {
    // A generator method. Rare, and no reason to skip the line.
    const line = "*sweep() { rmSync(dir, { recursive: true }); }";
    expect(kindsOf(fileDiff(SOURCE, { added: [line] }))).toEqual([RECURSIVE]);
  });
});

const QUOTED_MIGRATION = "services/reviewer/migrations/pg/0015_caf\\303\\251.sql";
const UNQUOTED_MIGRATION = "services/reviewer/migrations/pg/0015_café.sql";
const SPACED_SCRIPT = "deploy/my script.sh";
const UNREAD = "(a file whose path could not be read)";

describe("assessDiffRisk reads paths that git writes in quotes", () => {
  test("a new migration with a letter outside ASCII in its name", () => {
    const diff = [
      `diff --git "a/${QUOTED_MIGRATION}" "b/${QUOTED_MIGRATION}"`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ "b/${QUOTED_MIGRATION}"`,
      "@@ -0,0 +1 @@",
      '+ALTER TABLE "t" ADD COLUMN "c" text;',
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([{ kind: MIGRATION, path: UNQUOTED_MIGRATION }]);
  });

  test("a binary file in a migration folder, which has a header and nothing else", () => {
    const diff = [
      `diff --git "a/${QUOTED_MIGRATION}" "b/${QUOTED_MIGRATION}"`,
      "index 1111111..2222222 100644",
      `Binary files "a/${QUOTED_MIGRATION}" and "b/${QUOTED_MIGRATION}" differ`,
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([{ kind: MIGRATION, path: UNQUOTED_MIGRATION }]);
  });

  test("a moved script whose new name is quoted", () => {
    const diff = [
      'diff --git a/tests/reset.sh "b/deploy/r\\303\\251set \\"all\\".sh"',
      "rename from tests/reset.sh",
      'rename to "deploy/r\\303\\251set \\"all\\".sh"',
      "--- a/tests/reset.sh",
      '+++ "b/deploy/r\\303\\251set \\"all\\".sh"',
      "@@ -1 +1,2 @@",
      " echo start",
      `+${RM_HOME}`,
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([
      { kind: RECURSIVE, path: 'deploy/réset "all".sh', line: RM_HOME },
    ]);
  });

  test("a path with a space, after which git puts a tab", () => {
    const diff = [
      `diff --git a/${SPACED_SCRIPT} b/${SPACED_SCRIPT}`,
      `--- a/${SPACED_SCRIPT}\t`,
      `+++ b/${SPACED_SCRIPT}\t`,
      "@@ -1 +1,2 @@",
      " echo start",
      `+${RM_HOME}`,
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([
      { kind: RECURSIVE, path: SPACED_SCRIPT, line: RM_HOME },
    ]);
  });

  test("a file whose path cannot be read is still read, as a script", () => {
    const diff = [
      "diff --git a/one two b/three four",
      "@@ -1 +1,3 @@",
      " echo start",
      `+${RM_HOME}`,
      `+${PSQL_LINE}`,
    ].join("\n");
    expect(assessDiffRisk(diff).reasons).toEqual([
      { kind: RECURSIVE, path: UNREAD, line: RM_HOME },
      { kind: LIVE_DATA, path: UNREAD, line: PSQL_LINE },
    ]);
  });
});
