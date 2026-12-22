#!/usr/bin/env bun
import {
  closeSync,
  constants,
  existsSync,
  readSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  audit,
  checkReceipt,
  lsn,
  parseKey,
  reconcile,
  requirePoint,
  requireValid,
  validatePath,
  type Pin,
} from "./recovery";
import { checkSegment, digest, unseal } from "./recovery-bundle";

const maxSize = 192 * 1024 ** 2;
const pg = "/opt/homebrew/opt/postgresql@17/bin";
const socketRoot = "/private/tmp";
const base = "base";
const wal = "wal";

function decrypt(file: string, expected: string) {
  requireValid(realpathSync(file) === file && /^[0-9a-f]{64}$/.test(expected));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    requireValid(
      s.isFile() &&
        s.nlink === 1 &&
        s.size <= maxSize &&
        s.uid === process.getuid?.() &&
        (s.mode & 0o077) === 0
    );
    const bytes = Buffer.alloc(s.size);
    let offset = 0;
    while (offset < s.size) {
      const count = readSync(fd, bytes, offset, s.size - offset, null);
      requireValid(count > 0);
      offset += count;
    }
    requireValid(fstatSync(fd).size === s.size);
    requireValid(bytes.length === s.size && digest(bytes) === expected);
    // Darwin pipe descriptors have no filesystem device or links. Named FIFOs
    // keep their backing device even after the launcher unlinks the path.
    const pipe = fstatSync(3);
    requireValid(
      process.platform === "darwin" && pipe.isFIFO() && pipe.dev === 0 && pipe.nlink === 0
    );
    const result = Bun.spawnSync(["/usr/bin/head", "-c", "66"], {
      stdio: [3, "pipe", "ignore"],
      timeout: 5000,
      maxBuffer: 66,
    });
    requireValid(result.exitCode === 0);
    const line = parseKey(result.stdout);
    const key = Buffer.from(line.toString("ascii", 0, 64), "hex");
    line.fill(0);
    try {
      return unseal(key, bytes);
    } finally {
      key.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

function unpack(root: string, bytes: Buffer, expected: string, receipt: string[]) {
  const header = bytes.readUInt32BE(0);
  requireValid(header > 0 && header <= 1024 ** 2 && header + 4 < bytes.length);
  const { ledger, entries } = JSON.parse(bytes.toString("utf8", 4, 4 + header));
  requireValid(
    Array.isArray(entries) && entries.length <= 10000 && ledger && !("sha256" in ledger)
  );
  const pin: Pin = { ...ledger, sha256: expected };
  const files = new Map<string, Buffer | null>();
  let offset = header + 4;
  for (const entry of entries) {
    requireValid(Array.isArray(entry) && entry.length === 2);
    const [name, length] = entry;
    validatePath(name);
    requireValid(
      !files.has(name) &&
        (length === null ||
          (Number.isSafeInteger(length) && length >= 0 && offset + length <= bytes.length))
    );
    files.set(name, length === null ? null : bytes.subarray(offset, offset + length));
    offset += length ?? 0;
  }
  requireValid(offset === bytes.length);
  const segments = [...files.keys()]
    .filter((n) => n.startsWith("wal/"))
    .map((n) => n.slice(4))
    .sort();
  const last = audit(pin, segments);
  checkReceipt(pin, receipt);
  for (const name of [base, wal]) mkdirSync(join(root, name), { mode: 0o700 });
  for (const [i, file] of segments.entries()) {
    const data = files.get(`wal/${file}`);
    requireValid(data);
    checkSegment(pin, data, i, file === last);
    writeFileSync(join(root, wal, file.replace(/\.partial$/, "")), data, {
      mode: 0o600,
      flag: "wx",
    });
  }
  for (const [name, data] of files) {
    if (!name.startsWith("base/")) continue;
    const path = join(root, name);
    if (data === null) mkdirSync(path, { mode: 0o700 });
    else writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  }
  return pin;
}

async function verify(root: string, pin: Pin, database: "postgres" | "minsky") {
  const env = {
    PATH: `${pg}:/usr/bin:/bin`,
    HOME: root,
    LC_ALL: "C",
    PGHOST: root,
    PGUSER: "postgres",
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: "3",
  };
  function run(tool: string, ...args: string[]) {
    const r = Bun.spawnSync([join(pg, tool), ...args], {
      env,
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 45000,
      maxBuffer: 1024 ** 2,
    });
    if (r.exitCode !== 0) throw Error(tool);
    return r.stdout.toString("utf8").trim();
  }
  for (const tool of [
    "postgres",
    "pg_verifybackup",
    "pg_controldata",
    "pg_waldump",
    "psql",
    "pg_isready",
  ]) {
    requireValid(run(tool, "--version").includes("(PostgreSQL) 17."));
  }
  const dir = join(root, base);
  const manifest = JSON.parse(readFileSync(join(dir, "backup_manifest"), "utf8"));
  const [range] = manifest["WAL-Ranges"];
  requireValid(
    manifest["WAL-Ranges"].length === 1 &&
      range.Timeline === pin.timeline &&
      range["Start-LSN"] === pin.start &&
      lsn(range["End-LSN"]) < lsn(pin.flush)
  );
  run("pg_verifybackup", dir);
  const control = run("pg_controldata", dir);
  requireValid(
    /^Database system identifier:\s+(\d+)$/m.exec(control)?.[1] === pin.system &&
      /^Latest checkpoint's TimeLineID:\s+(\d+)$/m.exec(control)?.[1] === String(pin.timeline) &&
      /^Bytes per WAL segment:\s+(\d+)$/m.exec(control)?.[1] === String(pin.segmentBytes)
  );
  const args = ["-p", wal, "-t", String(pin.timeline), "-s", pin.start, "-e", pin.end];
  run("pg_waldump", ...args, "--quiet");
  requirePoint(pin, run("pg_waldump", ...args, "--rmgr=XLOG"));
  // Never use archived configuration, HBA or bundled local WAL for this replay.
  rmSync(join(dir, "pg_wal"), { recursive: true });
  mkdirSync(join(dir, "pg_wal"), { mode: 0o700 });
  writeFileSync(join(dir, "pg_hba.conf"), `local ${database} postgres trust\n`, { mode: 0o600 });
  writeFileSync(join(dir, "postgresql.auto.conf"), "");
  writeFileSync(
    join(dir, "postgresql.conf"),
    `${[
      "listen_addresses = ''",
      `unix_socket_directories = '${root}'`,
      "unix_socket_permissions = 0700",
      `restore_command = '/bin/cp ${root}/wal/%f %p'`,
      `recovery_target_timeline = '${pin.timeline}'`,
      "autovacuum = off",
      "default_transaction_read_only = on",
      "hot_standby = off",
    ].join("\n")}\n`
  );
  writeFileSync(join(dir, "recovery.signal"), "", { flag: "wx", mode: 0o600 });
  const child = Bun.spawn([join(pg, "postgres"), "-D", dir], {
    env,
    cwd: root,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const signals: NodeJS.EventEmitter = process;
  const interrupt = () => child.kill("SIGINT");
  signals.on("SIGTERM", interrupt);
  signals.on("SIGINT", interrupt);
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      const probe = Bun.spawnSync([join(pg, "pg_isready"), "-q", "-t", "1"], {
        env,
        timeout: 2000,
        stdio: ["ignore", "ignore", "ignore"],
      });
      if (probe.exitCode === 0) break;
      requireValid(
        (probe.exitCode === 1 || probe.exitCode === 2) && child.exitCode === null && attempt < 29
      );
      await Bun.sleep(100);
    }
    const row = run(
      "psql",
      "-XwAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `SELECT json_build_array(pg_last_wal_replay_lsn(),array_agg(marker ORDER BY marker COLLATE "C"))
  FROM public.minsky_recovery_probe WHERE NOT pg_is_in_recovery()`
    );
    const [position, markers] = JSON.parse(row);
    reconcile(pin, position, markers);
  } finally {
    signals.removeListener("SIGTERM", interrupt);
    signals.removeListener("SIGINT", interrupt);
    if (child.exitCode === null) interrupt();
    const status = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30000).unref()),
    ]);
    requireValid(status === 0);
  }
}

async function main(args: string[]) {
  if (args.length === 0) {
    process.stdout.write(
      "Preview only. Verify a pinned synthetic PG17 archive, replay through the final partial on a private socket, reconcile markers and remove the copy. Usage: bun verify-recovery.ts --execute /absolute/archive.bin SHA256 SOURCE GENERATION SYSTEM TIMELINE POINT FLUSH END MARKERS_CSV [minsky] (anonymous key pipe on fd 3)\n"
    );
    return;
  }
  const database = args.length === 12 && args[11] === "minsky" ? "minsky" : "postgres";
  requireValid(args.length === (database === "minsky" ? 12 : 11) && args[0] === "--execute");
  const bytes = decrypt(args[1], args[2]);
  const root = mkdtempSync(`${socketRoot}/minsky-verify-`);
  let receipt;
  try {
    const pin = unpack(root, bytes, args[2], args.slice(3, 11));
    await verify(root, pin, database);
    receipt = JSON.stringify({
      verified: true,
      database,
      system: pin.system,
      timeline: pin.timeline,
      source: pin.source,
      generation: pin.generation,
      sha256: args[2],
      flush: pin.flush,
      end: pin.end,
      markers: pin.markers.length,
    });
  } finally {
    requireValid(!existsSync(join(root, base, "postmaster.pid")));
    rmSync(root, { recursive: true });
  }
  process.stdout.write(`${receipt}\n`);
}
try {
  await main(Bun.argv.slice(2));
} catch {
  process.stderr.write("Recovery refused. Keep both application paths closed.\n");
  process.exitCode = 1;
}
