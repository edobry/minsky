import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { z } from "zod";
import { MINSKY_INSTALL } from "../workspace-image-inputs";
import {
  absent,
  completeMutation,
  create,
  imageFile,
  lockProfile,
  mutationPath,
  owned,
  read,
  replaceOwner,
  sync,
  type CloveControls,
} from "./host";
import {
  checkIdle,
  checkPublication,
  checkRemoval,
  operate,
  pullRef,
  type GitEvidence,
  type LifecycleHost,
  type Operation,
} from "./lifecycle";
import {
  BUN_VERSION,
  CARRIER,
  CLOVE_SHA256,
  CONFIG_FILE,
  GIT,
  SEED_FILE,
  carrierPlan,
  checkConfig,
  checkGolden,
  checkToolchain,
  decode,
  digest,
  generationPaths,
  runChecked,
  safePath,
  type GenerationPaths,
} from "./seed";
import {
  commitId,
  identifyBacking,
  ownerPath,
  volumePaths,
  workspaceId,
  type CloveVolume,
} from "./volume";

import {
  CLOVE,
  DELETING_SUFFIX as DELETING,
  SESSIONS,
  isManagedPath,
  localProbe,
} from "../../utils/managed-workspace-path";

const GIT_DIR = ".git";
const DISK = "/usr/sbin/diskutil";
const IMAGES = "/usr/bin/hdiutil";
const EMPTY = "/var/empty";
const META = "meta.json";
const PENDING = "remove-when-free.json";
const REV_PARSE = "rev-parse";
const REFS = "--format=%(objectname)%09%(refname)";
const HEAD = "HEAD";
const noEntry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const schema = z.strictObject({
  id: workspaceId,
  generation: workspaceId,
  state: z.enum(["mounted", "attaching", "releasing", "released"]),
  kind: z.literal(CLOVE),
  profile: z.string().regex(/^[a-f0-9]{32}$/),
  sourceCommit: commitId,
  targetCommit: commitId,
  recordPath: z.string(),
  mountPath: z.string(),
  repoPath: z.string(),
  logicalPath: z.string(),
  device: z.string().regex(/^\/dev\/disk\d+s\d+$/),
  volumeUUID: z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i),
  backingPath: z.string(),
  backingId: z.string().regex(/^\d+:\d+$/),
  trustedRepository: z.string(),
  cloveBinary: z.string(),
  bunBinary: z.string(),
});
type Owner = z.infer<typeof schema>;

export function checkOwner(value: unknown, root: string, id: string): Owner {
  const unresolved = z.object({ state: z.enum(["reserved", "quarantined"]) }).safeParse(value);
  if (unresolved.success)
    throw new Error(`Clove allocation ${unresolved.data.state}, inspect owner`);
  const owner = schema.safeParse(value).data;
  if (!owner) throw new Error("Missing or invalid Clove owner marker");
  const paths = volumePaths(root, id);
  const { state } = generationPaths(root, owner.profile, owner.generation);
  const backing = join(state, "clones", id);
  if (
    owner.id !== id ||
    owner.logicalPath !== join(dirname(root), SESSIONS, id) ||
    owner.mountPath !== paths.mountPath ||
    owner.repoPath !== paths.repoPath ||
    owner.recordPath !== paths.recordPath ||
    ![join(backing, "image.asif"), join(backing, "image.sparseimage")].includes(owner.backingPath)
  )
    throw new Error("Clove owner path or generation mismatch");
  for (const path of [owner.trustedRepository, owner.cloveBinary, owner.bunBinary]) safePath(path);
  return owner;
}

export function checkManifest(owner: Owner, repo: unknown, clone: unknown, commit: string) {
  const { carrier } = generationPaths(
    dirname(dirname(owner.recordPath)),
    owner.profile,
    owner.generation
  );
  const repoSchema = z.object({
    root: z.literal(carrier),
    name: z.literal(CARRIER),
    backend: z.literal(basename(owner.backingPath) === "image.asif" ? "asif" : "sparse"),
  });
  const profile = z.object({
    name: z.literal(owner.id),
    branch: z.literal(owner.id),
    path: z.literal(owner.mountPath),
    mount: z.literal(owner.mountPath),
    base: z.literal("main"),
    golden_commit: z.literal(commit),
    golden_generation: z.literal(1),
    failed_steps: z.tuple([]),
    forked_from: z.never().optional(),
  });
  if (!repoSchema.safeParse(repo).success || !profile.safeParse(clone).success) {
    throw new Error("Unverified Clove manifest");
  }
}

export function checkDetached(images: string, owner: Owner) {
  if (
    !/^framework\s*:\s*\S+/m.test(images) ||
    !/^driver\s*:\s*\S+/m.test(images) ||
    images.includes(owner.backingPath) ||
    images.includes(owner.mountPath)
  )
    throw new Error("Cannot confirm Clove detach");
}

export function checkRepository(url: string) {
  const match = /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)$/i.exec(url);
  if (!match?.[2] || !/^[a-z0-9_]/i.test(match[2])) {
    throw new Error("Expected a trusted GitHub repository");
  }
  return url;
}

// Parse local config with --no-includes from outside the checkout. No external
// helpers, hooks, filters, alternate work trees or inherited config in Git probes.
export function checkGitConfig(config: string, carrier: boolean) {
  const rows = config.split("\0");
  const safeCore =
    /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)\n(?:0|true|false)$/;
  const safeWorker =
    /^(?:remote\.[^\n]+\.(?:url|fetch|pushurl)|branch\.[^\n]+\.(?:remote|merge|pushremote)|user\.(?:name|email)|core\.hookspath)\n/;
  if (
    rows.pop() !== "" ||
    !rows.includes("core.bare\nfalse") ||
    !rows.includes("core.repositoryformatversion\n0") ||
    rows.some((row) => !safeCore.test(row) && (carrier || !safeWorker.test(row)))
  )
    throw new Error("Unverified Git config");
}

export interface Publication {
  /** From the workspace's database record, never from the worker's Git config. */
  repository: string;
  prNumber?: number;
}

interface ReleaseAuthority extends Publication {
  checkPresence: LifecycleHost["checkPresence"];
}

const git = (cwd: string, ...args: string[]) =>
  runChecked({
    executable: GIT,
    cwd,
    home: EMPTY,
    args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    quiet: true,
  });

export function checkAlternate(value: string, trustedRepository: string) {
  if (value !== `${trustedRepository}/.git/objects\n`) {
    throw new Error("Unverified Clove alternate object store");
  }
}

async function verifyConfig(repo: string, trustedRepository?: string) {
  const dir = join(repo, GIT_DIR);
  owned(dir, "dir");
  const file = join(dir, "config");
  owned(file);
  const alternate = join(dir, "objects/info/alternates");
  if (!absent(alternate)) {
    if (!trustedRepository) throw new Error("Unexpected Clove carrier alternates");
    checkAlternate(read(alternate), trustedRepository);
    owned(join(trustedRepository, GIT_DIR, "objects"), "dir");
  }
  for (const name of [
    "config.worktree",
    "commondir",
    "info/grafts",
    "objects/info/http-alternates",
  ]) {
    if (!absent(join(dir, name))) throw new Error("Redirected Clove Git checkout");
  }
  const config = await git(EMPTY, "config", "--no-includes", "--null", "--file", file, "--list");
  checkGitConfig(config, !trustedRepository);
}

async function localEvidence(repo: string, trustedRepository: string): Promise<GitEvidence> {
  const dir = join(repo, GIT_DIR);
  await verifyConfig(repo, trustedRepository);
  const operations = [
    "MERGE_HEAD",
    "MERGE_MSG",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "BISECT_LOG",
    "BISECT_START",
    "AUTO_MERGE",
    "sequencer",
    "rebase-apply",
    "rebase-merge",
    "refs/stash",
    "logs/refs/stash",
    "modules",
    "worktrees",
    "info/sparse-checkout",
  ].filter((name) => !absent(join(dir, name)));
  const locks = await runChecked({
    executable: "/usr/bin/find",
    cwd: dir,
    home: EMPTY,
    args: ["-x", ".", "(", "-name", "*.lock", "-o", "-type", "l", ")", "-print0"],
    quiet: true,
  });
  if (locks) operations.push("lock or redirected metadata");
  const get = (...args: string[]) => git(repo, ...args);
  const roots = await get(REV_PARSE, "--show-toplevel", "--absolute-git-dir");
  if (roots !== `${repo}\n${dir}\n`) throw new Error("Unexpected Clove Git checkout");
  const head = (await get(REV_PARSE, "--verify", "HEAD^{commit}")).trimEnd();
  const refs = await get("for-each-ref", REFS);
  const mergedBranches = await get("for-each-ref", REFS, "--merged=HEAD", "refs/heads");
  const worktrees = await get("worktree", "list", "--porcelain", "-z");
  const entries = await get("ls-files", "-v", "--stage", "-z");
  const status = await get(
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none"
  );
  return { head, refs, mergedBranches, worktrees, entries, status, operations };
}

async function advertised(publication: Publication, fixtureRemote?: string) {
  const { repository, prNumber } = publication;
  const args = ["-c", "http.followRedirects=false", "ls-remote", "--refs"];
  if (fixtureRemote) {
    owned(fixtureRemote, "dir");
    if (repository !== fixtureRemote) throw new Error("Unexpected fixture remote");
    args.push(fixtureRemote);
  } else {
    args.push(checkRepository(repository));
  }
  args.push("refs/heads/*", "refs/tags/*");
  const pr = pullRef(prNumber);
  if (pr) args.push(pr);
  return runChecked({
    executable: GIT,
    cwd: EMPTY,
    home: EMPTY,
    args,
    https: !fixtureRemote,
    quiet: true,
  });
}

function validateLink(owner: Owner, optional = false) {
  const { logicalPath } = owner;
  owned(dirname(logicalPath), "dir");
  if (!absent(`${logicalPath}${DELETING}`)) throw new Error("Competing Clove workspace path");
  const link = noEntry(logicalPath);
  if (!link && optional) return false;
  if (
    !link?.isSymbolicLink() ||
    link.uid !== process.getuid?.() ||
    link.nlink !== 1 ||
    readlinkSync(logicalPath) !== owner.repoPath
  )
    throw new Error("Missing or changed Clove workspace link");
  return true;
}

function checkRegistration(owner: Owner, paths: GenerationPaths) {
  const { id, mountPath, backingPath } = owner;
  const dir = dirname(backingPath);
  const admin = join(paths.carrier, GIT_DIR, "worktrees", `clove-${id}`);
  owned(admin, "dir");
  const image = imageFile(dir);
  if (
    image.id !== owner.backingId ||
    image.path !== backingPath ||
    read(join(admin, "gitdir")) !== `${mountPath}/.git\n` ||
    read(join(admin, "commondir")) !== "../..\n" ||
    read(join(admin, HEAD)) !== `ref: refs/heads/${id}\n` ||
    !absent(join(dir, PENDING)) ||
    !absent(join(dir, "placed")) ||
    !absent(join(dir, "checkpoints"))
  )
    throw new Error("Clove backing, registration or pending deletion changed");
  return admin;
}

async function proveIdle(owner: Owner, paths: GenerationPaths) {
  const file = join(owner.repoPath, GIT_DIR, HEAD);
  const stat = owned(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const handle = fstatSync(fd);
    if (
      !handle.isFile() ||
      stat.ino !== handle.ino ||
      handle.dev !== lstatSync(owner.mountPath).dev
    ) {
      throw new Error("Unverified Clove idle probe");
    }
    const output = await runChecked({
      executable: "/usr/sbin/lsof",
      cwd: paths.carrier,
      home: paths.home,
      args: ["-nP", "-Fpf", "+f", "--", owner.mountPath],
      quiet: true,
    });
    checkIdle(output, process.pid, fd);
  } finally {
    closeSync(fd);
  }
}

interface MountEntry {
  dev: bigint;
  ino: bigint;
  isDirectory(): boolean;
}

interface MountProbe {
  stat(path: string): MountEntry | undefined;
  canonical(path: string): string;
  empty(path: string): boolean;
}

const mountProbe: MountProbe = {
  stat: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  canonical: realpathSync,
  empty: (path) => readdirSync(path).length === 0,
};

export function observeMountpoint(path: string, probe: MountProbe = mountProbe) {
  function snapshot() {
    const parentPath = dirname(path);
    const parent = probe.stat(parentPath);
    if (!parent?.isDirectory() || probe.canonical(parentPath) !== parentPath) {
      throw new Error("Invalid Clove mountpoint parent");
    }
    const mount = probe.stat(path);
    if (
      mount &&
      (!mount.isDirectory() ||
        probe.canonical(path) !== path ||
        (mount.dev === parent.dev && !probe.empty(path)))
    ) {
      throw new Error("Occupied Clove mountpoint");
    }
    return {
      parentDev: parent.dev,
      parentIno: parent.ino,
      mountDev: mount?.dev,
      mountIno: mount?.ino,
    };
  }

  const before = snapshot();
  const device = before.mountDev !== before.parentDev ? before.mountDev : undefined;
  function check() {
    if (!Bun.deepEquals(before, snapshot())) throw new Error("Clove mountpoint changed");
  }

  return {
    device,
    check,
    runDetached<T>(start: () => T) {
      if (device !== undefined) throw new Error("Unexpected Clove attachment");
      check();
      return start();
    },
  };
}

function localLifecycle(
  initial: Owner,
  root: string,
  publication?: ReleaseAuthority,
  fixtureRemote?: string
): LifecycleHost {
  let owner = initial;
  let published: GitEvidence | undefined;
  let inspected: ReturnType<typeof observeMountpoint> | undefined;
  const {
    id,
    generation,
    sourceCommit,
    repoPath,
    mountPath,
    recordPath,
    backingPath,
    trustedRepository,
    profile,
    cloveBinary,
    bunBinary,
  } = owner;
  const paths = generationPaths(root, profile, generation);
  const { dir, home, carrier, state } = paths;
  const clone = dirname(backingPath);
  const run = (executable: string, args: string[], input?: string) =>
    runChecked({ executable, args, home, cwd: carrier, input });
  const images = () => run(IMAGES, ["info"]);
  const mutation = mutationPath(root, profile);
  const identity = () => {
    if (
      !Bun.deepEquals(decode(read(recordPath)), owner) ||
      !absent(`${recordPath}.next`) ||
      !absent(`${recordPath}.released`)
    ) {
      throw new Error("Clove owner changed or incomplete");
    }
    validateLink(owner, owner.state === "released");
    owned(dirname(mountPath), "dir");
    if (owner.state === "attaching" || owner.state === "releasing") {
      if (read(mutation) !== id) throw new Error("Clove mutation owner changed");
    } else if (!absent(mutation)) {
      throw new Error("Unresolved Clove operation");
    }
  };

  async function verifyClove() {
    owned(cloveBinary);
    const hash = digest(await readFile(cloveBinary));
    if (hash !== CLOVE_SHA256) throw new Error("Clove executable digest mismatch");
    checkToolchain({
      digest: hash,
      version: (await run(cloveBinary, ["--version"])).trimEnd(),
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
    });
  }

  // No await before run: the caller has just checked the disk and the tool.
  function invokeVerified(command: "config" | "mount" | "remove", ...args: string[]) {
    identity();
    checkRegistration(owner, paths);
    const start = () => run(cloveBinary, [command, ...args, "--json"]).then(decode);
    if (command === "config") return start();
    if (!inspected) throw new Error("Unverified Clove mountpoint");
    // Neither CLI command may start on a mountpoint changed during tool checks.
    const point = inspected;
    inspected = undefined;
    return point.runDetached(start);
  }

  async function clove(command: "config" | "mount", ...args: string[]) {
    await verifyClove();
    return invokeVerified(command, ...args);
  }

  async function controls() {
    identity();
    for (const path of [paths.namespace, dir, home, carrier, state, join(state, "clones")]) {
      owned(path, "dir");
    }
    const expected = carrierPlan(trustedRepository, sourceCommit, bunBinary, home);
    const seed = { generation, sourceCommit };
    const golden = join(state, "golden");
    const trash = join(state, "trash");
    if (
      digest(JSON.stringify([trustedRepository, MINSKY_INSTALL, BUN_VERSION])).slice(0, 32) !==
        profile ||
      !Bun.deepEquals(decode(read(join(dir, "ready.json"))), seed) ||
      read(join(carrier, CONFIG_FILE)) !== expected.toml ||
      read(join(carrier, ".gitignore")) !== "/repo/\n" ||
      read(join(carrier, SEED_FILE)) !== JSON.stringify(seed) ||
      !absent(join(carrier, GIT_DIR, "hooks")) ||
      !absent(join(home, "config")) ||
      !absent(join(state, "spare")) ||
      (!absent(trash) && readdirSync(trash).length) ||
      readlinkSync(join(golden, "current")) !== "gen-1"
    )
      throw new Error("Clove configuration or generation changed");
    await verifyConfig(carrier);
    const commit = commitId.parse(
      (await git(carrier, REV_PARSE, "--verify", "refs/heads/main")).trimEnd()
    );
    checkGolden(decode(read(join(golden, "gen-1", META))), commit);
    if (imageFile(join(golden, "gen-1")).id === owner.backingId) {
      throw new Error("Clove clone shares golden backing");
    }
    checkManifest(
      owner,
      decode(read(join(state, "repo.json"))),
      decode(read(join(clone, META))),
      commit
    );
    const admin = checkRegistration(owner, paths);
    checkConfig(await clove("config"), expected.warm);
    identity();
    return admin;
  }

  async function inspect() {
    // Only a mount or eject we actually start may change the observation.
    identity();
    const point = inspected ?? observeMountpoint(mountPath);
    const admin = await controls();
    point.check();
    const { device } = point;
    if (device === undefined) {
      checkDetached(await images(), owner);
      identity();
      checkRegistration(owner, paths);
      point.check();
      inspected = point;
      return undefined;
    }
    const plist = await run(DISK, ["info", "-plist", mountPath]);
    const field = async (name: string) =>
      (await run("/usr/bin/plutil", ["-extract", name, "raw", "-o", "-", "-"], plist)).trimEnd();
    const disk = {
      device: await field("DeviceNode"),
      mount: await field("MountPoint"),
      uuid: await field("VolumeUUID"),
    };
    const info = await images();
    const actual = identifyBacking(info, disk, mountPath, backingPath);
    if (
      actual.volumeUUID !== owner.volumeUUID ||
      realpathSync(owner.logicalPath) !== repoPath ||
      read(join(mountPath, GIT_DIR)) !== `gitdir: ${admin}\n` ||
      BigInt(owned(repoPath, "dir").dev) !== device ||
      BigInt(owned(join(repoPath, GIT_DIR), "dir").dev) !== device ||
      (await run("/sbin/mount", [])).includes(` on ${mountPath}/`)
    )
      throw new Error("Clove mount identity changed");
    identity();
    checkRegistration(owner, paths);
    point.check();
    inspected = point;
    return actual.device;
  }

  return {
    state: () => owner.state,
    check: inspect,
    transition(next, device = owner.device) {
      identity();
      inspected?.check();
      if (next === "releasing" || next === "attaching") create(mutation, id);
      const updated = { ...owner, state: next, device };
      replaceOwner(recordPath, owner, updated);
      owner = updated;
      if (next === "mounted" || next === "released") completeMutation(root, profile, id);
    },
    async mount() {
      const result = await clove("mount", id);
      if (
        !z
          .object({ mounted: z.tuple([z.literal(mountPath)]), idle: z.tuple([]).optional() })
          .safeParse(result).success
      )
        throw new Error("Clove mount receipt missing");
    },
    async provePublication() {
      if (!publication) throw new Error("Missing Clove publication authority");
      const refs = await advertised(publication, fixtureRemote);
      const local = await localEvidence(repoPath, trustedRepository);
      checkPublication(local, repoPath, refs, publication.prNumber);
      published = local;
    },
    async recheckLocal() {
      if (
        !published ||
        !Bun.deepEquals(published, await localEvidence(repoPath, trustedRepository))
      ) {
        throw new Error("Clove Git checkout changed after publication");
      }
    },
    proveIdle: () => proveIdle(owner, paths),
    checkPresence() {
      if (!publication?.checkPresence) throw new Error("Missing Clove presence authority");
      return publication.checkPresence();
    },
    async eject() {
      identity();
      checkRegistration(owner, paths);
      if (inspected?.device === undefined) throw new Error("Unverified Clove device");
      inspected.check();
      inspected = undefined;
      // Clove unmount stops daemons. Use only its backend's non-forced eject.
      await run(DISK, ["eject", mountPath]);
    },
    verifyPurgeTool: verifyClove,
    async purge() {
      checkRemoval(await invokeVerified("remove", id, "--purge", "--no-teardown"), id);
    },
    async checkGone() {
      identity();
      const point = observeMountpoint(mountPath);
      checkDetached(await images(), owner);
      identity();
      point.check();
      const trash = join(state, "trash");
      if (
        !absent(clone) ||
        !absent(mountPath) ||
        !absent(join(carrier, GIT_DIR, "worktrees", `clove-${id}`)) ||
        (!absent(trash) && readdirSync(trash).length)
      ) {
        throw new Error("Unconfirmed Clove release");
      }
      inspected = point;
    },
    unlink() {
      identity();
      inspected?.check();
      if (validateLink(owner, true)) {
        unlinkSync(owner.logicalPath);
        sync(dirname(owner.logicalPath));
      }
    },
  };
}

/** Caller holds the profile lock. A detached new copy is a refusal, never a remount. */
export async function verifyMountedCopy(
  root: string,
  volume: CloveVolume,
  controls: CloveControls
) {
  const { id, repoPath } = volume;
  const owner = checkOwner(decode(read(ownerPath(root, id))), root, id);
  const logicalPath = join(dirname(root), SESSIONS, id);
  if (!Bun.deepEquals(owner, { ...controls, logicalPath, ...volume })) {
    throw new Error("Unexpected Clove checkout owner");
  }
  const observed = await localLifecycle(owner, root).check();
  if (observed !== volume.device) throw new Error("Missing or changed Clove device");
  await verifyConfig(repoPath, controls.trustedRepository);
  return { repo: repoPath, device: owned(repoPath, "dir").dev };
}

async function access(
  operation: Operation | "confirm-release",
  id: string,
  path: string,
  publication?: ReleaseAuthority,
  fixtureState?: string
) {
  const state = fixtureState ?? getMinskyStateDir();
  if (!isManagedPath(path, id, localProbe(state))) return;
  const root = join(safePath(state), CLOVE);
  owned(state, "dir");
  owned(root, "dir");
  owned(join(root, "owners"), "dir");
  const owner = checkOwner(decode(read(ownerPath(root, id))), root, id);
  if (path !== owner.logicalPath && path !== owner.repoPath) {
    throw new Error("Clove workspace path does not match the owner");
  }
  const unlock = await lockProfile(root, owner.profile);
  try {
    const remote = fixtureState ? join(fixtureState, "published.git") : undefined;
    const host = localLifecycle(owner, root, publication, remote);
    if (operation === "confirm-release") {
      // Raw database deletion cannot initiate disk disposal or complete an
      // interrupted unlink. Only a full, still valid release allows it.
      if (owner.state !== "released" || validateLink(owner, true)) {
        throw new Error("Clove workspace release has not completed");
      }
      await host.checkGone();
    } else {
      await operate(operation, host);
    }
    return owner.logicalPath;
  } finally {
    unlock();
  }
}

/** An absent marker alone cannot prove release to a caller that already saw one. */
export async function confirmCloveRelease(id: string): Promise<"released" | "ordinary"> {
  const path = join(getMinskyStateDir(), SESSIONS, id);
  return (await access("confirm-release", id, path)) ? "released" : "ordinary";
}

/** Undefined means this is an ordinary workspace. Refusals always throw. */
export function resumeCloveWorkspace(id: string, path: string): Promise<string | undefined> {
  return access("resume", id, path);
}

/** Only after this resolves to "released" may the caller delete its database record. */
export async function releaseCloveWorkspace(
  id: string,
  path: string,
  publication: Publication,
  checkPresence: LifecycleHost["checkPresence"]
): Promise<"released" | "ordinary"> {
  const authority = { ...publication, checkPresence };
  return (await access("release", id, path, authority)) ? "released" : "ordinary";
}

/** The offline smoke script supplies only its own newly generated private root. */
export function fixtureOperation(
  state: string,
  id: string,
  operation: Operation | "confirm-release",
  prNumber?: number
) {
  if (!/^\/private\/tmp\/minsky-clove-smoke-[a-zA-Z0-9]+$/.test(state)) {
    throw new Error("Expected an isolated Clove smoke fixture");
  }
  return access(
    operation,
    id,
    join(state, SESSIONS, id),
    {
      repository: join(state, "published.git"),
      prNumber,
      // The isolated smoke fixture owns no database row or workspace claims.
      checkPresence: async () => {},
    },
    state
  );
}
