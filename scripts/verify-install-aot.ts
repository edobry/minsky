#!/usr/bin/env bun
/** Disposable installer lifecycle rehearsal. No writes outside a fresh temporary directory. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installNative, parseInstallArgs } from "./install-aot";
import { publishNativeDistribution } from "./lib/native-distribution-build";
import { receiptPath, recordVerification, verifiedDigest } from "./lib/native-receipt";

const root = mkdtempSync(join(tmpdir(), "native installer "));
const prefix = join(root, "test prefix");
const bin = join(prefix, "bin");
const js = join(bin, "minsky");
const native = join(bin, "minsky-aot");

function fixture(version: string) {
  const exe = join(root, version);
  writeFileSync(exe, version, { mode: 0o755 });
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

/** Reproduce the original release layout independently of the current installer. */
function installLegacyFixture(): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["file", "", 0o111, 6]))
    .update("legacy")
    .update(JSON.stringify(["directory", "assets"]))
    .update(JSON.stringify(["file", join("assets", "data"), 0, 4]))
    .update("data")
    .digest("hex");
  const id = createHash("sha256").update(digest).digest("hex");
  const dir = join(bin, ".minsky-aot", id);
  const assets = join(dir, "minsky-aot.assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(dir, "previous"), digest);
  writeFileSync(join(dir, "minsky-aot"), "legacy", { mode: 0o755 });
  writeFileSync(join(assets, "data"), "data");
  writeFileSync(join(assets, ".verified-sha256"), digest);
  symlinkSync(join(".minsky-aot", id, "minsky-aot"), native);
  return assets;
}

function verifyBuildReplacement(): void {
  const output = fixture("output");
  const sibling = `${output}.assets`;
  mkdirSync(sibling);
  const existing = join(sibling, "existing");
  writeFileSync(existing, "keep");
  const staged = fixture("verified");
  const lock = `${output}.publish-lock`;
  // Another publisher is between checking ownership and completing its moves.
  mkdirSync(lock);
  const before = verifiedDigest(output);
  const pending = verifiedDigest(staged);
  assert.throws(() => publishNativeDistribution(staged, output), /publication lock/);
  assert.equal(verifiedDigest(output), before);
  assert.equal(verifiedDigest(staged), pending);
  rmdirSync(lock);
  publishNativeDistribution(staged, output);
  assert.equal(readFileSync(output, "utf8"), "verified");
  verifiedDigest(output);
  const unchecked = join(root, "unchecked");
  writeFileSync(unchecked, "unchecked", { mode: 0o755 });
  publishNativeDistribution(unchecked, output);
  assert(!existsSync(receiptPath(output)));
  assert.equal(readFileSync(existing, "utf8"), "keep");

  // A file at the new receipt path may predate this installer.
  writeFileSync(receiptPath(output), "unrelated");
  assert.throws(() => publishNativeDistribution(fixture("replacement"), output), /changed/);
  assert.equal(readFileSync(output, "utf8"), "unchecked");
  assert.equal(readFileSync(receiptPath(output), "utf8"), "unrelated");
  assert(!existsSync(lock));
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
  assert.equal(readFileSync(realpathSync(native), "utf8"), "second");
  assert.equal(readdirSync(dirname(realpathSync(native))).length, 3);
  const validReceipt = readFileSync(receiptPath(invalid));
  writeFileSync(receiptPath(invalid), "wrong");
  assert.throws(() => run("install", invalid), /changed/);
  assert.equal(readFileSync(native, "utf8"), "second");
  writeFileSync(receiptPath(invalid), validReceipt);
  writeFileSync(invalid, "changed executable");
  assert.throws(() => run("install", invalid), /changed/);
  assert.equal(readFileSync(native, "utf8"), "second");
  const damaged = receiptPath(realpathSync(native));
  const damagedReceipt = readFileSync(damaged, "utf8");
  unlinkSync(damaged);
  run("rollback");
  writeFileSync(damaged, damagedReceipt);
  assert.equal(readlinkSync(native), original);
  const added = join(dirname(realpathSync(native)), "unowned");
  writeFileSync(added, "keep");
  assert.throws(() => run("uninstall"), /Unexpected native release contents/);
  assert.equal(readFileSync(added, "utf8"), "keep");
  unlinkSync(added);
  run("uninstall");
  assert(!existsSync(join(bin, ".minsky-aot")));
  assert.throws(() => readlinkSync(native), /ENOENT/);
  assert.equal(readFileSync(js, "utf8"), "javascript");
  const assets = installLegacyFixture();
  run("install", first);
  assert.equal(readFileSync(native, "utf8"), "first");
  assert(!existsSync(`${realpathSync(native)}.assets`));
  run("rollback");
  assert.equal(readFileSync(native, "utf8"), "legacy");
  const data = join(assets, "data");
  writeFileSync(data, "changed");
  assert.throws(() => run("uninstall"), /changed/);
  assert.equal(readFileSync(data, "utf8"), "changed");
  writeFileSync(data, "data");
  run("uninstall");
  assert(!existsSync(join(bin, ".minsky-aot")));
  assert.equal(readFileSync(js, "utf8"), "javascript");
  verifyBuildReplacement();
  console.log("PASS installer lifecycle, legacy rollback and build replacement");
} finally {
  rmSync(root, { recursive: true, force: true });
}
