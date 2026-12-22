#!/usr/bin/env bun
// Decides when WAL-G backs up, tests and removes, and warns when it falls behind.
// WAL-G and PostgreSQL do the work. The database never waits for any of this.
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const SEGMENT = 16 * MIB;
const SLOT = "minsky_backup";
/** Time between two looks at the database. Warnings count looks, not clock time. */
const LOOK = 30 * SECOND;
/** Free space to leave on Docker's own disk, which the database also uses. */
const DOCKER_FLOOR = 20 * GIB;
/**
 * What must be free there for a restore test, beside the size of the database. The move looks
 * for this much before it starts (install-data.ts), or no backup could pass its test after it.
 */
export const RESTORE_TEST_SPARE = DOCKER_FLOOR + 2 * GIB;
const LIMITS = {
  every: Number(process.env.BACKUP_EVERY_HOURS ?? 24) * HOUR,
  archive: Number(process.env.BACKUP_LIMIT_GIB ?? 100) * GIB,
  floor: Number(process.env.BACKUP_FLOOR_GIB ?? 42) * GIB,
  retry: Number(process.env.BACKUP_RETRY_MINUTES ?? 10) * MINUTE,
};

/** `kept` is the first byte of changes not yet archived. Null once PostgreSQL gave up on it. */
export type Slot = { active: boolean; kept: number | null };
/** `end` is where the backup needs changes up to. Sizes are in bytes. */
export type Backup = {
  name: string;
  timeline: number;
  start: number;
  finish: number;
  end: number;
  stored: number;
  restored: number;
};
export type Test = { at: number; ok: boolean; seconds?: number; reason?: string };
export type View = {
  slot: Slot | null;
  backups: Backup[];
  tests: Record<string, Test>;
  /** The backup that cannot be followed by all changes since. Only a new one helps. */
  bad?: string;
  /** The last attempt at a backup, and how many it took so far. Gone once one is complete. */
  tries?: { at: number; times: number };
  used: number;
  free: number;
};
export type Step =
  | { kind: "wait" | "slot" | "backup" }
  | { kind: "test"; name: string }
  | { kind: "remove"; before: string };
export type Report = Pick<View, "backups" | "tests" | "bad" | "tries"> & {
  /** The cluster this is about. */
  system: string;
  at: number;
  /** The restore test that is running. */
  trying?: { name: string; at: number };
  /** A restore would miss recent changes for good. */
  broken: boolean;
};

/** A report about another cluster says nothing about this one. */
export const reportOf = (report: Report | null | undefined, system: string) =>
  report?.system === system ? report : null;

/** A test still on record at the start took the container with it, or was cut off. */
export function settle(report: Report): Report {
  const { trying, ...rest } = report;
  if (!trying) return report;
  const failed = { at: trying.at, ok: false, reason: "it did not finish" };
  return { ...rest, tests: { ...rest.tests, [trying.name]: failed } };
}

/**
 * Looks at the database, and ends the process if another cluster answers. The container then
 * starts again and takes that cluster's own folder. A copied data folder is the same cluster.
 */
export function ownCluster<T extends { system: string }>(
  system: string,
  look: () => Promise<T>,
  end: () => never
) {
  return async () => {
    const database = await look();
    if (database.system !== system) end();
    return database;
  };
}

export function nextStep(view: View, nowMs = Date.now()): Step {
  const { slot, backups, tests } = view;
  if (slot && !slot.active && slot.kept === null) return { kind: "slot" };
  const newest = backups.at(-1);
  const [oldest, second] = backups.filter((b) => tests[b.name]?.ok).slice(-2);
  const proven = newest !== undefined && tests[newest.name]?.ok && view.bad !== newest.name;
  const expired =
    proven && second && backups[0].name !== oldest.name
      ? ({ kind: "remove", before: oldest.name } as const)
      : undefined;
  // A backup is worth nothing without the changes made during and after it. Removing what has
  // expired needs no changes, and at the disk limit it is what makes room to receive them again.
  if (!slot?.active || slot.kept === null) return expired ?? { kind: "wait" };
  if (!newest || view.bad === newest.name || nowMs - newest.start >= LIMITS.every) {
    const size = 1.1 * (newest?.stored ?? 0);
    const room = view.used + size <= LIMITS.archive && view.free - size >= LIMITS.floor;
    // Every attempt can write a whole copy, so hopeless ones must not follow each other.
    const { at, times } = view.tries ?? { at: -Infinity, times: 1 };
    const retry = nowMs - at >= Math.min(LIMITS.retry * 2 ** (times - 1), 8 * HOUR);
    if (room && retry) return { kind: "backup" };
    // Without room for the new copy, removing what has expired is what makes some.
    return expired ?? { kind: "wait" };
  }
  const last = tests[newest.name];
  if (!last?.ok) {
    const due = !last || nowMs - last.at >= 6 * HOUR;
    return due && slot.kept >= newest.end ? { kind: "test", name: newest.name } : { kind: "wait" };
  }
  return expired ?? { kind: "wait" };
}

/** PostgreSQL counts up `timeline` whenever a restored copy starts a history of its own. */
type Database = { system: string; timeline: number; end: number; slot: Slot | null };

/**
 * Whether the newest backup can be followed by every change since. `gap` is what WAL-G finds
 * in the archive, or undefined if it could not be asked just now.
 */
export function follow(
  before: Pick<Report, "bad" | "broken">,
  newest: Backup | undefined,
  { timeline, end, slot }: Database,
  gap?: boolean
) {
  if (!newest) return { broken: false, whole: false };
  if (
    gap ||
    slot?.kept === null ||
    // A restored database starts a new history in the middle of a change file. That file is
    // never archived, and WAL-G does not notice. An older copy of the disk is as bad.
    newest.timeline !== timeline ||
    newest.end > end ||
    // WAL-G only sees a gap once something after it has arrived. So once bad, always bad.
    before.bad === newest.name
  )
    return { broken: true, bad: newest.name, whole: false };
  const closed = slot !== null && slot.kept >= newest.end;
  return { broken: before.broken && !closed, whole: closed && gap === false };
}

/** The attempts stay on record until a backup that began after the last one is complete. */
export const openTries = (tries: View["tries"], newest: Backup | undefined, whole: boolean) =>
  whole && tries && newest && newest.start >= tries.at ? undefined : tries;

export type Sample = {
  at: number;
  database: Database | null;
  disk: { used: number; free: number };
  report: Report | null;
};
/** Each problem with the number of looks in a row before Eugene hears about it. */
const LOOKS = {
  gap: 1,
  test: 1,
  space: 2,
  database: 4,
  stopped: 4,
  behind: 4,
  none: 4,
  old: 60,
  untested: 60,
};
type Problem = keyof typeof LOOKS;
export type Status = {
  at: number;
  /** What is wrong, and the same in words. */
  problems: Problem[];
  warnings: string[];
  /** Changes that a restore would miss right now. */
  unprotected: { bytes: number; since: number | null } | null;
  system?: string;
  kept?: number | null;
  /** Everything up to `end` is safe, which includes everything seen at `since`. */
  safe: { end: number; since: number | null } | null;
  /** The latest look in each change file that is not archived yet. */
  marks: { at: number; end: number }[];
  counts: Partial<Record<Problem, number>>;
};

const segment = (position: number) => Math.floor(position / SEGMENT);
const clock = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const gib = (bytes: number) => (bytes / GIB).toFixed(1);

export function assess(before: Status | undefined, sample: Sample): Status {
  const { at, database, disk } = sample;
  // A database that does not answer for a moment is still the same one. Without this the report
  // about an earlier cluster would count again, and the warning that there is no backup would go.
  const system = database?.system ?? before?.system;
  const report = system ? reportOf(sample.report, system) : sample.report;
  const last = database && before?.system !== database.system ? undefined : before;
  const slot = database?.slot;
  const kept = slot?.kept;
  const newest = report?.backups.at(-1);
  const gap = report?.broken === true || kept === null;

  let marks = last?.marks ?? [];
  let safe = last?.safe ?? null;
  if (database) {
    const now = { at, end: database.end };
    marks = [...marks.filter((m) => segment(m.end) !== segment(now.end)), now].slice(-1000);
    if (typeof kept === "number" && !gap && newest) {
      const since = marks.findLast((m) => m.end <= kept)?.at ?? safe?.since ?? null;
      safe = { end: kept, since };
      marks = marks.filter((m) => m.end > kept);
    }
  }
  const unprotected =
    database && safe
      ? { bytes: Math.max(0, database.end - safe.end), since: safe.since }
      : (last?.unprotected ?? null);

  const stopped = database !== null && !gap && !slot?.active;
  const waiting = database && typeof kept === "number" ? database.end - kept : 0;
  const passed = report?.backups.findLast((b) => report.tests[b.name]?.ok);
  const found: Record<Problem, boolean> = {
    gap,
    stopped,
    behind:
      !gap && !stopped && waiting >= SEGMENT && (kept === last?.kept || waiting > 4 * SEGMENT),
    database: !database,
    space: disk.used > 0.9 * LIMITS.archive || disk.free < LIMITS.floor,
    test: newest !== undefined && report?.tests[newest.name]?.ok === false,
    none: !newest,
    old: newest !== undefined && at - newest.start > LIMITS.every,
    // With no test ever passed, one that failed or never ran has had six hours to be repeated.
    untested: passed
      ? at - passed.start > 2 * LIMITS.every
      : report !== null && newest !== undefined && at - report.backups[0].start > 6 * HOUR,
  };
  // The Mac slept. Give everything the same time to catch up as after a start.
  const slept = last !== undefined && at - last.at > 3 * LOOK;
  const counts: Status["counts"] = {};
  for (const problem of Object.keys(LOOKS) as Problem[]) {
    if (!found[problem]) continue;
    const count = last?.counts[problem] ?? 0;
    counts[problem] = (slept && count < LOOKS[problem] ? 0 : count) + 1;
  }

  const since = unprotected?.since;
  const missing = unprotected
    ? ` Not in the backup: up to ${(unprotected.bytes / MIB).toFixed(1)} MiB${since ? ` written after ${clock(since)}` : ""}.`
    : "";
  const texts: Record<Problem, string> = {
    gap: "The backup has a gap and ends there until a new full backup is done.",
    stopped: "The backup is stopped.",
    behind: "The backup is behind.",
    database: "The backup check cannot reach the database.",
    space: `The backup is short of disk: ${gib(disk.used)} of ${LIMITS.archive / GIB} GiB used, ${gib(disk.free)} GiB free.`,
    test: `The last restore test failed: ${(newest && report?.tests[newest.name]?.reason) ?? "no reason given"}.`,
    none: "There is no full backup yet, so nothing can be restored.",
    old: `The last full backup is from ${newest ? clock(newest.start) : "never"}.`,
    untested: passed
      ? `The last backup that passed a restore test is from ${clock(passed.start)}.`
      : "No backup has passed a restore test yet.",
  };
  const problems = (Object.keys(LOOKS) as Problem[]).filter((p) => (counts[p] ?? 0) >= LOOKS[p]);
  const warnings = problems.map((problem, i) => (i ? texts[problem] : texts[problem] + missing));
  return {
    at,
    problems,
    warnings,
    unprotected,
    system: database?.system ?? last?.system,
    kept: database ? kept : last?.kept,
    safe,
    marks,
    counts,
  };
}

/** PostgreSQL does not know the Z of an ISO time here, only a numeric offset. */
export const recoveryTarget = (moment: Date) =>
  `recovery_target_time = '${moment.toISOString().replace("Z", "+00")}'
recovery_target_action = 'promote'
`;

/**
 * What interrupted uploads left behind. WAL-G skips these files and never removes them. Only
 * call this while no backup runs. Every finished backup has a sentinel file beside its folder.
 */
export function leftovers(files: { name: string; changed: number }[], nowMs = Date.now()) {
  const names = new Set(files.map((file) => file.name));
  const cut = files.filter(
    ({ name, changed }) => /\.tmp\.\d{8}T\d{6}Z-[0-9a-f]{16}$/.test(name) && nowMs - changed >= HOUR
  );
  const unfinished = files
    .map(({ name }) => /^basebackups_005\/base_[0-9A-F]{24}(?=\/|$)/.exec(name)?.[0])
    .filter((folder) => folder !== undefined && !names.has(`${folder}_backup_stop_sentinel.json`));
  return [...new Set([...unfinished, ...cut.map((file) => file.name)])];
}

/** The newest backup that can still be rolled forward to `moment`. */
export const backupFor = (backups: Backup[], moment = Infinity) =>
  backups.findLast((backup) => backup.finish < moment);

export function healthy(status: Status | undefined, nowMs = Date.now()): boolean {
  return status !== undefined && status.warnings.length === 0 && nowMs - status.at < 4 * LOOK;
}

// Everything below only runs inside the container.

const ARCHIVE = "/archive";
const SCRATCH = "/scratch";
const REPORT = "/state/report.json";
const STATUS = "/state/status.json";
type Env = Record<string, string | undefined>;

const say = (text: string) => process.stdout.write(`${clock(Date.now())} ${text}\n`);

/** Missing or damaged state counts as none. It is rebuilt from the archive and the database. */
const load = <T>(path: string): Promise<T | undefined> =>
  Bun.file(path)
    .json()
    .then(
      (value) => value as T,
      () => undefined
    );

async function save(path: string, value: unknown) {
  await writeFile(`${path}.new`, JSON.stringify(value));
  await rename(`${path}.new`, path);
}

async function exec(
  argv: string[],
  timeout: number,
  env: Env = process.env,
  allowed?: () => Promise<boolean>
) {
  const child = Bun.spawn(argv, {
    env,
    stdin: "ignore",
    stderr: "inherit",
    timeout,
    killSignal: "SIGKILL",
  });
  const check = () =>
    allowed?.().then(
      (ok) => ok || child.kill("SIGKILL"),
      () => child.kill("SIGKILL")
    );
  const guard = allowed && setInterval(check, LOOK);
  const out = await new Response(child.stdout).text();
  const code = await child.exited;
  clearInterval(guard);
  if (code !== 0) throw Error(`${argv.slice(0, 2).join(" ")} failed`);
  return out;
}

const sql = (text: string) => exec(["psql", "-XwAtq", "-c", text], 20 * SECOND);

const look = async () =>
  JSON.parse(
    await sql(`SELECT json_build_object(
  'system', (SELECT system_identifier::text FROM pg_control_system()),
  'timeline', (SELECT timeline_id FROM pg_control_checkpoint()),
  'end', pg_current_wal_lsn() - '0/0',
  'slot', (SELECT json_build_object('active', active, 'kept',
      CASE WHEN wal_status <> 'lost' THEN restart_lsn - '0/0' END)
    FROM pg_replication_slots WHERE slot_name = '${SLOT}'))`)
  ) as Database;

async function filesIn(folder: string) {
  const names = await readdir(folder, { recursive: true });
  // WAL-G may rename or remove a file between the listing and this read.
  const files = names.map((name) =>
    stat(`${folder}/${name}`).then(
      (s) => [{ name, size: s.isFile() ? s.size : 0, changed: s.mtimeMs }],
      () => []
    )
  );
  return (await Promise.all(files)).flat();
}

async function disk() {
  const { bavail, bsize } = await statfs(ARCHIVE);
  const used = (await filesIn(ARCHIVE)).reduce((sum, file) => sum + file.size, 0);
  return { used, free: bavail * bsize };
}

async function hasRoom() {
  const { used, free } = await disk();
  return used < LIMITS.archive && free >= LIMITS.floor;
}

/** One archive per database cluster, so another cluster can never overwrite this one. */
const walg = (system: string): Env => ({
  ...process.env,
  WALG_FILE_PREFIX: `${ARCHIVE}/${system}`,
  WALG_SLOTNAME: SLOT,
  WALG_LIBSODIUM_KEY_TRANSFORM: "hex",
  WALG_COMPRESSION_METHOD: "zstd",
  WALG_INTEGRITY_MAX_DELAYED_WALS: "8",
  WALG_LOG_LEVEL: "ERROR",
});

/** Keeps `wal-g wal-receive` running. It exits on any error and continues from the slot. */
async function receive(env: Env, own: () => Promise<Database>): Promise<never> {
  for (;;) {
    // Looked at last before each start, so that another cluster does not write into this folder.
    const room = await hasRoom();
    const there = await own().then(
      () => true,
      () => false
    );
    if (room && there) {
      const child = Bun.spawn(["wal-g", "wal-receive"], {
        env,
        stdin: "ignore",
        stdout: "inherit",
      });
      let misses = 0;
      while (child.exitCode === null && child.signalCode === null) {
        await Promise.race([child.exited, Bun.sleep(LOOK)]);
        // A connection that died without a word leaves the slot unused.
        const slot = await own().then(
          (database) => database.slot,
          () => null
        );
        misses = slot && !slot.active ? misses + 1 : 0;
        if (misses > 1 || !(await hasRoom())) child.kill("SIGKILL");
      }
    }
    await Bun.sleep(5 * SECOND);
  }
}

type Listed = Record<"backup_name" | "start_time" | "finish_time", string> &
  Record<"finish_lsn" | "compressed_size" | "uncompressed_size", number> & {
    system_identifier?: string;
  };

/**
 * The backups in `wal-g backup-list --detail --json` that are of this cluster, oldest first.
 * One made of another cluster, in the moment before the process noticed it, never counts.
 */
export function backupsOf(listed: string, system: string): Backup[] {
  // Identifiers are too long for a number, so they are read as text.
  const rows = JSON.parse(listed.replace(/("system_identifier":\s*)(\d+)/g, '$1"$2"')) as Listed[];
  return rows
    .filter((row) => (row.system_identifier ?? system) === system)
    .map((row: Listed) => ({
      name: row.backup_name,
      // base_ and then the name of a change file, which starts with the timeline.
      timeline: parseInt(row.backup_name.slice(5, 13), 16),
      start: Date.parse(row.start_time),
      finish: Date.parse(row.finish_time),
      end: row.finish_lsn,
      stored: row.compressed_size,
      restored: row.uncompressed_size,
    }))
    .sort((a: Backup, b: Backup) => a.start - b.start);
}

const list = async (env: Env, system: string) =>
  backupsOf(await exec(["wal-g", "backup-list", "--detail", "--json"], MINUTE, env), system);

async function hasGap(env: Env, name: string) {
  const checked = ["wal-g", "wal-verify", "integrity", "--json", "--backup-name", name];
  return JSON.parse(await exec(checked, MINUTE, env)).integrity.status === "FAILURE";
}

/**
 * Restores one backup and all archived changes after it into `directory`, using nothing
 * but the archive. Leaves a stopped cluster. Returns the position it reached.
 */
async function recover(
  env: Env,
  name: string,
  directory: string,
  options: { until?: Date; inspect?: (socket: string) => Promise<unknown> } = {}
) {
  const { until, inspect } = options;
  const auto = `${directory}/postgresql.auto.conf`;
  const setup = `${directory}-setup`;
  await mkdir(setup, { recursive: true, mode: 0o700 });
  await exec(["wal-g", "backup-fetch", directory, name], 2 * HOUR, env);
  await chmod(directory, 0o700);
  // Nothing of the source's own settings may act here. They return at the end.
  await writeFile(auto, "", { flag: "a" });
  await rename(auto, `${setup}/auto.conf`);
  await writeFile(`${setup}/pg_hba.conf`, "local all postgres trust\n");
  await writeFile(
    `${setup}/postgresql.conf`,
    `listen_addresses = ''
unix_socket_directories = '${setup}'
hba_file = '${setup}/pg_hba.conf'
restore_command = 'wal-g wal-fetch %f %p'
hot_standby = off
event_triggers = off
autovacuum = off
max_logical_replication_workers = 0
fsync = ${inspect ? "off" : "on"}
${until ? recoveryTarget(until) : ""}`
  );
  await writeFile(`${directory}/recovery.signal`, "");
  const server = Bun.spawn(
    ["postgres", "-D", directory, "-c", `config_file=${setup}/postgresql.conf`],
    { env, stdin: "ignore", stdout: "inherit" }
  );
  try {
    const deadline = performance.now() + 2 * HOUR;
    const query = ["psql", "-XwAtq", "-h", setup, "-U", "postgres", "-c", "SELECT 1"];
    while (
      await exec(query, 10 * SECOND).then(
        () => false,
        () => true
      )
    ) {
      if (server.exitCode !== null) throw Error("the restored server stopped during recovery");
      if (performance.now() > deadline) throw Error("recovery took too long");
      await Bun.sleep(SECOND);
    }
    await inspect?.(setup);
    // The new timeline's history file names the position where recovery ended.
    const files = (await readdir(`${directory}/pg_wal`)).filter((f) => f.endsWith(".history"));
    const history = await readFile(`${directory}/pg_wal/${files.sort().at(-1)}`, "utf8");
    const [high, low] = history.trim().split("\n").at(-1)?.split("\t")[1].split("/") ?? [];
    return parseInt(high, 16) * 2 ** 32 + parseInt(low, 16);
  } finally {
    server.kill("SIGINT");
    await server.exited;
    await rm(auto, { force: true });
    await rename(`${setup}/auto.conf`, auto);
    await rm(setup, { recursive: true });
  }
}

async function clearScratch() {
  for (const name of await readdir(SCRATCH))
    await rm(`${SCRATCH}/${name}`, { recursive: true, force: true });
}

async function testRestore(env: Env, backup: Backup, kept: number) {
  const { bavail, bsize } = await statfs(SCRATCH);
  if (bavail * bsize - backup.restored < RESTORE_TEST_SPARE)
    throw Error("Docker's disk has no room for a restore test");
  try {
    const end = await recover(env, backup.name, `${SCRATCH}/copy`, {
      // Reads every table and every B-tree index.
      inspect: (socket) =>
        exec(
          ["pg_amcheck", "-h", socket, "-U", "postgres", "--all", "--install-missing"],
          2 * HOUR
        ),
    });
    // The last archived file can end in the middle of a record, so allow one file.
    if (end <= kept - SEGMENT) throw Error("the restore missed archived changes");
  } finally {
    await clearScratch();
  }
}

async function cycle(system: string, env: Env, own: () => Promise<Database>): Promise<never> {
  let report = settle(
    reportOf(await load<Report>(REPORT), system) ?? {
      system,
      at: 0,
      backups: [],
      tests: {},
      broken: false,
    }
  );
  await clearScratch();
  for (;;) {
    try {
      const database = await own();
      const { slot } = database;
      const home = `${ARCHIVE}/${system}`;
      for (const name of leftovers(await filesIn(home))) {
        say(`Clearing what an interrupted upload left: ${name}`);
        await rm(`${home}/${name}`, { recursive: true, force: true });
      }
      const backups = await list(env, system);
      const newest = backups.at(-1);
      const near = slot?.active && slot.kept !== null && database.end - slot.kept < 4 * SEGMENT;
      const gap = newest && near ? await hasGap(env, newest.name) : undefined;
      const { whole, ...chain } = follow(report, newest, database, gap);
      const tests = Object.fromEntries(
        backups.flatMap(({ name }) => (report.tests[name] ? [[name, report.tests[name]]] : []))
      );
      const tries = openTries(report.tries, newest, whole);
      report = { system, at: Date.now(), backups, tests, tries, ...chain };
      await save(REPORT, report);

      const step = nextStep({ slot, ...report, ...(await disk()) });
      if (step.kind === "wait") {
        await Bun.sleep(LOOK);
        continue;
      }
      say(`Next: ${Object.values(step).join(" ")}`);
      const began = performance.now();
      // Both act on whichever cluster answers now, so look again right before them.
      if (step.kind === "slot") await own();
      if (step.kind === "slot") await sql(`SELECT pg_drop_replication_slot('${SLOT}')`);
      if (step.kind === "remove")
        await exec(["wal-g", "delete", "before", step.before, "--confirm"], HOUR, env);
      if (step.kind === "backup") {
        // Saved first, so that a backup that takes this container down is not repeated at once.
        report.tries = { at: Date.now(), times: (tries?.times ?? 0) + 1 };
        await save(REPORT, report);
        await own();
        await exec(["wal-g", "backup-push"], 2 * HOUR, env, async () => {
          await own().catch(() => undefined);
          return hasRoom();
        });
      }
      if (step.kind === "test" && newest && typeof slot?.kept === "number") {
        report.trying = { name: newest.name, at: Date.now() };
        await save(REPORT, report);
        const reason = await testRestore(env, newest, slot.kept).then(
          () => undefined,
          (error: Error) => error.message
        );
        const seconds = Math.round((performance.now() - began) / SECOND);
        report.tests[newest.name] = { at: Date.now(), ok: !reason, seconds, reason };
        delete report.trying;
        await save(REPORT, report);
        if (reason) say(`Restore test of ${newest.name} failed: ${reason}`);
      }
      say(`Done: ${step.kind}, ${((performance.now() - began) / SECOND).toFixed(1)}s`);
    } catch (error) {
      say(`${error}`);
      await Bun.sleep(LOOK);
    }
  }
}

async function run() {
  let system: string | undefined;
  while (!system)
    system = await look().then(
      (database) => database.system,
      () => Bun.sleep(5 * SECOND).then(() => undefined)
    );
  const env = walg(system);
  await mkdir(`${ARCHIVE}/${system}`, { recursive: true });
  const own = ownCluster(system, look, () => {
    say("Another database cluster answers here. Starting again for it.");
    process.exit(1);
  });
  await Promise.all([receive(env, own), cycle(system, env, own)]);
}

async function watch() {
  let status = await load<Status>(STATUS);
  for (;;) {
    const database = await look().catch(() => null);
    const report = (await load<Report>(REPORT)) ?? null;
    const next = assess(status, { at: Date.now(), database, disk: await disk(), report });
    if (next.problems.join() !== status?.problems?.join())
      say(next.warnings.length ? `WARNING ${next.warnings.join(" ")}` : "Backup OK");
    status = next;
    await save(STATUS, status);
    await Bun.sleep(LOOK);
  }
}

/** By hand, into the empty volume at /restore. Optionally stops at a moment in time. */
async function restore(moment?: string) {
  const systems = (await readdir(ARCHIVE)).filter((name) => /^\d+$/.test(name));
  const system = process.env.BACKUP_SYSTEM ?? systems[0];
  if (!systems.length) throw Error("There is no backup in this archive");
  if (systems.length > 1 && !process.env.BACKUP_SYSTEM)
    throw Error(`Set BACKUP_SYSTEM to one of ${systems.join(", ")}`);
  const env = walg(system);
  const until = moment === undefined ? undefined : new Date(moment);
  const backup = backupFor(await list(env, system), until?.getTime());
  if (!backup) throw Error("No backup had finished by then");
  say(`Restoring ${backup.name}, started ${clock(backup.start)}`);
  const end = await recover(env, backup.name, "/restore/pgdata", { until });
  say(`Restored through position ${end}. The cluster is in /restore/pgdata and stopped.`);
}

if (import.meta.main) {
  const [command, argument] = Bun.argv.slice(2);
  if (command === "run") await run();
  else if (command === "watch") await watch();
  else if (command === "restore") await restore(argument);
  else if (command === "health") {
    const status = await load<Status>(STATUS);
    process.stdout.write(`${status?.warnings.join("\n") || "OK"}\n`);
    process.exitCode = healthy(status) ? 0 : 1;
  } else throw Error("Use run, watch, health or restore [time]");
}
