#!/usr/bin/env bun
/** Disposable installer lifecycle rehearsal. No writes outside a fresh temporary directory. */
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installNative, parseInstallArgs } from "./install-aot";
import { recordVerification } from "./lib/native-receipt";

const root = mkdtempSync(join(tmpdir(), "native installer "));
const prefix = join(root, "test prefix");
const bin = join(prefix, "bin");
const js = join(bin, "minsky");
const native = join(bin, "minsky-aot");

function fixture(version: string) {
  const exe = join(root, version);
  mkdirSync(`${exe}.assets`);
  writeFileSync(exe, version, { mode: 0o755 });
  writeFileSync(`${exe}.assets/data`, version);
  recordVerification(exe);
  return exe;
}

function run(action: string, source?: string, execute = true) {
  installNative(
    parseInstallArgs([
      action,
      `--prefix=${prefix}`,
      ...(source ? [`--source=${source}`] : []),
      ...(execute ? ["--execute"] : []),
    ])
  );
}

try {
  const first = fixture("first");
  const second = fixture("second");
  const invalid = fixture("invalid");
  run("install", first, false);
  assert(!existsSync(prefix));
  mkdirSync(bin, { recursive: true });
  writeFileSync(js, "javascript");
  symlinkSync(js, native);
  assert.throws(() => run("install", first), /Foreign/);
  assert.equal(readlinkSync(native), js);
  unlinkSync(native);
  run("install", first);
  const original = readlinkSync(native);
  // Simulate process loss after publishing the pair but before first link creation.
  unlinkSync(native);
  run("install", first);
  assert.equal(readlinkSync(native), original);
  run("install", second);
  assert.notEqual(readlinkSync(native), original);
  assert.equal(readFileSync(`${realpathSync(native)}.assets/data`, "utf8"), "second");
  writeFileSync(`${invalid}.assets/data`, "wrong");
  assert.throws(() => run("install", invalid), /changed/);
  assert.equal(readFileSync(native, "utf8"), "second");
  writeFileSync(`${invalid}.assets/data`, "invalid");
  writeFileSync(invalid, "changed executable");
  assert.throws(() => run("install", invalid), /changed/);
  assert.equal(readFileSync(native, "utf8"), "second");
  const damaged = `${realpathSync(native)}.assets/data`;
  unlinkSync(damaged);
  run("rollback");
  writeFileSync(damaged, "second");
  assert.equal(readlinkSync(native), original);
  const added = `${realpathSync(native)}.assets/unowned`;
  writeFileSync(added, "keep");
  assert.throws(() => run("uninstall"), /changed/);
  assert.equal(readFileSync(added, "utf8"), "keep");
  unlinkSync(added);
  run("uninstall");
  assert(!existsSync(join(bin, ".minsky-aot")));
  assert.throws(() => readlinkSync(native), /ENOENT/);
  assert.equal(readFileSync(js, "utf8"), "javascript");
  console.log("PASS installer lifecycle");
} finally {
  rmSync(root, { recursive: true, force: true });
}
