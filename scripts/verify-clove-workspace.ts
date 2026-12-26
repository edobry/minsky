#!/usr/bin/env bun
/** Run only against a generated local Git fixture. No existing workspace is accepted. */
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createLocalCloveHost } from "@minsky/domain/session/clove/host";
import { COMMIT_ARGS, GIT, decode, runLocal } from "@minsky/domain/session/clove/seed";
import { fixtureOperation } from "@minsky/domain/session/clove/storage";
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

const PILOT_PR = 73;
const missing = (path: string) => lstatSync(path, { throwIfNoEntry: false }) === undefined;

async function expectRetained(root: string, volume: CloveVolume, reason: string) {
  const { id, recordPath, backingPath } = volume;
  try {
    await fixtureOperation(root, id, "release", PILOT_PR);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(reason)) throw error;
    ensure(!missing(recordPath) && !missing(backingPath), "Refusal lost an owned image");
    return;
  }
  throw new Error("Unsafe fixture release");
}

async function exerciseResume(root: string, volume: CloveVolume, remote: string) {
  const { id, repoPath: repo, mountPath, sourceCommit } = volume;
  const logical = join(root, "sessions", id);
  const edit = join(logical, MEMBER, IMPORT);
  const ignored = join(logical, "node_modules", "ignored-work");
  const sentinel = `unique-${id}\n`;
  const marker = {
    mainRef: "origin/main",
    sha: sourceCommit,
    toolName: "fixture",
    ts: "2000-01-01T00:00:00Z",
  };
  git(repo, "remote", "add", "origin", remote);
  git(repo, "branch", MAIN, sourceCommit);
  git(repo, CONFIG, LOCAL, "core.hooksPath", ".husky/_");
  writeFileSync(ignored, sentinel);
  writeFileSync(edit, sentinel);
  ensure(writeFreshnessMarker(repo, marker).ok, "Resume marker failed");
  phase = "suspend a dirty checkout";
  await fixtureOperation(root, id, "suspend");
  ensure(lstatSync(logical).isSymbolicLink() && missing(edit), "Expected detached logical link");
  await expectRetained(root, volume, "mount missing");
  phase = "resume dirty checkout";
  const restored = await fixtureOperation(root, id, "resume");
  ensure(restored === logical && realpathSync(logical) === repo, "Wrong logical checkout");
  ensure(realpathSync(dirname(repo)) === mountPath, "Wrong mount after resume");
  ensure(readFileSync(ignored, "utf8") === sentinel, "Ignored work missing");
  ensure(readFileSync(edit, "utf8") === sentinel, "Uncommitted edit missing");
  ensure(git(repo, "branch", "--show-current") === BRANCH, "Worker branch missing");
  ensure(Bun.deepEquals(readFreshnessMarker(repo), marker), "Marker missing after resume");
  phase = "refuse dirty checkout";
  await expectRetained(root, volume, "dirty");
  writeFileSync(edit, INITIAL);
  cleanupFreshnessMarker(repo);
  phase = "refuse busy checkout";
  const fd = openSync(ignored, "r");
  try {
    await expectRetained(root, volume, "idle");
  } finally {
    closeSync(fd);
  }
  phase = "publish to isolated remote";
  writeFileSync(edit, sentinel);
  git(repo, "add", "--", join(MEMBER, IMPORT));
  git(repo, ...COMMIT_ARGS);
  const tip = git(repo, GIT_HEAD, "HEAD");
  const branch = `refs/heads/${BRANCH}`;
  git(repo, "push", "origin", `HEAD:${branch}`);
  ensure(git(remote, GIT_HEAD, branch) === tip, "Branch was not published");
  git(remote, "update-ref", branch, sourceCommit, tip);
  ensure(
    git(repo, GIT_HEAD, `refs/remotes/origin/${BRANCH}`) === tip,
    "Missing stale tracking ref"
  );
  phase = "refuse stale tracking evidence";
  await expectRetained(root, volume, "published");
  // Simulate a merged PR after the branch is deleted and main has advanced.
  git(remote, "update-ref", `refs/pull/${PILOT_PR}/head`, tip);
  git(remote, "update-ref", "-d", branch, sourceCommit);
  ensure(git(remote, GIT_HEAD, MAIN) !== sourceCommit, "Fixture main did not advance");
}

async function discard(root: string, volume: CloveVolume, prNumber?: number) {
  const { id, repoPath, recordPath, backingPath, mountPath } = volume;
  if (!prNumber) {
    cleanClone(volume);
    const branch = git(repoPath, "branch", "--show-current") || id;
    git(repoPath, "push", join(root, "published.git"), `HEAD:refs/heads/${branch}`);
  }
  const logical = join(root, "sessions", id);
  const refused = await fixtureOperation(root, id, "confirm-release").then(
    () => false,
    (error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes("release has not completed")) {
        throw error;
      }
      return true;
    }
  );
  ensure(refused && !missing(logical) && !missing(backingPath), "Premature record deletion");
  ensure((await fixtureOperation(root, id, "release", prNumber)) === logical, "Release missing");
  const receipt = readFileSync(recordPath, "utf8");
  ensure(
    z.object({ id: z.literal(id), state: z.literal("released") }).safeParse(decode(receipt))
      .success &&
      missing(dirname(backingPath)) &&
      missing(mountPath) &&
      missing(logical),
    "Release left a volume, link or backing behind"
  );
  ensure(
    (await fixtureOperation(root, id, "confirm-release")) === logical,
    "Release was not confirmed before record deletion"
  );
  ensure(
    (await fixtureOperation(root, id, "release", prNumber)) === logical,
    "Repeated release failed"
  );
  ensure(readFileSync(recordPath, "utf8") === receipt, "Repeated disposal changed the receipt");
}

let phase = "arguments";
let fixture: string | undefined;

async function smoke(binary: string) {
  phase = "create fixture";
  fixture = mkdtempSync(join(realpathSync("/tmp"), "minsky-clove-smoke-"));
  const source = project(fixture);
  const remote = join(fixture, "published.git");
  git(fixture, "init", "--bare", "--template=", "-b", MAIN, remote);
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
  git(source.repository, "push", remote, MAIN);
  await exerciseResume(fixture, left, remote);
  phase = "discard first clone";
  await discard(fixture, left, PILOT_PR);
  phase = "verify clean third clone";
  const third = await issue(later);
  ensure(third.generation === left.generation, "Unexpected generation change");
  cleanClone(third);
  phase = "discard second clone";
  await discard(fixture, right);
  phase = "change install inputs";
  const changedTip = source.inputEdit();
  // The new tip is absent from the remote. Publish its full ancestry from the source
  // before the one-commit seed tries to create a branch pointing at it.
  phase = "publish changed input history";
  git(source.repository, "push", remote, MAIN);
  ensure(git(remote, GIT_HEAD, MAIN) === changedTip, "Changed input was not published");
  phase = "allocate changed input";
  const changed = await issue(changedTip);
  ensure(changed.generation !== third.generation, "Reused incompatible seed");
  cleanClone(changed);
  phase = "discard third clone";
  await discard(fixture, third);
  phase = "discard changed clone";
  await discard(fixture, changed);
  ensure(readdirSync(join(fixture, "clove", "mounts")).length === 0, "Unexpected mount remains");
  return {
    fixture,
    status: "passed",
    isolated: true,
    remounted: true,
    dirtyAndBusyRefused: true,
    staleTrackingRefused: true,
    retainedPrHead: true,
    confirmedBeforeRecordDeletion: true,
    repeatedRelease: true,
    remainingMounts: 0,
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
        plan: "Generate an offline repository and remote, warm two images, create four clones with at most two mounted. Remount a dirty copy, refuse busy, dirty and unpublished removal, verify publication, purge once and repeat. Retain detached bases.",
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
