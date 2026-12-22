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
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { LOCAL_CLI_SELECTION_RELATIVE_PATH } from "@minsky/domain/configuration/local-cli-selection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  createPostgresClientWithOptionalTls,
  tlsDirectoryDeps,
} from "@minsky/domain/persistence/postgres-tls";
import { createDb } from "../services/reviewer/src/db/client";
import { applyMigrations, verifyMigrations } from "../services/reviewer/src/db/migrate";
import {
  docker,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const ROOT = resolve(import.meta.dir, "..");
const IMAGE = "pgvector/pgvector:pg17";
const OPERATOR = "postgres";
const MIGRATE = "minsky_migrate";
const BACKUP = "minsky_backup";
const PROGRAMS = [
  "minsky_cli",
  "minsky_mcp",
  "minsky_cockpit",
  "minsky_native_ops",
  "minsky_ops",
  "minsky_native_reviewer",
  "minsky_reviewer",
];
// pg_hba.conf as deploy/minikube/migration.ts writes it.
const CERTIFICATE = "all scram-sha-256 clientcert=verify-full";
const HBA = `local all postgres peer
hostssl replication ${BACKUP} ${CERTIFICATE}
hostssl ${OPERATOR} ${BACKUP} ${CERTIFICATE}
hostssl minsky +minsky_clients ${CERTIFICATE}
host all all all reject
`;
/** SQLSTATE of a missing right, and of a refused login. */
const FORBIDDEN = "42501";
const REFUSED = ["28000", "28P01"];

const home = mkdtempSync(join(realpathSync(tmpdir()), "db-logins-"));
const clients = join(home, "clients");
const handle = newHandle("db-logins");
let container = "";
let port = 0;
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

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function command(cmd: string[]): string {
  const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (!result.success) throw new Error(`${cmd[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** As the operator on the server's own socket, which is how logins.sql is meant to run. */
function operator(sql: string, { database = "minsky", file = false } = {}): string {
  const psql = ["psql", "-X", "-U", OPERATOR, "-d", database, "-v", "ON_ERROR_STOP=1", "-qAt"];
  const run = ["docker", "exec", "-u", OPERATOR, container, ...psql, file ? "-f" : "-c", sql];
  return command(run);
}

function certificate(name: string, dir: string, san?: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = join(dir, "tls.key");
  const request = join(dir, "request");
  const crt = join(dir, "tls.crt");
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  command([
    "openssl",
    "req",
    "-new",
    ...ec,
    "-keyout",
    key,
    "-out",
    request,
    "-subj",
    `/CN=${name}`,
  ]);
  const extensions = join(dir, "extensions");
  writeFileSync(extensions, san ? `subjectAltName=${san}\n` : "extendedKeyUsage=clientAuth\n");
  const ca = ["-CA", join(home, "ca.crt"), "-CAkey", join(home, "ca.key"), "-CAcreateserial"];
  const sign = ["-days", "1", "-extfile", extensions, "-out", crt];
  command(["openssl", "x509", "-req", "-in", request, ...ca, ...sign]);
  rmSync(request);
  rmSync(extensions);
  cpSync(join(home, "ca.crt"), join(dir, "ca.crt"));
  for (const file of readdirSync(dir)) chmodSync(join(dir, file), 0o600);
}

const passwordOf = (login: string): string => readFileSync(join(clients, login, "pass"), "utf8");

function urlOf(login: string, password = passwordOf(login), database = "minsky"): string {
  const url = new URL(`postgres://127.0.0.1:${port}/${database}?sslmode=verify-full`);
  url.username = login;
  url.password = password;
  return url.href;
}

function connect(
  login: string,
  { password = passwordOf(login), tls = login, database = "minsky" } = {}
) {
  const options = { max: 1, connect_timeout: 10, onnotice: () => {} };
  const deps = tlsDirectoryDeps(join(clients, tls));
  const url = urlOf(login, password, database);
  return createPostgresClientWithOptionalTls(postgres, url, options, deps);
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

/** Copy a migration folder without its newest `drop` entries, plus an optional new one. */
function migrationsCopy(source: string, target: string, drop: number, extra?: string): string {
  mkdirSync(join(target, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync(join(ROOT, source, "meta/_journal.json"), "utf8")) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  journal.entries = journal.entries.slice(0, journal.entries.length - drop);
  for (const { tag } of journal.entries) {
    cpSync(join(ROOT, source, `${tag}.sql`), join(target, `${tag}.sql`));
  }
  const bootstrap = join(ROOT, source, "bootstrap");
  if (source.startsWith("packages")) {
    cpSync(bootstrap, join(target, "bootstrap"), { recursive: true });
  }
  if (extra) {
    const last = journal.entries.at(-1);
    assert(last, "empty journal");
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: "9999_later" });
    writeFileSync(join(target, "9999_later.sql"), extra);
  }
  writeFileSync(join(target, "meta/_journal.json"), JSON.stringify(journal));
  return target;
}

/** A program started by hand: its own process, this run's HOME, and nothing inherited. */
function program(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
    cwd: ROOT,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      MINSKY_STATE_DIR: join(home, ".local/state/minsky"),
      PATH: process.env.PATH ?? "",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const login of readdirSync(clients)) {
    assert(!output.includes(passwordOf(login)), `${args.join(" ")} printed a password`);
  }
  return { ok: result.success, output };
}

const MINSKY_TREE = "packages/domain/src/storage/migrations/pg";
const REVIEWER_TREE = "services/reviewer/migrations/pg";
const LATER = `CREATE TABLE "later_table" ("id" serial PRIMARY KEY, "note" text);`;

async function prepare(): Promise<void> {
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const ca = ["-keyout", join(home, "ca.key"), "-out", join(home, "ca.crt")];
  command(["openssl", "req", "-x509", ...ec, ...ca, "-days", "1", "-subj", "/CN=test-ca"]);
  certificate("postgres", join(home, "server"), "DNS:localhost");
  for (const login of [...PROGRAMS, MIGRATE, BACKUP]) {
    certificate(login, join(clients, login));
    writeFileSync(join(clients, login, "pass"), crypto.randomUUID(), { mode: 0o600 });
  }

  // The state at the move: every table belongs to the superuser. One migration of each
  // kind is missing, to be applied later the way it happens after a merge.
  ({ id: container, port } = await startThrowawayPostgres(handle, "db-logins", OPERATOR, docker, {
    image: IMAGE,
  }));
  operator("CREATE DATABASE minsky", { database: OPERATOR });
  const trusted = `postgres://${OPERATOR}@127.0.0.1:${port}/minsky`;
  await quietly(() =>
    runPostgresSchemaMigrations(trusted, {
      dryRun: false,
      migrationsFolder: migrationsCopy(MINSKY_TREE, join(home, "minsky-old"), 1),
    })
  );
  const reviewer = createDb(trusted);
  const reviewerFolder = migrationsCopy(REVIEWER_TREE, join(home, "reviewer-old"), 1);
  await quietly(() => applyMigrations(reviewer, reviewerFolder));
  await reviewer.$client.end({ timeout: 5 });
  // The real database has these two tables, and a freshly created one does not.
  for (const tag of ["0039_agent_transcript_attachments", "0038_principal_corpus_embeddings"]) {
    const file = `${container}:/${tag}.sql`;
    command(["docker", "cp", join(ROOT, MINSKY_TREE, `${tag}.sql`), file]);
    operator(`/${tag}.sql`, { file: true });
  }
  operator("ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY");
  operator(`INSERT INTO public.tasks (id, title, status) VALUES ('mt#1', 'generated', 'TODO')`);

  command(["docker", "cp", join(ROOT, "deploy/minikube/logins.sql"), `${container}:/logins.sql`]);
  operator("/logins.sql", { file: true });
  operator("/logins.sql", { file: true });
  for (const login of [...PROGRAMS, MIGRATE, BACKUP]) {
    operator(`ALTER ROLE ${login} PASSWORD '${passwordOf(login)}'`);
  }

  writeFileSync(join(home, "server", "pg_hba.conf"), HBA);
  command(["docker", "cp", join(home, "server"), `${container}:/tls`]);
  command(["docker", "exec", container, "chown", "-R", "postgres:postgres", "/tls"]);
  operator("ALTER SYSTEM SET ssl_ca_file = '/tls/ca.crt'");
  operator("ALTER SYSTEM SET ssl_cert_file = '/tls/tls.crt'");
  operator("ALTER SYSTEM SET ssl_key_file = '/tls/tls.key'");
  operator("ALTER SYSTEM SET ssl = 'on'");
  // A restart would lose the data, which is in memory. A reload is enough for all of this.
  const data = operator("SHOW hba_file");
  command(["docker", "exec", "-u", OPERATOR, container, "cp", "/tls/pg_hba.conf", data]);
  operator("SELECT pg_reload_conf()");
  for (let i = 0; i < 50 && operator("SHOW ssl") !== "on"; i++) await Bun.sleep(100);
  const rules = operator("SELECT count(*), count(error) FROM pg_hba_file_rules");
  assert(operator("SHOW ssl") === "on" && rules === "5|0", `the test server is wrong: ${rules}`);
}

/** The migration code prints its plan, every statement and every notice. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log } = console;
  const write = process.stdout.write;
  console.log = () => {};
  process.stdout.write = () => true;
  try {
    return await run();
  } finally {
    console.log = log;
    process.stdout.write = write;
  }
}

async function checkLogin(login: string): Promise<string> {
  await expectRefusedLogin("a wrong password", connect(login, { password: "wrong" }));
  const other = login === "minsky_cli" ? "minsky_mcp" : "minsky_cli";
  await expectRefusedLogin("the certificate of another login", connect(login, { tls: other }));
  const plain = { host: "127.0.0.1", port, database: "minsky", username: login, max: 1 };
  const password = passwordOf(login);
  await expectRefusedLogin("a connection without TLS", postgres({ ...plain, password }));
  const ca = readFileSync(join(home, "ca.crt"), "utf8");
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
  const selection = join(home, LOCAL_CLI_SELECTION_RELATIVE_PATH);
  mkdirSync(join(home, ".local/state/minsky"), { recursive: true, mode: 0o700 });
  const entry = (login: string) => ({
    tlsDir: join(clients, login),
    passwordFile: join(clients, login, "pass"),
  });
  const cli = { version: 1, mode: "cli", port, database: "minsky", ...entry("minsky_cli") };
  const select = (value: object) =>
    writeFileSync(selection, JSON.stringify(value), { mode: 0o600 });
  const migrate = ["src/cli.ts", "persistence", "migrate"];
  const applied = () => operator("SELECT count(*) FROM drizzle.__drizzle_migrations");

  await check("persistence migrate without the migration login only previews", () => {
    select(cli);
    const before = applied();
    const preview = program([...migrate, "--dry-run"]);
    assert(preview.ok && preview.output.includes("1 pending"), preview.output);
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
  await check("persistence migrate applies a merged migration as minsky_migrate", () => {
    const before = Number(applied());
    const run = program([...migrate, "--execute"]);
    assert(run.ok, run.output);
    assert(Number(applied()) === before + 1, "the migration was not applied");
    return "from the command line";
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
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: join(clients, "minsky_mcp"),
    };
    rmSync(selection);
    const own = program(["-e", code], env);
    assert(own.output.includes(FORBIDDEN), own.output);
    select({ ...cli, migrate: entry(MIGRATE) });
    const run = program(["-e", code], env);
    assert(run.ok && run.output.includes(`migration: ${MIGRATE}`), run.output);
    return "its own login is refused";
  });

  const reviewerStart = async () => {
    const login = "minsky_native_reviewer";
    const db = createDb(urlOf(login), tlsDirectoryDeps(join(clients, login)));
    try {
      return await verifyMigrations(db).then(
        () => "ready",
        (error) => getLoggableErrorSummary(error)
      );
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  };
  await check("the Reviewer's migrations go through minsky_migrate", async () => {
    const pending = await reviewerStart();
    assert(pending.includes("1 pending"), `expected one pending migration: ${pending}`);
    const run = program(["services/reviewer/scripts/migrate.ts"]);
    assert(run.ok && run.output.includes(`Login: ${MIGRATE}`), run.output);
    const after = await reviewerStart();
    assert(after === "ready", after);
    return "its start refuses a pending one, the script applies it, then it starts";
  });

  await check("a table from a later migration works without logins.sql", async () => {
    const folder = migrationsCopy(MINSKY_TREE, join(home, "minsky-new"), 0, LATER);
    const tlsDir = join(clients, MIGRATE);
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
  preflight(docker, IMAGE);
} catch (error) {
  console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
  process.exit(0);
}
try {
  await prepare();
  for (const login of [...PROGRAMS, MIGRATE]) await check(login, () => checkLogin(login));
  await check(BACKUP, async () => {
    await expectRefusedLogin("the application database", connect(BACKUP));
    const rights = operator(
      `SELECT rolreplication, rolsuper, pg_has_role('${BACKUP}', 'pg_read_all_settings', 'USAGE') FROM pg_roles WHERE rolname = '${BACKUP}'`
    );
    assert(rights === "t|f|t", `unexpected rights ${rights}`);
    await using(connect(BACKUP, { database: OPERATOR }), async (sql) => {
      const [setting] = await sql`SELECT current_setting('data_directory') AS directory`;
      assert(setting?.directory, "the server settings are not readable");
    });
    return "replication and server settings only, no application data";
  });
  await checkMigrations();
} catch (error) {
  failures++;
  console.error(`FAIL  ${getLoggableErrorSummary(error)}`);
} finally {
  removeThrowawayPostgres(handle);
  rmSync(home, { recursive: true, force: true });
}
console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
