#!/usr/bin/env bun
import {
  closeSync,
  constants,
  readSync,
  writeSync,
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
  SEGMENT,
  requirePoint,
  requireValid,
  validatePath,
  type Pin,
} from "./recovery";
import { checkSegment, digest, unseal } from "./recovery-bundle";

import { authenticatedReader, chunk, reconcileScale, streamLimit } from "./recovery-stream";
import { ReplayServer, volumeRoot } from "./recovery-server";
import { auditStream } from "./recovery-tail";

const maxSize = 192 * 1024 ** 2;
// Reserve the last quarter of the wrapper's hour for shutdown and cleanup.
const replayDeadline = performance.now() + 45 * 60 * 1000;
function remaining() {
  const ms = Math.floor(replayDeadline - performance.now());
  requireValid(ms > 0);
  return ms;
}

const pg = "/opt/homebrew/opt/postgresql@17/bin";
const privateRoot = "/private/tmp";
const base = "base";
const wal = "wal";

function extract(file: string, expected: string, root: string, receipt: string[], stream: boolean) {
  requireValid(realpathSync(file) === file && /^[0-9a-f]{64}$/.test(expected));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    requireValid(
      s.isFile() &&
        s.nlink === 1 &&
        s.size <= (stream ? streamLimit : maxSize) &&
        s.uid === process.getuid?.() &&
        (s.mode & 0o077) === 0
    );
    function source(position: number, size: number) {
      if (stream) remaining();
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fd, bytes, offset, size - offset, position + offset);
        requireValid(count > 0);
        offset += count;
      }
      return bytes;
    }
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
      if (stream) {
        const reader = authenticatedReader(s.size, source, key, expected);
        const pin = unpack(root, reader, expected, receipt, true);
        reader.finish();
        requireValid(fstatSync(fd).size === s.size);
        return pin;
      }
      const bytes = source(0, s.size);
      requireValid(fstatSync(fd).size === s.size && digest(bytes) === expected);
      const plain = unseal(key, bytes);
      let offset = 0;
      return unpack(
        root,
        {
          length: plain.length,
          read(n) {
            const start = offset;
            offset += n;
            return plain.subarray(start, offset);
          },
        },
        expected,
        receipt,
        false
      );
    } finally {
      key.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

function unpack(
  root: string,
  bytes: { length: number; read(n: number): Buffer },
  expected: string,
  receipt: string[],
  stream: boolean
) {
  const header = bytes.read(4).readUInt32BE(0);
  requireValid(header > 0 && header <= 1024 ** 2 && header + 4 < bytes.length);
  const { ledger, entries } = JSON.parse(bytes.read(header).toString("utf8"));
  requireValid(
    Array.isArray(entries) && entries.length <= 10000 && ledger && !("sha256" in ledger)
  );
  const pin: Pin = { ...ledger, sha256: expected };
  const files = new Map<string, number | null>();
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
    if (name === "base/backup_manifest") requireValid(length > 0 && length <= SEGMENT);
    files.set(name, length);
    offset += length ?? 0;
  }
  requireValid(offset === bytes.length);
  const segments = [...files.keys()]
    .filter((n) => n.startsWith("wal/"))
    .map((n) => n.slice(4))
    .sort();
  const { last, zeroTail } = stream
    ? auditStream(pin, segments)
    : { last: audit(pin, segments), zeroTail: true };
  checkReceipt(pin, receipt);
  for (const name of [base, wal]) mkdirSync(join(root, name), { mode: 0o700 });
  let next = 0;
  for (const [name, size] of files) {
    const path = join(root, name);
    if (name.startsWith("wal/")) {
      const file = name.slice(4);
      requireValid(size === SEGMENT && segments[next] === file);
      const data = bytes.read(size);
      checkSegment(pin, data, next++, zeroTail && file === last);
      writeFileSync(path.replace(/\.partial$/, ""), data, { mode: 0o600, flag: "wx" });
    } else if (size === null) {
      mkdirSync(path, { mode: 0o700 });
    } else {
      const fd = openSync(path, "wx", 0o600);
      try {
        for (let left = size; left > 0; left -= chunk) {
          const data = bytes.read(Math.min(chunk, left));
          requireValid(writeSync(fd, data) === data.length);
        }
      } finally {
        closeSync(fd);
      }
    }
  }
  return pin;
}

async function verify(root: string, pin: Pin, database: "postgres" | "minsky", scale?: string[]) {
  const env = { PATH: `${pg}:/usr/bin:/bin`, HOME: root, LC_ALL: "C" };
  const timeout = () => (scale ? Math.min(900000, remaining()) : 45000);
  // Client tools only. The server runs in its own container.
  function run(tool: string, ...args: string[]) {
    const r = Bun.spawnSync([join(pg, tool), ...args], {
      env,
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeout(),
      maxBuffer: 1024 ** 2,
    });
    if (r.exitCode !== 0) throw Error(tool);
    return r.stdout.toString("utf8").trim();
  }
  for (const tool of ["pg_verifybackup", "pg_controldata", "pg_waldump"]) {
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
      "unix_socket_directories = '/tmp'",
      "unix_socket_permissions = 0700",
      `restore_command = '/bin/cp ${volumeRoot}/wal/%f %p'`,
      `recovery_target_timeline = '${pin.timeline}'`,
      "autovacuum = off",
      "default_transaction_read_only = on",
      "hot_standby = off",
    ].join("\n")}\n`
  );
  writeFileSync(join(dir, "recovery.signal"), "", { flag: "wx", mode: 0o600 });
  const server = new ReplayServer(root, timeout);
  const signals: NodeJS.EventEmitter = process;
  signals.on("SIGTERM", server.interrupt);
  signals.on("SIGINT", server.interrupt);
  try {
    const versions = server.versions();
    requireValid(versions.length === 3 && versions.every((v) => v.includes("(PostgreSQL) 17.")));
    await server.stage();
    server.start();
    try {
      await replay(server, pin, database, scale);
    } finally {
      await server.stop();
    }
  } finally {
    server.discard();
    signals.removeListener("SIGTERM", server.interrupt);
    signals.removeListener("SIGINT", server.interrupt);
  }
}

async function replay(server: ReplayServer, pin: Pin, database: string, scale?: string[]) {
  const attempts = scale ? 900 : 30;
  for (let attempt = 1; !server.ready(); attempt++) {
    if (scale) remaining();
    requireValid(attempt < attempts);
    await Bun.sleep(100);
  }
  const row = server.query(
    database,
    `SELECT json_build_array(pg_last_wal_replay_lsn(),array_agg(marker ORDER BY marker COLLATE "C"))
  FROM public.minsky_recovery_probe WHERE NOT pg_is_in_recovery()`
  );
  const [position, markers] = JSON.parse(row);
  reconcile(pin, position, markers);
  if (!scale) return;
  const result = server.query(
    database,
    `SELECT json_build_array(
           (SELECT array_agg(id) FROM (SELECT id FROM drizzle.__drizzle_migrations LIMIT 2) c),
           (SELECT array_agg(id) FROM (SELECT id FROM drizzle.__drizzle_migrations_reviewer LIMIT 2) r),
           (SELECT count(*) FROM public.bulk))`
  );
  reconcileScale(scale, JSON.parse(result));
}

async function main(args: string[]) {
  if (args.length === 0) {
    process.stdout.write(
      "Preview only. Verify a pinned synthetic PG17 archive, replay through the final partial in a disposable container without a network, reconcile markers and remove the copy. Usage: bun verify-recovery.ts --execute /absolute/archive.bin SHA256 SOURCE GENERATION SYSTEM TIMELINE POINT FLUSH END MARKERS_CSV [minsky] (anonymous key pipe on fd 3)\n"
    );
    return;
  }
  const stream = args[0] === "--execute" && args[1] === "--stream";
  const scale = stream ? args.splice(-3) : undefined;
  if (stream) args.splice(1, 1);
  const database = args.length === 12 && args[11] === "minsky" ? "minsky" : "postgres";
  requireValid(args.length === (database === "minsky" ? 12 : 11) && args[0] === "--execute");
  const root = mkdtempSync(`${privateRoot}/minsky-verify-`);
  let receipt;
  try {
    const pin = extract(args[1], args[2], root, args.slice(3, 11), stream);
    await verify(root, pin, database, scale);
    receipt = JSON.stringify({
      verified: true,
      scale,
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
