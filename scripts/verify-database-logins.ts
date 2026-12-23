#!/usr/bin/env bun
/**
 * Live check of the database logins in deploy/minikube/logins.sql (mt#5992), against a
 * throwaway Postgres container with generated data only. The server demands what the chart
 * demands: TLS, a client certificate that names the login, and its password.
 *
 *   bun scripts/verify-database-logins.ts
 *
 * One line per login: connected, wrong credentials refused, forbidden actions refused.
 * Then the way a schema change reaches the database after a merge: `persistence migrate`
 * and the Reviewer's migrate script as minsky_migrate, and a table that a later migration
 * creates, used by the other logins without a new run of logins.sql.
 *
 * Skips when Docker or the image is missing.
 */
import "reflect-metadata";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  SESSION_ADDRESS_VARIABLES,
} from "@minsky/domain/configuration/database-address";
import { LOCAL_CLI_SELECTION_RELATIVE_PATH } from "@minsky/domain/configuration/local-cli-selection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import { tlsDirectoryDeps } from "@minsky/domain/persistence/postgres-tls";
import { createDb, type ReviewerDb } from "../services/reviewer/src/db/client";
import { verifyMigrations } from "../services/reviewer/src/db/migrate";
import { minskyEnvironment } from "../src/utils/test-utils/isolated-services";
import {
  assert,
  BACKUP,
  command,
  connect,
  lab,
  labPreflight,
  MIGRATE,
  migrationsCopy,
  MINSKY_TREE,
  operator,
  passwordOf,
  PROGRAMS,
  quietly,
  ROOT,
  startLab,
  stopLab,
  urlOf,
} from "./lib/database-logins-lab";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

/** SQLSTATE of a missing right, and of a refused login. */
const FORBIDDEN = "42501";
const REFUSED = ["28000", "28P01"];

let failures = 0;

async function check(label: string, run: () => unknown): Promise<void> {
  try {
    const note = await run();
    console.log(`PASS  ${label}${typeof note === "string" ? `: ${note}` : ""}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${label}: ${getLoggableErrorSummary(error)}`);
  }
}

async function codeOf(attempt: PromiseLike<unknown>): Promise<string> {
  try {
    await attempt;
    return "allowed";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? error);
  }
}

async function using<T>(client: postgres.Sql, run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  try {
    return await run(client);
  } finally {
    await client.end({ timeout: 5 });
  }
}

async function expectRefusedLogin(what: string, client: postgres.Sql): Promise<void> {
  const code = await using(client, (sql) => codeOf(sql`SELECT 1`));
  assert(REFUSED.includes(code), `${what} was not refused (${code})`);
}

async function expectForbidden(sql: postgres.Sql, statement: string): Promise<void> {
  const code = await codeOf(sql.begin((tx) => tx.unsafe(statement)));
  assert(code === FORBIDDEN, `not forbidden (${code}): ${statement}`);
}

/** A program started by hand: its own process, this run's HOME, and nothing inherited. */
function program(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
    cwd: ROOT,
    env: minskyEnvironment(lab.home, process.env, env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const login of readdirSync(lab.clients)) {
    assert(!output.includes(passwordOf(login)), `${args.join(" ")} printed a password`);
  }
  return { ok: result.success, output };
}

const LATER = `CREATE TABLE "later_table" ("id" serial PRIMARY KEY, "note" text);`;

async function checkLogin(login: string): Promise<string> {
  await expectRefusedLogin("a wrong password", connect(login, { password: "wrong" }));
  const other = login === "minsky_cli" ? "minsky_mcp" : "minsky_cli";
  await expectRefusedLogin("the certificate of another login", connect(login, { tls: other }));
  const plain = { host: "127.0.0.1", port: lab.port, database: "minsky", username: login, max: 1 };
  const password = passwordOf(login);
  await expectRefusedLogin("a connection without TLS", postgres({ ...plain, password }));
  const ca = readFileSync(join(lab.home, "ca.crt"), "utf8");
  const ssl = { ca, servername: "localhost" };
  await expectRefusedLogin("a missing certificate", postgres({ ...plain, password, ssl }));

  return using(connect(login), async (sql) => {
    const [me] = await sql`
      SELECT current_user AS name, s.ssl, s.client_dn FROM pg_stat_ssl s WHERE pid = pg_backend_pid()`;
    assert(me?.name === login && me.ssl && me.client_dn === `/CN=${login}`, "wrong identity");
    const [ledger] = await sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    assert(ledger?.n > 0, "the applied migrations are not readable");
    // What the vector storage runs when a program starts.
    await sql`CREATE EXTENSION IF NOT EXISTS vector`;
    if (login === MIGRATE) return "connected, wrong credentials refused";

    const [tasks] = await sql`SELECT count(*)::int AS n FROM public.tasks`;
    assert(tasks?.n === 1, "tasks are not readable");
    const forbidden = [
      "CREATE TABLE public.mine (n int)",
      "CREATE TEMP TABLE mine (n int)",
      "CREATE SCHEMA mine",
      "ALTER TABLE public.tasks ADD COLUMN mine int",
      "DROP TABLE public.tasks",
      "TRUNCATE public.tasks",
      "DELETE FROM public.system_events",
      "DELETE FROM drizzle.__drizzle_migrations",
      "GRANT minsky_migrate TO minsky_cli",
      "SET ROLE minsky_migrate",
      ...(login === "minsky_mcp" ? [] : ["SELECT 1 FROM public.oauth_access_tokens"]),
      ...(login === "minsky_cockpit" ? [] : ["SELECT 1 FROM public.cockpit_passkeys"]),
      ...(login.endsWith("reviewer")
        ? ["DELETE FROM public.tasks", "SELECT 1 FROM public.capacity_accounts"]
        : ["UPDATE public.reviewer_findings SET id = id"]),
      ...(login === "minsky_ops" ? ["UPDATE public.tasks SET title = title"] : []),
    ];
    for (const statement of forbidden) await expectForbidden(sql, statement);
    return `connected, wrong credentials refused, ${forbidden.length} forbidden actions refused`;
  });
}

async function checkMigrations(): Promise<void> {
  const selection = join(lab.home, LOCAL_CLI_SELECTION_RELATIVE_PATH);
  mkdirSync(join(lab.home, ".local/state/minsky"), { recursive: true, mode: 0o700 });
  const entry = (login: string) => ({
    tlsDir: join(lab.clients, login),
    passwordFile: join(lab.clients, login, "pass"),
  });
  const cli = {
    version: 1,
    mode: "cli",
    port: lab.port,
    database: "minsky",
    ...entry("minsky_cli"),
  };
  const select = (value: object) =>
    writeFileSync(selection, JSON.stringify(value), { mode: 0o600 });
  const migrate = ["src/cli.ts", "persistence", "migrate"];
  const applied = () => operator("SELECT count(*) FROM drizzle.__drizzle_migrations");

  await check("persistence migrate without the migration login only previews", () => {
    select(cli);
    const before = applied();
    const preview = program([...migrate, "--dry-run"]);
    assert(preview.ok && preview.output.includes("0 pending"), preview.output);
    const run = program([...migrate, "--execute"]);
    assert(!run.ok && run.output.includes('no "migrate" login'), run.output);
    assert(applied() === before, "the database changed");
  });
  await check("persistence migrate uses the address in the environment, not the selection", () => {
    select({ ...cli, migrate: entry(MIGRATE) });
    const before = applied();
    // Nothing listens there, so reaching it is an error that names the port.
    const url = "postgres://someone@127.0.0.1:1/other";
    const run = program([...migrate, "--execute"], {
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: url,
    });
    assert(!run.ok && run.output.includes("127.0.0.1:1"), run.output);
    assert(applied() === before, "the database changed");
  });
  // With nothing pending it still runs CREATE SCHEMA, which every other login is refused.
  await check("persistence migrate --execute connects as minsky_migrate", () => {
    const run = program([...migrate, "--execute"]);
    assert(run.ok && run.output.includes(`migration: ${MIGRATE}`), run.output);
  });
  await check("the Minsky server's own process migrates with the same login", () => {
    const code = `import "reflect-metadata";
      const { setupConfiguration } = await import("./packages/domain/src/config-setup");
      await setupConfiguration();
      const m = await import("./packages/domain/src/persistence/migration-operations");
      await m.runSchemaMigrationsForConfiguredBackend({ dryRun: false });
      process.exit(0);`;
    const env = {
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: urlOf("minsky_mcp"),
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: join(lab.clients, "minsky_mcp"),
    };
    rmSync(selection);
    const own = program(["-e", code], env);
    assert(own.output.includes(FORBIDDEN), own.output);
    select({ ...cli, migrate: entry(MIGRATE) });
    const run = program(["-e", code], env);
    assert(run.ok && run.output.includes(`migration: ${MIGRATE}`), run.output);
    return "its own login is refused";
  });

  const asReviewer = async <T>(login: string, work: (db: ReviewerDb) => Promise<T>) => {
    const db = createDb(urlOf(login), tlsDirectoryDeps(join(lab.clients, login)));
    try {
      return await work(db);
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  };
  const reviewerStart = () =>
    asReviewer("minsky_native_reviewer", (db) =>
      verifyMigrations(db).then(
        () => "ready",
        (error) => getLoggableErrorSummary(error)
      )
    );
  await check("a new Reviewer image can be tried before its migration", async () => {
    const found = await asReviewer("minsky_reviewer", (db) =>
      verifyMigrations(db, undefined, "accept")
    );
    assert(found.pending === 1, `expected one pending migration: ${JSON.stringify(found)}`);
    return "as minsky_reviewer, which only counts it";
  });
  await check("the Reviewer's migrations follow every variable that names a database", async () => {
    // A selection file is there, and its database has one migration pending.
    const ledger = "SELECT count(*) FROM drizzle.__drizzle_migrations_reviewer";
    const before = operator(ledger);
    const other = newHandle("db-named");
    try {
      const server = await startThrowawayPostgres(other, "db-named", "postgres");
      const url = `postgres://postgres@127.0.0.1:${server.port}/postgres`;
      for (const script of ["migrate.ts", "reconcile-schema.ts"]) {
        for (const name of ALL_DATABASE_ADDRESS_VARIABLES) {
          const run = program([`services/reviewer/scripts/${script}`, "--execute"], {
            [name]: url,
          });
          assert(
            operator(ledger) === before,
            `${script} with ${name} changed the selected database`
          );
          assert(run.ok, `${script} with ${name}: ${run.output}`);
        }
      }
      const psql = ["docker", "exec", server.id, "psql", "-U", "postgres", "-Atc", ledger];
      assert(Number(command(psql)) > Number(before), "the named database was not migrated");
      // The refusals. Nothing here names the database to migrate, or two variables do.
      const refused = (script: string, env: Record<string, string>) => {
        const what = `${script} with ${Object.keys(env).join(" and ")}`;
        const run = program([`services/reviewer/scripts/${script}`, "--execute"], env);
        assert(operator(ledger) === before, `${what} changed the selected database`);
        assert(!run.ok, `${what} was not refused`);
        assert(!run.output.includes("synthetic"), `${what} printed a password`);
      };
      const spoken = [...SESSION_ADDRESS_VARIABLES, "DATABASE_URL", "SOME_OTHER_DB"];
      for (const name of spoken) refused("migrate.ts", { [name]: url });
      // The driver would take the user name for the database here.
      refused("migrate.ts", { PG_URL: url.replace(/\/postgres$/, "") });
      for (const script of ["migrate.ts", "reconcile-schema.ts"]) {
        refused(script, {
          MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING: url,
          MINSKY_POSTGRES_URL: urlOf(MIGRATE),
        });
        const unreadable = url.replace("postgres://postgres@", "postgres:synthetic@");
        refused(script, { MINSKY_POSTGRES_URL: unreadable });
      }
      return "the named one is migrated, the selected one never, and anything unclear is refused";
    } finally {
      removeThrowawayPostgres(other);
    }
  });
  await check("the Reviewer's migrations go through minsky_migrate", async () => {
    const pending = await reviewerStart();
    assert(pending.includes("1 pending"), `expected one pending migration: ${pending}`);
    const run = program(["services/reviewer/scripts/migrate.ts"]);
    assert(run.ok && run.output.includes(`Login: ${MIGRATE}`), run.output);
    const after = await reviewerStart();
    assert(after === "ready", after);
    // With nothing pending it still runs CREATE SCHEMA, which every other login is refused.
    const repair = program(["services/reviewer/scripts/reconcile-schema.ts", "--execute"], {
      MINSKY_PERSISTENCE_POSTGRES_URL: urlOf("minsky_reviewer"),
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: join(lab.clients, "minsky_reviewer"),
    });
    assert(repair.ok && repair.output.includes("apply-completed"), repair.output);
    return "its start refuses a pending one, the script applies it, then it starts; the repair script gets the same login";
  });
  // As `migrate` in deploy/minikube/chart.ts: the address and certificate of the login come
  // from the environment, and there is no selection file. With nothing pending the script
  // still runs CREATE SCHEMA, which every other login is refused.
  await check("the init container in Minikube migrates with the same login", () => {
    const pod = (login: string) =>
      program(["services/reviewer/scripts/migrate.ts"], {
        HOME: join(lab.home, "pod"),
        MINSKY_PERSISTENCE_POSTGRES_URL: urlOf(login),
        MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: join(lab.clients, login),
      });
    const migrated = pod(MIGRATE);
    assert(migrated.ok, migrated.output);
    assert(!pod("minsky_reviewer").ok, "the Reviewer's own login was not refused");
    return "the Reviewer's own login is refused";
  });

  await check("a table from a later migration works without logins.sql", async () => {
    const folder = migrationsCopy(MINSKY_TREE, join(lab.home, "minsky-new"), 0, LATER);
    const tlsDir = join(lab.clients, MIGRATE);
    await quietly(() =>
      runPostgresSchemaMigrations(urlOf(MIGRATE), {
        dryRun: false,
        migrationsFolder: folder,
        tlsDir,
      })
    );
    const users = PROGRAMS.filter((login) => login !== "minsky_ops");
    for (const login of users) {
      await using(connect(login), async (sql) => {
        await sql`INSERT INTO public.later_table (note) VALUES (${login})`;
        await sql`UPDATE public.later_table SET note = note || '!' WHERE note = ${login}`;
        const rows = await sql`DELETE FROM public.later_table RETURNING note`;
        assert(rows[0]?.note === `${login}!`, `${login} did not read its own row`);
      });
    }
    await using(connect("minsky_ops"), (sql) =>
      expectForbidden(sql, "SELECT 1 FROM public.later_table")
    );
    return `read, add, change and delete for ${users.length} logins, nothing for minsky_ops`;
  });
  await check("running logins.sql again narrows that table and keeps it usable", async () => {
    operator("/logins.sql", { file: true });
    for (const login of ["minsky_cli", "minsky_mcp", "minsky_cockpit"]) {
      await using(connect(login), async (sql) => {
        await sql`INSERT INTO public.later_table (note) VALUES (${login})`;
        await expectForbidden(sql, "DELETE FROM public.later_table");
      });
    }
    await using(connect("minsky_reviewer"), (sql) =>
      expectForbidden(sql, "SELECT 1 FROM public.later_table")
    );
  });
}

try {
  labPreflight();
} catch (error) {
  console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
  process.exit(0);
}
try {
  await startLab({ reviewerPending: 1 });
  for (const login of [...PROGRAMS, MIGRATE]) await check(login, () => checkLogin(login));
  await check(BACKUP, async () => {
    await expectRefusedLogin("the application database", connect(BACKUP));
    const rights = operator(
      `SELECT rolreplication, rolsuper, pg_has_role('${BACKUP}', 'pg_read_all_settings', 'USAGE') FROM pg_roles WHERE rolname = '${BACKUP}'`
    );
    assert(rights === "t|f|t", `unexpected rights ${rights}`);
    await using(connect(BACKUP, { database: "postgres" }), async (sql) => {
      const [setting] = await sql`SELECT current_setting('data_directory') AS directory`;
      assert(setting?.directory, "the server settings are not readable");
    });
    return "replication and server settings only, no application data";
  });
  await check("minsky_ops files a task and cannot change or delete one", () =>
    using(connect("minsky_ops"), async (sql) => {
      // As minskyTaskBackend.ts writes a new task, in one transaction.
      await sql.begin(async (tx) => {
        await tx.unsafe(`INSERT INTO public.tasks (id, title, status)
          VALUES ('mt#2', 'filed', 'TODO') ON CONFLICT DO NOTHING RETURNING id`);
        await tx.unsafe(`INSERT INTO public.task_specs (task_id, content) VALUES ('mt#2', 'text')
          ON CONFLICT (task_id) DO UPDATE SET content = 'text'`);
      });
      const forbidden = [
        "UPDATE public.tasks SET title = 'x'",
        "DELETE FROM public.tasks",
        "UPDATE public.task_specs SET content = 'x'",
        "DELETE FROM public.task_specs",
        `INSERT INTO public.task_specs (task_id, content) VALUES ('mt#2', 'x')
          ON CONFLICT (task_id) DO UPDATE SET content = 'x'`,
      ];
      for (const statement of forbidden) await expectForbidden(sql, statement);
      const [spec] = await sql`SELECT content FROM public.task_specs WHERE task_id = 'mt#2'`;
      assert(spec?.content === "text", "the text of the task changed");
    })
  );
  // The trigger holds only that login back.
  await check("minsky_cli still changes a task's text", () =>
    using(connect("minsky_cli"), async (sql) => {
      const rows = await sql`
        UPDATE public.task_specs SET content = 'new' WHERE task_id = 'mt#2' RETURNING task_id`;
      assert(rows.length === 1, "the text was not changed");
    })
  );
  await checkMigrations();
} catch (error) {
  failures++;
  console.error(`FAIL  ${getLoggableErrorSummary(error)}`);
} finally {
  stopLab();
}
console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
