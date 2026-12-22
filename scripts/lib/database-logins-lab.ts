/**
 * A throwaway Postgres with the logins of deploy/minikube/logins.sql, for the scripts that
 * check them (mt#5992, mt#6014). The server demands what the chart demands: TLS, a client
 * certificate that names the login, and its password. All data is generated.
 *
 * One lab per process: `startLab()` fills `lab`, and `stopLab()` removes the container and
 * the private folder.
 */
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
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  createPostgresClientWithOptionalTls,
  tlsDirectoryDeps,
} from "@minsky/domain/persistence/postgres-tls";
import { createDb } from "../../services/reviewer/src/db/client";
import { applyMigrations } from "../../services/reviewer/src/db/migrate";
import {
  docker,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Handle,
} from "./throwaway-postgres";

export const ROOT = resolve(import.meta.dir, "../..");
export const IMAGE = "pgvector/pgvector:pg17";
const OPERATOR = "postgres";
export const MIGRATE = "minsky_migrate";
export const BACKUP = "minsky_backup";
export const PROGRAMS = [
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
export const MINSKY_TREE = "packages/domain/src/storage/migrations/pg";
export const REVIEWER_TREE = "services/reviewer/migrations/pg";

const home = mkdtempSync(join(realpathSync(tmpdir()), "db-logins-"));
export const lab = {
  /** Private folder of this run. Programs get it as HOME. */
  home,
  /** One folder per login with ca.crt, tls.crt, tls.key and pass, as the install command makes. */
  clients: join(home, "clients"),
  container: "",
  port: 0,
};
let handle: Handle | undefined;

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function command(cmd: string[]): string {
  const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (!result.success) throw new Error(`${cmd[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** As the operator on the server's own socket, which is how logins.sql is meant to run. */
export function operator(sql: string, { database = "minsky", file = false } = {}): string {
  const psql = ["psql", "-X", "-U", OPERATOR, "-d", database, "-v", "ON_ERROR_STOP=1", "-qAt"];
  const run = ["docker", "exec", "-u", OPERATOR, lab.container, ...psql, file ? "-f" : "-c", sql];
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

export const passwordOf = (login: string): string =>
  readFileSync(join(lab.clients, login, "pass"), "utf8");

export function urlOf(login: string, password = passwordOf(login), database = "minsky"): string {
  const url = new URL(`postgres://127.0.0.1:${lab.port}/${database}?sslmode=verify-full`);
  url.username = login;
  url.password = password;
  return url.href;
}

export function connect(
  login: string,
  { password = passwordOf(login), tls = login, database = "minsky" } = {}
) {
  const options = { max: 1, connect_timeout: 10, onnotice: () => {} };
  const deps = tlsDirectoryDeps(join(lab.clients, tls));
  const url = urlOf(login, password, database);
  return createPostgresClientWithOptionalTls(postgres, url, options, deps);
}

/** Copy a migration folder without its newest `drop` entries, plus an optional new one. */
export function migrationsCopy(
  source: string,
  target: string,
  drop: number,
  extra?: string
): string {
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

/** Throws when Docker or the image is missing. */
export const labPreflight = (): void => preflight(docker, IMAGE);

export function stopLab(): void {
  if (handle) removeThrowawayPostgres(handle);
  rmSync(home, { recursive: true, force: true });
}

/**
 * Start the server in the state of the move: every table belongs to the superuser, and then
 * logins.sql runs twice. `reviewerPending` leaves out the newest Reviewer migrations, to be
 * applied later the way it happens after a merge.
 */
export async function startLab({ reviewerPending = 0 } = {}): Promise<void> {
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const ca = ["-keyout", join(home, "ca.key"), "-out", join(home, "ca.crt")];
  command(["openssl", "req", "-x509", ...ec, ...ca, "-days", "1", "-subj", "/CN=test-ca"]);
  certificate("postgres", join(home, "server"), "DNS:localhost");
  for (const login of [...PROGRAMS, MIGRATE, BACKUP]) {
    certificate(login, join(lab.clients, login));
    writeFileSync(join(lab.clients, login, "pass"), crypto.randomUUID(), { mode: 0o600 });
  }

  handle = newHandle("db-logins");
  const server = await startThrowawayPostgres(handle, "db-logins", OPERATOR, docker, {
    image: IMAGE,
  });
  lab.container = server.id;
  lab.port = server.port;
  operator("CREATE DATABASE minsky", { database: OPERATOR });
  const trusted = `postgres://${OPERATOR}@127.0.0.1:${lab.port}/minsky`;
  await quietly(() => runPostgresSchemaMigrations(trusted, { dryRun: false }));
  const reviewer = createDb(trusted);
  const reviewerFolder = migrationsCopy(REVIEWER_TREE, join(home, "reviewer-old"), reviewerPending);
  await quietly(() => applyMigrations(reviewer, reviewerFolder));
  await reviewer.$client.end({ timeout: 5 });
  operator("ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY");
  operator(`INSERT INTO public.tasks (id, title, status) VALUES ('mt#1', 'generated', 'TODO')`);

  command([
    "docker",
    "cp",
    join(ROOT, "deploy/minikube/logins.sql"),
    `${lab.container}:/logins.sql`,
  ]);
  operator("/logins.sql", { file: true });
  operator("/logins.sql", { file: true });
  for (const login of [...PROGRAMS, MIGRATE, BACKUP]) {
    operator(`ALTER ROLE ${login} PASSWORD '${passwordOf(login)}'`);
  }

  writeFileSync(join(home, "server", "pg_hba.conf"), HBA);
  command(["docker", "cp", join(home, "server"), `${lab.container}:/tls`]);
  command(["docker", "exec", lab.container, "chown", "-R", "postgres:postgres", "/tls"]);
  operator("ALTER SYSTEM SET ssl_ca_file = '/tls/ca.crt'");
  operator("ALTER SYSTEM SET ssl_cert_file = '/tls/tls.crt'");
  operator("ALTER SYSTEM SET ssl_key_file = '/tls/tls.key'");
  operator("ALTER SYSTEM SET ssl = 'on'");
  // A restart would lose the data, which is in memory. A reload is enough for all of this.
  const data = operator("SHOW hba_file");
  command(["docker", "exec", "-u", OPERATOR, lab.container, "cp", "/tls/pg_hba.conf", data]);
  operator("SELECT pg_reload_conf()");
  for (let i = 0; i < 50 && operator("SHOW ssl") !== "on"; i++) await Bun.sleep(100);
  const rules = operator("SELECT count(*), count(error) FROM pg_hba_file_rules");
  assert(operator("SHOW ssl") === "on" && rules === "5|0", `the test server is wrong: ${rules}`);
}

/** The migration code prints its plan, every statement and every notice. */
export async function quietly<T>(run: () => Promise<T>): Promise<T> {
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
