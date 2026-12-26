#!/usr/bin/env bun
/** Run only against a generated local Git fixture. No existing workspace is accepted. */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createLocalCloveHost } from "@minsky/domain/session/clove/host";
import {
  COMMIT_ARGS,
  GIT,
  carrierCommands,
  decode,
  generationPaths,
  runLocal,
} from "@minsky/domain/session/clove/seed";
import { provisionCloveVolume, type CloveVolume } from "@minsky/domain/session/clove/volume";
import {
  cleanupFreshnessMarker,
  readFreshnessMarker,
  writeFreshnessMarker,
} from "@minsky/domain/session/freshness-marker";

const SHARED = "@minsky/shared";
const MEMBER = "packages/shared";
const MANIFEST = "package.json";
const BRANCH = "private-edit";
const KEY = "pilot.private";
const INITIAL = "private dependency\n";
const IMPORT = "index.js";
const GIT_HEAD = "rev-parse";
const CONFIG = "config";
const LOCAL = "--local";
const GIT_IGNORE = ".gitignore";
const MAIN = "main";

function ensure(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function git(cwd: string, ...args: string[]) {
  return runLocal({ executable: GIT, cwd, home: dirname(cwd), args }).trimEnd();
}

function objectInventory(cwd: string) {
  const ids = git(cwd, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
  return new Set(ids.split("\n"));
}

// This is a real Bun workspace install with no registry or service dependency.
// The root name in Minsky's tracked Bun lock still uses the unscoped spelling.
function project(root: string) {
  const repository = join(root, MAIN);
  const file = (path: string, data: string) => writeFileSync(join(repository, path), data);
  const dependencies = { [SHARED]: "workspace:*" };
  const manifest = {
    name: "@edobry/minsky",
    workspaces: ["packages/*", "services/*"],
    dependencies,
  };
  const member = { name: SHARED, version: "1.0.0" };
  mkdirSync(join(repository, MEMBER), { recursive: true, mode: 0o700 });
  git(repository, "init", "--template=", "-b", MAIN);
  file(GIT_IGNORE, "node_modules/\n");
  file(MANIFEST, JSON.stringify(manifest));
  file(join(MEMBER, MANIFEST), JSON.stringify(member));
  file(join(MEMBER, IMPORT), INITIAL);
  file("bunfig.toml", "[test]\nrandomize = true\n");
  file(
    "bun.lock",
    JSON.stringify({
      lockfileVersion: 1,
      configVersion: 0,
      workspaces: { "": { name: "minsky", dependencies }, [MEMBER]: member },
      packages: { [SHARED]: [`${SHARED}@workspace:${MEMBER}`] },
    })
  );

  const commit = () => {
    git(repository, "add", ".");
    git(repository, ...COMMIT_ARGS);
    return git(repository, GIT_HEAD, "HEAD");
  };
  // An innocuous file exists only before the approved tip. Check the source itself
  // so a broken fixture cannot make an empty search appear to prove exclusion.
  const earlier = "removed-before-pin.txt";
  file(earlier, "An earlier version of the disposable Clove fixture.\n");
  const ancestor = commit();
  const blob = git(repository, GIT_HEAD, `HEAD:${earlier}`);
  unlinkSync(join(repository, earlier));
  const first = commit();
  const source = objectInventory(repository);
  ensure(source.has(ancestor) && source.has(blob) && source.has(first), "Missing fixture history");
  ensure(git(repository, "ls-tree", "HEAD", "--", earlier) === "", "Fixture tip retained a file");
  return {
    repository,
    first,
    ancestor,
    blob,
    sourceEdit() {
      file("README.md", "New source only\n");
      return commit();
    },
    inputEdit() {
      // Changing the root manifest's install key must invalidate the old generation.
      file(MANIFEST, JSON.stringify({ ...manifest, private: true }));
      return commit();
    },
  };
}

function cleanClone(volume: CloveVolume) {
  const repo = volume.repoPath;
  const dependency = join(repo, "node_modules", SHARED);
  ensure(lstatSync(dependency).isSymbolicLink(), "Missing Bun workspace link");
  ensure(realpathSync(dependency) === join(repo, MEMBER), "Bun linked another checkout");
  const file = join(dependency, IMPORT);
  ensure(readFileSync(file, "utf8") === INITIAL, "Shared dependency edit");
  ensure(
    !git(repo, CONFIG, LOCAL, "--list", "--name-only").split("\n").includes(KEY),
    "Shared config"
  );
  ensure(!readFreshnessMarker(repo), "Shared freshness marker");
  return file;
}

function isolate(left: CloveVolume, right: CloveVolume) {
  ensure(left.generation === right.generation && left.backingId !== right.backingId, "Image reuse");
  for (const { repoPath } of [left, right]) {
    git(repoPath, "switch", "-c", BRANCH);
    ensure(git(repoPath, "branch", "--show-current") === BRANCH, "Branch isolation");
  }
  const repo = left.repoPath;
  const file = cleanClone(left);
  const marker = {
    mainRef: "origin/main",
    sha: left.sourceCommit,
    toolName: "fixture",
    ts: "2000-01-01T00:00:00Z",
  };
  writeFileSync(file, "only left\n");
  git(repo, CONFIG, LOCAL, KEY, "left");
  ensure(writeFreshnessMarker(repo, marker).ok, "Marker write");
  ensure(Bun.deepEquals(readFreshnessMarker(repo), marker), "Marker read");
  ensure(readFileSync(file, "utf8") === "only left\n", "Private dependency write");
  ensure(git(repo, CONFIG, LOCAL, KEY) === "left", "Private config write");
  cleanClone(right);
  writeFileSync(file, INITIAL);
  git(repo, CONFIG, LOCAL, "--unset", KEY);
  cleanupFreshnessMarker(repo);
  cleanClone(left);
}

type Host = ReturnType<typeof createLocalCloveHost>;
const missing = (path: string) => lstatSync(path, { throwIfNoEntry: false }) === undefined;

// Reachable only with this invocation's in-memory receipts. The outer Git checkout
// ignores repo/, so Clove's clean-worktree check cannot protect the inner files.
function discard(host: Host, volume: CloveVolume, binary: string) {
  const unlock = host.lock();
  try {
    const { id, generation, backingPath, mountPath, backingId, recordPath } = volume;
    const paths = generationPaths(host.root, host.profile, generation);
    const { clove } = carrierCommands(paths, binary, runLocal);
    const dir = dirname(backingPath);
    const pending = join(dir, "remove-when-free.json");
    const exact = z.tuple([z.literal(id)]);
    cleanClone(volume);
    host.verify(volume);
    const meta = decode(readFileSync(join(dir, "meta.json"), "utf8"));
    const identity = z.object({
      name: z.literal(id),
      branch: z.literal(id),
      path: z.literal(mountPath),
      mount: z.literal(mountPath),
      golden_generation: z.literal(1),
    });
    ensure(identity.safeParse(meta).success && missing(pending), "Unsafe clone metadata");
    ensure(Bun.deepEquals(clove("ps", id), { [id]: [] }), "Busy fixture");
    ensure(
      z.object({ unmounted: exact }).safeParse(clove("unmount", id)).success,
      "Unmount failed"
    );

    // v0.1.67 can schedule deferred removal on an attached clone. Prove it detached
    // before issuing remove, and check the retained image is still the one we own.
    const disk = lstatSync(backingPath, { bigint: true });
    const images = runLocal({
      executable: "/usr/bin/hdiutil",
      args: ["info"],
      cwd: paths.carrier,
      home: paths.home,
    });
    ensure(
      disk.isFile() &&
        disk.nlink === 1n &&
        realpathSync(backingPath) === backingPath &&
        `${disk.dev}:${disk.ino}` === backingId &&
        missing(pending) &&
        images.trim().length > 0 &&
        !images.includes(backingPath) &&
        !images.includes(mountPath) &&
        (missing(mountPath) || lstatSync(mountPath).dev === lstatSync(dirname(mountPath)).dev),
      "Unconfirmed detach"
    );
    const removed = z.object({
      removed: exact,
      when_free: z.strictObject({}),
      trashed: z.tuple([]),
      removed_worktrees: z.tuple([]),
    });
    const result = clove("remove", id, "--purge", "--no-teardown");
    ensure(removed.safeParse(result).success && missing(dir) && missing(mountPath), "Purge failed");
    renameSync(recordPath, `${recordPath}.released`);
  } finally {
    unlock();
  }
}

let phase = "arguments";
let fixture: string | undefined;

async function smoke(binary: string) {
  phase = "create fixture";
  fixture = mkdtempSync(join(realpathSync("/tmp"), "minsky-clove-smoke-"));
  const source = project(fixture);
  const host = createLocalCloveHost({
    trustedRepository: source.repository,
    cloveBinary: binary,
    fixtureState: fixture,
  });
  const issue = async (targetCommit: string) => {
    const volume = await provisionCloveVolume({ id: crypto.randomUUID(), targetCommit }, host);
    const objects = objectInventory(volume.repoPath);
    ensure(
      objects.has(volume.sourceCommit) &&
        !objects.has(source.ancestor) &&
        !objects.has(source.blob),
      "Unexpected historical objects"
    );
    return volume;
  };

  phase = "warm first clone";
  const left = await issue(source.first);
  phase = "reuse across a source edit";
  const later = source.sourceEdit();
  const right = await issue(later);
  phase = "isolation";
  isolate(left, right);
  phase = "discard first clone";
  discard(host, left, binary);
  phase = "verify clean third clone";
  const third = await issue(later);
  ensure(third.generation === left.generation, "Unexpected generation change");
  cleanClone(third);
  phase = "discard second clone";
  discard(host, right, binary);
  phase = "change install inputs";
  const changed = await issue(source.inputEdit());
  ensure(changed.generation !== third.generation, "Reused incompatible seed");
  cleanClone(changed);
  phase = "discard third clone";
  discard(host, third, binary);
  phase = "discard changed clone";
  discard(host, changed, binary);
  return {
    fixture,
    status: "passed",
    isolated: true,
    marker: true,
    historyExcluded: true,
    reused: true,
    changedInputRebuilt: true,
    removed: 4,
    retainedGenerations: 2,
  };
}

try {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { execute: { type: "boolean" }, clove: { type: "string" } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.execute) {
    console.log(
      JSON.stringify({
        status: "preview",
        plan: "Generate local fixtures, warm two images, create and purge four clones, at most two mounted. Retain isolated bases for inspection.",
        execute: "bun scripts/verify-clove-workspace.ts --clove /absolute/path/to/clove --execute",
      })
    );
  } else {
    ensure(
      typeof values.clove === "string" && values.clove.startsWith("/"),
      "Expected --clove with an absolute path"
    );
    console.log(JSON.stringify(await smoke(values.clove)));
  }
} catch (error) {
  // Keep arbitrary tool output, filenames from Git and config values out of the report.
  const message = error instanceof Error ? error.message : "";
  const quarantined = /^Clove (build|mount|publication) failed, quarantined [a-f\d-]+$/.test(
    message
  );
  console.error(
    JSON.stringify({ status: "failed", phase, fixture, reason: quarantined ? message : undefined })
  );
  process.exitCode = 1;
}
