#!/usr/bin/env bun
/**
 * Rehearses BACKUP.md on generated data in throwaway containers with fixed limits.
 *
 * The database runs with the settings, access rules and TLS that the chart renders. The
 * backup runs from backup.compose.yaml. A client writes the whole time and keeps its own
 * list of acknowledged writes, which every restore is compared with.
 *
 *   bun backup-rehearsal.ts                       print the plan
 *   bun backup-rehearsal.ts --execute [phase...]  run every phase, or only these
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { migration } from "./migration";
import type { Report, Status } from "./backup";

const PHASES = ["stop", "fail", "sleep", "limit", "idle", "interrupt", "crash", "full"] as const;
type Phase = (typeof PHASES)[number];
const IMAGE = "minsky-backup:local";
const HOST = "postgres.local-minsky.svc.cluster.local";
const DATA = "/var/lib/postgresql/data";
const LAB = "mt5790-lab";
const DB = `${LAB}-db`;
const WRITER = `${LAB}-writer`;
const MIB = 1024 ** 2;
const SEGMENT = 16 * MIB;
/** A record that continues in the next change file is not complete yet. None here is longer. */
const RECORD = 64 * 1024;
/** Small, so that a stopped backup passes it within a minute. The chart sets 8 GB. */
const KEEP_MIB = 256;
const MAX_WAL_MIB = 128;
/** Four looks thirty seconds apart, and the time the looks take. */
const WARN_SECONDS = 150;
const SLEEP_SECONDS = 330;

const root = mkdtempSync(`${tmpdir()}/${LAB}-`);
const began = performance.now();
const results: Record<string, unknown> = {};
let settings: string[] = [];

const seconds = (since: number) => Math.round((performance.now() - since) / 100) / 10;
const say = (text: string) =>
  process.stdout.write(`[${seconds(began).toFixed(1).padStart(7)}s] ${text}\n`);

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw Error(`FAILED: ${what}`);
  say(`ok: ${what}`);
}

function sh(argv: string[], options: { input?: string; allow?: boolean; env?: object } = {}) {
  const done = Bun.spawnSync(argv, {
    stdin: options.input === undefined ? "ignore" : Buffer.from(options.input),
    env: { ...process.env, ...options.env },
    timeout: 1200_000,
  });
  if (done.exitCode !== 0 && !options.allow)
    throw Error(`${argv.slice(0, 4).join(" ")} failed: ${done.stderr.toString().slice(-2000)}`);
  return done.stdout.toString().trim();
}
const docker = (...args: string[]) => sh(["docker", ...args]);
const sql = (text: string, database = "minsky") =>
  sh(["docker", "exec", "-i", DB, "psql", "-XwAtq", "-U", "postgres", "-d", database], {
    input: `\\set ON_ERROR_STOP on\n${text}`,
  });

async function until<T>(what: string, limit: number, probe: () => T | undefined | false) {
  const start = performance.now();
  for (;;) {
    const value = probe();
    if (value) {
      say(`ok: ${what} after ${seconds(start)}s`);
      return { value, took: seconds(start) };
    }
    if (seconds(start) > limit) throw Error(`FAILED: ${what} within ${limit}s`);
    await Bun.sleep(1000);
  }
}

const compose = (project: string, ...args: string[]) =>
  sh(
    [
      ...["docker", "compose", "-p", project, "-f", `${import.meta.dir}/backup.compose.yaml`],
      ...["-f", `${root}/${project}.yaml`, ...args],
    ],
    { env: { BACKUP_HOME: `${root}/${project}`, BACKUP_KEY: `${root}/key` } }
  );
const load = <T>(project: string, name: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(`${root}/${project}/state/${name}.json`, "utf8")) as T;
  } catch {
    return undefined;
  }
};
const status = (project = LAB) => load<Status>(project, "status");
const report = (project = LAB) => load<Report>(project, "report");

type Write = { id?: number; at: number; ms: number; position?: number; error?: string };
const writes = () =>
  readFileSync(`${root}/writes/log`, "utf8")
    .split("\n")
    .filter((line) => line.endsWith("}"))
    .map((line) => JSON.parse(line) as Write);
/** Every write since `from` was accepted, and none waited long. */
function writesWereFine(what: string, from: number) {
  const recent = writes().filter((w) => w.at >= from);
  const times = recent.map((w) => w.ms).sort((a, b) => a - b);
  const summary = {
    writes: recent.length,
    refused: recent.filter((w) => w.error).length,
    medianMs: times[Math.floor(times.length / 2)],
    p99Ms: times[Math.floor(times.length * 0.99)],
    slowestMs: times.at(-1),
  };
  results[`writes: ${what}`] = summary;
  say(`${what}: ${JSON.stringify(summary)}`);
  need(summary.writes > 0 && summary.refused === 0, `no write refused (${what})`);
}

function certificates() {
  const keys = `${root}/keys`;
  mkdirSync(keys);
  const ssl = (...args: string[]) => {
    const done = Bun.spawnSync(["openssl", ...args], { cwd: keys });
    if (done.exitCode !== 0) throw Error("openssl failed");
  };
  const request = ["req", "-newkey", "rsa:2048", "-nodes"];
  ssl(...request, "-x509", "-days", "2", "-subj", "/CN=lab", "-keyout", "ca.key", "-out", "ca.crt");
  writeFileSync(`${keys}/san`, `subjectAltName=DNS:${HOST}\n`);
  for (const [name, place] of [
    [HOST.slice(0, 60), `${root}/tls`],
    ["minsky_backup", `${root}/${LAB}/client`],
    ["minsky_cli", `${root}/cli`],
  ]) {
    mkdirSync(place, { recursive: true });
    ssl(...request, "-subj", `/CN=${name}`, "-keyout", `${place}/tls.key`, "-out", "csr");
    const sign = ["-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-extfile", "san"];
    ssl("x509", "-req", "-days", "2", "-in", "csr", ...sign, "-out", `${place}/tls.crt`);
    sh(["cp", `${keys}/ca.crt`, place]);
    chmodSync(`${place}/tls.key`, 0o600);
  }
}

const secret = () => crypto.randomUUID().replaceAll("-", "");
const passwords = { backup: secret(), cli: secret() };

/** Writes one row about every 20 ms and notes each answer outside the database. */
const WRITER_CODE = `import { SQL } from "bun";
import { appendFileSync, readFileSync } from "node:fs";
const read = (name) => readFileSync("/client/" + name, "utf8");
const db = new SQL({ hostname: "${HOST}", port: 5432, database: "minsky", username: "minsky_cli",
  password: "${passwords.cli}", max: 1, connectionTimeout: 10,
  tls: { ca: read("ca.crt"), cert: read("tls.crt"), key: read("tls.key"), serverName: "${HOST}" } });
for (;;) {
  const began = performance.now();
  const pad = Buffer.from(crypto.getRandomValues(new Uint8Array(4096))).toString("hex");
  const note = (value) => appendFileSync("/writes/log", JSON.stringify({ ...value, at: Date.now(),
    ms: Math.round((performance.now() - began) * 10) / 10 }) + "\\n");
  try {
    const [row] = await db\`INSERT INTO probe(pad) VALUES (\${pad})
      RETURNING id::float8, (pg_current_wal_lsn() - '0/0')::float8 AS position\`;
    note(row);
  } catch (error) { note({ error: String(error) }); }
  await Bun.sleep(20);
}`;

/** Starts the database on its volume with exactly what the chart renders, and a smaller limit. */
function bootDatabase(args: string[]) {
  docker(
    ...["run", "-d", "--name", DB, "--label=minsky.task=mt5790", "--cpus=2", "--memory=2g"],
    ...[`--volume=${DB}:${DATA}`, "--shm-size=256m", `--network=${LAB}`],
    ...[`--network-alias=${HOST}`, `--volume=${root}/config:/config:ro`],
    ...[`--volume=${root}/tls:/tls:ro`, "--entrypoint=postgres", IMAGE, ...args],
    ...["-c", `max_slot_wal_keep_size=${KEEP_MIB}MB`, "-c", `max_wal_size=${MAX_WAL_MIB}MB`]
  );
}

function createDatabase(gib: number) {
  const scope = ["--profile", "local-minsky", "--namespace", "local-minsky", "--mode", "prepare"];
  const images = ["db", "reviewer", "ops"].flatMap((r) => [`--${r}-image`, `lab-${r}:mt5790`]);
  const items = migration([...scope, ...images]).items;
  const pick = (kind: string, name: string) =>
    items.find((i) => i.kind === kind && i.metadata.name === name);
  mkdirSync(`${root}/config`);
  const { data } = pick("ConfigMap", "pg-config") as { data: Record<string, string> };
  for (const [name, text] of Object.entries(data)) writeFileSync(`${root}/config/${name}`, text);
  const args: string[] = pick("StatefulSet", "postgres")?.spec.template.spec.containers[0].args;
  need(!args.join(" ").includes("synchronous_standby_names"), "no commit waits for a backup");

  docker("network", "create", "--internal", `--label=minsky.task=mt5790`, LAB);
  docker("volume", "create", "--label=minsky.task=mt5790", DB);
  const limits = ["--label=minsky.task=mt5790", "--cpus=2", "--memory=2g", "--shm-size=256m"];
  const setup = `set -eu
initdb --no-locale --encoding=UTF8 --username=postgres --auth-local=trust -D ${DATA}/pgdata >/dev/null
pg_ctl -D ${DATA}/pgdata -o "-c listen_addresses= -c max_wal_size=${MAX_WAL_MIB}MB" -w start >/dev/null
psql -XwAtq -v ON_ERROR_STOP=1 -U postgres <<'SQL'
CREATE DATABASE minsky;
\\c minsky
CREATE EXTENSION vector;
CREATE ROLE minsky_clients NOLOGIN;
CREATE ROLE minsky_cli LOGIN PASSWORD '${passwords.cli}' IN ROLE minsky_clients;
CREATE ROLE minsky_backup LOGIN REPLICATION PASSWORD '${passwords.backup}';
GRANT pg_read_all_settings TO minsky_backup;
CREATE TABLE probe(id bigserial PRIMARY KEY, pad text);
GRANT INSERT, SELECT ON probe TO minsky_clients;
GRANT USAGE ON SEQUENCE probe_id_seq TO minsky_clients;
CREATE TABLE bulk(id int, at timestamptz DEFAULT now(), body text, embedding vector(16));
INSERT INTO bulk SELECT x, now(), (SELECT string_agg(md5(x::text || y), '') FROM generate_series(1, 60) y),
  array_fill(random()::real, ARRAY[16])::vector FROM generate_series(1, ${Math.round(gib * 470_000)}) x;
ALTER TABLE bulk ADD PRIMARY KEY (id);
SQL
pg_ctl -D ${DATA}/pgdata -m fast -w stop >/dev/null`;
  docker(
    ...["run", "--rm", "--name", `${LAB}-setup`, ...limits, `--volume=${DB}:${DATA}`],
    ...["--network=none", "--entrypoint=bash", IMAGE, "-c", setup]
  );
  return args;
}

function startWriter() {
  mkdirSync(`${root}/writes`);
  writeFileSync(`${root}/writes/writer.ts`, WRITER_CODE);
  docker(
    ...["run", "-d", "--name", WRITER, "--label=minsky.task=mt5790", `--network=${LAB}`],
    ...["--cpus=0.5", "--memory=256m", `--volume=${root}/writes:/writes`],
    ...[`--volume=${root}/cli:/client:ro`, "--entrypoint=bun", IMAGE, "/writes/writer.ts"]
  );
}

/** The real compose file, pointed at the lab's network and with a daily rhythm in hours. */
function configure(project: string, change: { hours?: number; floor?: number; archive?: string }) {
  const { hours = 24, floor = 1, archive } = change;
  const service = `
    networks: [lab]
    extra_hosts: !reset []
    environment: { PGPORT: "5432", BACKUP_EVERY_HOURS: "${hours}", BACKUP_FLOOR_GIB: "${floor}", BACKUP_RETRY_MINUTES: "0.2" }`;
  const volumes = archive ? `\n    volumes: ["${archive}:/archive"]` : "";
  writeFileSync(
    `${root}/${project}.yaml`,
    `services:
  backup:${service}${volumes}
  watch:${service}${volumes}
networks:
  lab: { name: ${LAB}, external: true }
${archive ? `volumes:\n  ${archive}: { driver_opts: { type: tmpfs, device: tmpfs, o: "size=900m,uid=999,mode=700" } }\n` : ""}`
  );
  for (const part of ["archive", "state", "client"])
    mkdirSync(`${root}/${project}/${part}`, { recursive: true });
}

const tested = (project = LAB) => {
  const now = report(project);
  const newest = now?.backups.at(-1);
  return newest && now?.tests[newest.name]?.ok ? { newest, test: now.tests[newest.name] } : false;
};
const quiet = (project = LAB) => status(project)?.warnings.length === 0;
const warned = (text: string, project = LAB) =>
  status(project)?.warnings.find((warning) => warning.includes(text));
/** Every full backup writes a whole copy, so one that is not needed is a fault. */
function onlyOneBackup(from: number) {
  const log = docker("logs", "--since", new Date(from).toISOString(), `${LAB}-backup-1`);
  need(log.split("Next: backup").length === 2, "exactly one new full backup was taken");
}
const walMib = () =>
  Number(docker("exec", DB, "du", "-sm", `${DATA}/pgdata/pg_wal`).split("\t")[0]);

/** The restore from BACKUP.md: only the image, the key and the archive, and no network. */
const restoreCommand = (volume: string, moment?: string) => [
  ...["docker", "run", "--rm", "--name", `${LAB}-restore`, "--label=minsky.task=mt5790"],
  ...["--network=none", "--cpus=2", "--memory=2g", "-e", "WALG_LIBSODIUM_KEY_PATH=/key"],
  ...[`--volume=${volume}:/restore`, `--volume=${root}/${LAB}/archive:/archive:ro`],
  ...[`--volume=${root}/key:/key:ro`, IMAGE, "restore", ...(moment ? [moment] : [])],
];

/**
 * Restores from the archive alone, without a network, and compares with the client's list.
 * `through` is a time by which every acknowledged write must be in the archive.
 */
function restoreAndCompare(what: string, through: number, moment?: string) {
  const volume = `${LAB}-restored`;
  const start = performance.now();
  const limits = ["--network=none", "--cpus=2", "--memory=2g", "--label=minsky.task=mt5790"];
  const output = sh(restoreCommand(volume, moment));
  const took = seconds(start);
  const reached = Number(/through position (\d+)/.exec(output)?.[1]);
  const name = `${LAB}-check`;
  docker(
    ...["run", "-d", "--name", name, ...limits, `--volume=${volume}:/restore`],
    ...["--entrypoint=postgres", IMAGE, "-D", "/restore/pgdata", "-c", "listen_addresses="]
  );
  const ask = (text: string) =>
    sh(["docker", "exec", name, "psql", "-XwAtq", "-U", "postgres", "-d", "minsky", "-c", text], {
      allow: true,
    });
  let answer = "";
  for (let i = 0; i < 60 && !answer; i++) {
    answer = ask("SELECT count(*) FROM bulk; SELECT id FROM probe ORDER BY id");
    if (!answer) Bun.sleepSync(1000);
  }
  docker("rm", "-f", "-v", name);
  docker("volume", "rm", volume);
  const [bulk, ...ids] = answer.split("\n").map(Number);
  const restored = new Set(ids);
  const accepted = writes().filter((w) => w.id !== undefined);
  const missing = accepted.filter((w) => !restored.has(w.id ?? 0));
  const last = ids.at(-1) ?? 0;
  say(
    `${what}: restored ${ids.length} rows in ${took}s, ${missing.length} written later are missing`
  );
  need(bulk > 0 && ids.length > 0, `${what}: both tables are there`);
  need(
    missing.every((w) => w.at > through),
    `${what}: nothing acknowledged up to ${new Date(through).toISOString()} is missing`
  );
  return { took, reached, last, missing, accepted };
}

/** Restores while the backup keeps running. Everything seen as safe before it must be there. */
function stillRestores(what: string) {
  const since = status()?.safe?.since;
  need(since, `${what}: a safe point is known`);
  return restoreAndCompare(what, since);
}

const phases: Record<Phase, () => Promise<void>> = {
  async stop() {
    const from = Date.now();
    compose(LAB, "stop", "backup");
    const { value, took } = await until("a stopped backup warns", WARN_SECONDS, () =>
      warned("stopped")
    );
    say(value);
    results["stopped, seconds to the warning"] = took;
    // Nothing is archived any more, so a restore must miss exactly what the warning says.
    const last = status();
    need(last?.safe?.since && last.unprotected, "the warning names a safe point");
    const { reached } = restoreAndCompare("backup stopped", last.safe.since);
    const gap = (last.marks.at(-1)?.end ?? 0) - reached;
    results["stopped, MiB missing and MiB in the warning"] = [gap, last.unprotected.bytes].map(
      (bytes) => bytes / MIB
    );
    const more = gap - last.unprotected.bytes;
    need(
      more >= 0 && more <= RECORD,
      `the restore misses what was warned about, ${more} bytes off`
    );
    compose(LAB, "start", "backup");
    results["started again, seconds to all clear"] = (
      await until("the warning clears", 180, () => quiet())
    ).took;
    writesWereFine("backup stopped", from);
  },

  async fail() {
    const from = Date.now();
    const archive = `${root}/${LAB}/archive`;
    sh(["chmod", "-R", "a-w", archive]);
    // The client fills a change file about every 40 s. An idle database can take 5 minutes.
    const { value, took } = await until("a failing backup warns", WARN_SECONDS + 60, () =>
      warned("Not in the backup")
    );
    say(value);
    results["failing, seconds to the warning"] = took;
    sh(["chmod", "-R", "u+w", archive]);
    results["repaired, seconds to all clear"] = (
      await until("the warning clears", 180, () => quiet())
    ).took;
    writesWereFine("backup failing", from);
  },

  async sleep() {
    const all = [DB, WRITER, `${LAB}-backup-1`, `${LAB}-watch-1`];
    const position = status()?.safe?.end ?? 0;
    const from = Date.now();
    docker("pause", ...all);
    say(`paused everything for ${SLEEP_SECONDS}s`);
    await Bun.sleep(SLEEP_SECONDS * 1000);
    docker("unpause", ...all);
    results["after a pause, seconds until archiving moved on"] = (
      await until("archiving moved on", 120, () => (status()?.safe?.end ?? 0) > position)
    ).took;
    await Bun.sleep(150_000);
    const log = docker("logs", "--since", new Date(from).toISOString(), `${LAB}-watch-1`);
    need(!log.includes("WARNING"), "the pause itself raised no warning");
    // The one write that was under way during the pause took as long as the pause.
    writesWereFine("pause and resume", from);
  },

  async limit() {
    const from = Date.now();
    const before = report()?.backups.at(-1)?.name;
    compose(LAB, "stop", "backup");
    let most = walMib();
    results["changes kept before, MiB"] = most;
    for (let i = 0; i < 40; i++) {
      sql(`CREATE TABLE burst AS SELECT x, repeat(md5(x::text), 30) FROM generate_series(1, 30000) x;
DROP TABLE burst;`);
      most = Math.max(most, walMib());
    }
    results["changes kept at most, MiB"] = most;
    results["limit for the slot plus max_wal_size, MiB"] = KEEP_MIB + MAX_WAL_MIB;
    need(most <= KEEP_MIB + 2 * MAX_WAL_MIB, `the database kept at most ${most} MiB of changes`);
    const slot = sql("SELECT wal_status FROM pg_replication_slots");
    need(slot === "lost", "PostgreSQL gave up on the slot");
    say((await until("the gap is reported", 60, () => warned("gap"))).value);
    compose(LAB, "start", "backup");
    const renewed = await until("a new tested backup, nobody acting", 300, () => {
      const now = tested();
      return now && now.newest.name !== before && now;
    });
    results["gap closed by a new tested backup, seconds"] = renewed.took;
    onlyOneBackup(from);
    await until("the warning clears", 90, () => quiet());
    writesWereFine("past the limit", from);
  },

  async idle() {
    // What the backup costs a database that has nothing to do, scaled up to a day.
    const minutes = 16;
    docker("stop", "-t", "2", WRITER);
    // PostgreSQL closes the last file it wrote to after five minutes. That is not idling.
    await Bun.sleep(330_000);
    const end = () => Number(sql("SELECT pg_current_wal_lsn() - '0/0'"));
    const size = () =>
      sh(["find", `${root}/${LAB}/archive`, "-path", "*wal_005*", "-type", "f"])
        .split("\n")
        .reduce((sum, file) => sum + statSync(file).size, 0);
    const [position, stored] = [end(), size()];
    await Bun.sleep(minutes * 60_000);
    const daily = (bytes: number) => ((bytes / MIB) * 24 * 60) / minutes;
    results["idle, MiB a day of changes and in the archive"] = [
      daily(end() - position),
      daily(size() - stored),
    ];
    need(quiet(), "an idle database raises no warning");
    docker("start", WRITER);
  },

  async interrupt() {
    // A new backup is due every 36 s here, so every step comes round quickly.
    configure(LAB, { hours: 0.01 });
    compose(LAB, "up", "-d", "backup");
    const container = `${LAB}-backup-1`;
    for (const [step, delay] of [
      ["backup", 200],
      ["backup", 900],
      ["test", 500],
      ["remove", 0],
    ] as const) {
      const from = new Date().toISOString();
      const begun = () =>
        sh(["docker", "logs", "--since", from, container]).includes(`Next: ${step}`);
      await until(`a ${step} step begins`, 240, begun);
      await Bun.sleep(delay);
      docker("kill", "--signal=KILL", container);
      need(
        !sh(["docker", "logs", "--since", from, container])
          .split(`Next: ${step}`)
          .at(-1)
          ?.includes(`Done: ${step}`) || step === "remove",
        `killed during the ${step} step, ${delay} ms in`
      );
      stillRestores(`after a killed ${step}`);
      docker("start", container);
    }
    configure(LAB, {});
    compose(LAB, "up", "-d", "backup");
    await until("a tested backup again", 240, () => tested());
    const bases = sh(["find", `${root}/${LAB}/archive`, "-path", "*basebackups_005/base_*"]);
    const finished = new Set(bases.match(/base_[0-9A-F]{24}(?=_backup_stop)/g));
    const present = new Set(bases.match(/base_[0-9A-F]{24}/g));
    need(present.size === finished.size, "nothing is left of the interrupted backups");

    // The tool's own removal, cut off after ever longer until only part of it has happened.
    compose(LAB, "stop", "backup");
    const system = status()?.system;
    const objects = () =>
      sh(["find", `${root}/${LAB}/archive`, "-type", "f"])
        .split("\n")
        .sort();
    const keep = report()?.backups.at(-1);
    need(keep, "a backup to keep is known");
    const all = objects();
    let cut: string[] = all;
    for (let ms = 20; cut.length === all.length && ms < 2000; ms += 5) {
      const env = ["-e", `WALG_FILE_PREFIX=/archive/${system}`, "--entrypoint=timeout"];
      const command = ["wal-g", "delete", "before", keep.name, "--confirm"];
      const place = ["--network=none", "--cpus=1", "--memory=512m", `--name=${LAB}-delete`];
      sh(
        [
          ...["docker", "run", "--rm", ...place, ...env],
          ...[`--volume=${root}/${LAB}/archive:/archive`, IMAGE],
          ...["-s", "KILL", String(ms / 1000), ...command],
        ],
        { allow: true }
      );
      cut = objects();
    }
    results["cut-off removal, files before and after"] = [all.length, cut.length];
    need(
      cut.length < all.length,
      `a removal was cut off with ${all.length - cut.length} files gone`
    );
    stillRestores("after a cut-off removal");
    compose(LAB, "start", "backup");
  },

  async crash() {
    // Leave enough archived writes after the newest backup to go back to one of them.
    await until("a tested, quiet backup", 300, () => {
      const now = tested();
      return now && quiet() && (status()?.safe?.since ?? 0) > now.newest.finish + 20_000;
    });
    const finish = report()?.backups.at(-1)?.finish ?? 0;
    await Bun.sleep(20_000 + Math.random() * 60_000);
    docker("kill", "--signal=KILL", DB, `${LAB}-backup-1`);
    say("killed the database and the backup at a random moment");
    const { value } = await until("the loss is reported", WARN_SECONDS, () =>
      warned("cannot reach")
    );
    say(value);
    const last = status();
    need(last?.safe?.since && last.unprotected, "the warning names a safe point");
    const { took, reached, missing, accepted } = restoreAndCompare("crash", last.safe.since);
    const final = Math.max(...accepted.map((w) => w.position ?? 0));
    const lostSeconds = missing.length ? (missing.at(-1)?.at ?? 0) - missing[0].at : 0;
    results.crash = {
      restoreSeconds: took,
      lostWrites: missing.length,
      lostSeconds: lostSeconds / 1000,
      lostMib: (final - reached) / MIB,
      warnedMib: last.unprotected.bytes / MIB,
      warnedSince: new Date(last.safe.since).toISOString(),
      firstLost: missing[0] && new Date(missing[0].at).toISOString(),
    };
    say(`crash: ${JSON.stringify(results.crash)}`);
    // Another file or two may have been archived between the last look and the kill.
    const extra = reached - last.safe.end;
    const since = final - (last.marks.at(-1)?.end ?? final);
    need(
      extra >= -RECORD && extra <= SEGMENT + since,
      "the restore reaches at least what was promised"
    );

    // Going back to an earlier moment, for example before a bad delete.
    const choice = accepted.filter((w) => w.at > finish + 1000 && w.at < (last.safe?.since ?? 0));
    const middle = choice.at(choice.length / 2);
    need(middle, "there is a moment to go back to");
    const past = restoreAndCompare("moment", middle.at - 100, new Date(middle.at).toISOString());
    need(Math.abs(past.last - (middle.id ?? 0)) <= 2, "a restore stops at the chosen moment");

    // Carry on from the archive on a new disk, as after a real loss.
    docker("rm", "-f", DB);
    docker("volume", "rm", DB);
    docker("volume", "create", "--label=minsky.task=mt5790", DB);
    sh(restoreCommand(DB));
    sh(["mv", `${root}/writes/log`, `${root}/writes/before-the-loss`]);
    bootDatabase(settings);
    const back = Date.now();
    docker("start", `${LAB}-backup-1`);
    const carried = await until("the restored database has a tested backup of its own", 400, () => {
      const now = tested();
      return now && now.newest.name.startsWith("base_00000002") && quiet() && now;
    });
    results["restored database protected again, seconds"] = carried.took;
    onlyOneBackup(back);
    await until("archiving goes on", 90, () => (status()?.safe?.since ?? 0) > Date.now() - 60_000);
    stillRestores("restored database");
  },

  async full() {
    // A real full disk: an archive of 900 MB in memory, filled to the last byte.
    compose(LAB, "stop");
    sql("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE NOT active");
    const project = `${LAB}-full`;
    configure(project, { floor: 0.05, archive: "small" });
    sh(["cp", "-R", `${root}/${LAB}/client`, `${root}/${project}/`]);
    compose(project, "up", "-d");
    await until("a tested backup on the small disk", 300, () => tested(project));
    await until("no warning", 120, () => quiet(project));
    const from = Date.now();
    const container = `${project}-backup-1`;
    sh(["docker", "exec", container, "dd", "if=/dev/zero", "of=/archive/filler", "bs=1M"], {
      allow: true,
    });
    const free = docker("exec", container, "df", "-Pm", "/archive").split("\n").at(-1);
    say(`filled: ${free}`);
    const { value, took } = await until("a full disk warns", WARN_SECONDS, () =>
      warned("short of disk", project)
    );
    say(value);
    results["disk full, seconds to the warning"] = took;
    await Bun.sleep(60_000);
    docker("exec", `${project}-watch-1`, "sh", "-c", "exec test -e /archive/filler");
    docker("exec", container, "rm", "/archive/filler");
    results["disk freed, seconds to all clear"] = (
      await until("the warning clears", 180, () => quiet(project))
    ).took;
    writesWereFine("disk full", from);
    compose(project, "down", "-v");
    // The first backup lost its slot to this one, so it has to notice the gap and recover.
    const before = report()?.backups.at(-1)?.name;
    const again = Date.now();
    compose(LAB, "start");
    await until("the first backup recovered", 400, () => {
      const now = tested();
      const fresh = (status()?.at ?? 0) > again && quiet();
      return now && now.newest.name !== before && fresh;
    });
  },
};

function cleanUp() {
  for (const project of [LAB, `${LAB}-full`]) {
    const label = `label=com.docker.compose.project=${project}`;
    const containers = docker("ps", "-aq", "--filter", label);
    if (containers) docker("rm", "-f", "-v", ...containers.split("\n"));
    const volumes = docker("volume", "ls", "-q", "--filter", label);
    if (volumes) docker("volume", "rm", ...volumes.split("\n"));
  }
  for (const name of [DB, WRITER, "setup", "restore", "check", "delete"].map((n) =>
    n.startsWith(LAB) ? n : `${LAB}-${n}`
  ))
    sh(["docker", "rm", "-f", "-v", name], { allow: true });
  sh(["docker", "volume", "rm", DB, `${LAB}-restored`], { allow: true });
  sh(["docker", "network", "rm", LAB], { allow: true });
}

async function main(chosen: Phase[], gib: number) {
  need(
    !docker("ps", "-aq", "--filter", "label=minsky.task=mt5790"),
    "no other rehearsal is running"
  );
  const build = ["-f", `${import.meta.dir}/backup.Dockerfile`, "-t", IMAGE, import.meta.dir];
  docker("build", "-q", ...build);
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      cleanUp();
      rmSync(root, { recursive: true, force: true });
      process.exit(1);
    });
  try {
    certificates();
    writeFileSync(`${root}/key`, sh(["openssl", "rand", "-hex", "32"]), { mode: 0o600 });
    configure(LAB, {});
    const pass = `*:*:*:minsky_backup:${passwords.backup}\n`;
    writeFileSync(`${root}/${LAB}/client/pass`, pass, { mode: 0o600 });
    settings = createDatabase(gib);
    bootDatabase(settings);
    await until("the database answers", 60, () => sql("SELECT 1") === "1");
    results["database, MiB"] =
      Number(sql("SELECT sum(pg_database_size(oid)) FROM pg_database")) / MIB;
    startWriter();
    await Bun.sleep(45_000);
    writesWereFine("no backup yet", 0);
    const from = Date.now();
    compose(LAB, "up", "-d");
    const first = await until("the first tested backup", 900, () => tested());
    const { newest, test } = first.value;
    results["first backup"] = {
      storedMib: newest.stored / MIB,
      restoredMib: newest.restored / MIB,
      testSeconds: test.seconds,
    };
    say(JSON.stringify(results["first backup"]));
    await until("no warning", 120, () => quiet());
    writesWereFine("first backup and its test", from);
    // A compressed file that is not encrypted starts with this mark.
    const files = sh(["find", `${root}/${LAB}/archive`, "-name", "*.zst"]).split("\n");
    const plain = files.filter((f) => readFileSync(f).readUInt32BE(0) === 0x28b52ffd);
    need(files.length > 2 && !plain.length, `all ${files.length} archived files are encrypted`);
    for (const phase of chosen) {
      say(`--- ${phase}`);
      await phases[phase]();
    }
    say("PASSED");
  } catch (error) {
    process.exitCode = 1;
    say(`${error}`);
    for (const name of [`${LAB}-backup-1`, `${LAB}-watch-1`, WRITER, DB])
      say(`${name}\n${sh(["sh", "-c", `docker logs --tail 25 ${name} 2>&1`], { allow: true })}`);
    say(`status ${JSON.stringify(status())}`);
  } finally {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    cleanUp();
    rmSync(root, { recursive: true, force: true });
  }
}

const words = Bun.argv.slice(2);
const size = Number(words.find((w) => w.startsWith("--gib="))?.slice(6) ?? 0.25);
const chosen = words.filter((w) => !w.startsWith("--")) as Phase[];
if (chosen.some((phase) => !PHASES.includes(phase)) || !(size > 0 && size < 4))
  throw Error(`Phases: ${PHASES.join(", ")}. Size: under 4 GiB`);
const wanted: Phase[] = chosen.length ? chosen : [...PHASES];
if (size > 0.4 && (wanted.includes("interrupt") || wanted.includes("full")))
  throw Error("interrupt and full need a quick backup and a small one. Use up to 0.4 GiB");
if (words.includes("--execute")) await main(wanted, size);
else {
  rmSync(root, { recursive: true });
  say(`Would create ${size} GiB of generated data in containers named ${LAB}-*, run
${wanted.join(", ")}, and remove all of it. Add --execute to do it.`);
}
