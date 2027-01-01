import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { compareWorkspaceImageInputs, MINSKY_INSTALL } from "../workspace-image-inputs";
import {
  BUN_VERSION,
  CLOVE_SHA256,
  CONFIG_FILE,
  GIT,
  SEED_FILE,
  carrierCommands,
  carrierPlan,
  checkGolden,
  checkLink,
  checkToolchain,
  checkTree,
  decode,
  digest,
  generationPaths,
  runChecked,
  safePath,
  type GenerationPaths,
  cleanEnvironment,
  type AsyncRun,
} from "./seed";
import {
  MAX_GENERATIONS,
  checkClone,
  commitId,
  identifyBacking,
  ownerPath,
  seedSchema,
  verifyInnerRepo,
  volumePaths,
  type CloveHost,
  type CloveRecord,
  type CloveVolume,
  type Reservation,
  type Seed,
} from "./volume";

const GIT_DIR = ".git";
const HEAD = "rev-parse";
const READY = "ready.json";
const IGNORE = "/repo/\n";
const CONFIG = ".gitignore";
const META = "meta.json";
const IMAGE_NAMES = ["image.asif", "image.sparseimage"];
const SYSTEM_DISK = "/usr/sbin/diskutil";
const IMAGE_TOOL = "/usr/bin/hdiutil";

export function assertOwned(
  path: string,
  file: { uid: number; mode: number; nlink: number; canonical: string },
  owner: number,
  kind: "file" | "dir"
) {
  if (
    file.uid !== owner ||
    file.canonical !== path ||
    (file.mode & 0o022) !== 0 ||
    (kind === "file" && file.nlink !== 1)
  ) {
    throw new Error("Unexpected Clove owner, permissions or path");
  }
}

export function owned(path: string, kind: "file" | "dir" = "file") {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (!uid || !(kind === "file" ? stat.isFile() : stat.isDirectory())) {
    throw new Error("Expected a regular, owned Clove entry");
  }
  const { uid: owner, mode, nlink } = stat;
  assertOwned(path, { uid: owner, mode, nlink, canonical: realpathSync(path) }, uid, kind);
  return stat;
}

export function absent(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

function privateDir(path: string, exclusive = false) {
  if (exclusive || absent(path)) mkdirSync(path, { mode: 0o700 });
  if (owned(path, "dir").mode & 0o077) throw new Error("Clove directory is not private");
}

export function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function create(path: string, text: string) {
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  sync(path);
  sync(dirname(path));
}

export function read(path: string) {
  owned(path);
  return readFileSync(path, "utf8");
}

export interface CloveControls {
  kind: "clove";
  trustedRepository: string;
  cloveBinary: string;
  bunBinary: string;
}

interface LockFile {
  uid: number;
  mode: number;
  nlink: number;
  regular: boolean;
  dev: bigint;
  ino: bigint;
}

export function checkLockFile(fd: LockFile, entry: LockFile, uid: number) {
  if (
    fd.dev !== entry.dev ||
    fd.ino !== entry.ino ||
    [fd, entry].some(
      (file) =>
        !file.regular || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o777) !== 0o600
    )
  ) {
    throw new Error("Unverified Clove lock file");
  }
}

/** Keep the same inode. macOS lockf locks the shared open file description. */
export async function lockProfile(root: string, profile: string) {
  const uid = process.getuid?.();
  if (!uid || process.platform !== "darwin" || !/^[a-f0-9]{32}$/.test(profile)) {
    throw new Error("Unsupported Clove ownership lock");
  }
  if (owned(root, "dir").mode & 0o077 || !absent(join(root, `${profile}.lock`))) {
    throw new Error("Unsafe Clove directory or unresolved legacy lock");
  }
  const path = join(root, `${profile}.lockf`);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const proof = (stat: import("node:fs").BigIntStats) => ({
    uid: Number(stat.uid),
    mode: Number(stat.mode),
    nlink: Number(stat.nlink),
    regular: stat.isFile(),
    dev: stat.dev,
    ino: stat.ino,
  });
  const verify = () =>
    checkLockFile(
      proof(fstatSync(fd, { bigint: true })),
      proof(lstatSync(path, { bigint: true })),
      uid
    );
  try {
    verify();
    // The command never waits for another holder. The caller owns the retry budget.
    const child = Bun.spawn({
      cmd: ["/usr/bin/lockf", "-s", "-t", "0", "0"],
      cwd: root,
      stdin: fd,
      stdout: "ignore",
      stderr: "ignore",
      env: cleanEnvironment(root),
      timeout: 1000,
    });
    const code = await child.exited;
    if (code === 75) throw new Error("Clove profile busy");
    if (code !== 0) throw new Error("Cannot establish Clove profile lock");
    verify();
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function replaceOwner(path: string, expected: unknown, updated: unknown) {
  if (!Bun.deepEquals(decode(read(path)), expected)) throw new Error("Clove owner changed");
  const next = `${path}.next`;
  create(next, JSON.stringify(updated));
  renameSync(next, path);
  sync(dirname(path));
}

export function mutationPath(root: string, profile: string) {
  return join(root, `${profile}.mutating`);
}

export function completeMutation(root: string, profile: string, id: string) {
  const path = mutationPath(root, profile);
  if (read(path) !== id) throw new Error("Clove execution owner changed");
  unlinkSync(path);
  sync(root);
}

function saveRecord(root: string, record: CloveRecord, controls: CloveControls) {
  const path = ownerPath(root, record.id);
  const logicalPath = join(dirname(root), "sessions", record.id);
  const extra = { ...controls, logicalPath };
  const data = { ...extra, ...record };
  if (record.state === "reserved") {
    const parent = dirname(logicalPath);
    if (absent(parent)) privateDir(parent, true);
    owned(parent, "dir");
    if (
      !absent(logicalPath) ||
      !absent(`${logicalPath}.deleting`) ||
      !absent(path) ||
      !absent(`${path}.next`) ||
      !absent(`${path}.released`)
    )
      throw new Error("Clove workspace already reserved");
    create(mutationPath(root, record.profile), record.id);
    create(path, JSON.stringify(data));
    return;
  }
  const { id, generation, profile, sourceCommit, targetCommit } = record;
  const expected = {
    ...extra,
    id,
    generation,
    profile,
    sourceCommit,
    targetCommit,
    ...volumePaths(root, id),
    state: "reserved",
  };
  if (record.state === "mounted") {
    if (realpathSync(record.repoPath) !== record.repoPath || !absent(`${logicalPath}.deleting`)) {
      throw new Error("Clove workspace path changed");
    }
    symlinkSync(record.repoPath, logicalPath);
    sync(dirname(logicalPath));
  }
  replaceOwner(path, expected, data);
  if (record.state === "mounted") completeMutation(root, profile, id);
}

export function imageFile(dir: string) {
  owned(dir, "dir");
  const files = readdirSync(dir).filter((name) => IMAGE_NAMES.includes(name));
  const [file] = files;
  if (!file || files.length !== 1) throw new Error("Expected a single Clove image");
  const path = join(dir, file);
  owned(path);
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { path, id: `${dev}:${ino}` };
}

async function checkMedia(paths: GenerationPaths, request: Reservation, run: AsyncRun) {
  const { state, home, carrier: cwd } = paths;
  const { mountPath, id } = request;
  const image = imageFile(join(state, "clones", id));
  const command = (executable: string, args: string[], input?: string) =>
    run({ executable, args, input, home, cwd });
  const plist = await command(SYSTEM_DISK, ["info", "-plist", mountPath]);
  const field = async (key: string) =>
    (await command("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", "-"], plist)).trimEnd();
  const info = await command(IMAGE_TOOL, ["info"]);
  const disk = {
    mount: await field("MountPoint"),
    device: await field("DeviceNode"),
    uuid: await field("VolumeUUID"),
  };
  const backing = identifyBacking(info, disk, mountPath, image.path);
  const parent = lstatSync(dirname(mountPath));
  if (realpathSync(mountPath) !== mountPath || lstatSync(mountPath).dev === parent.dev) {
    throw new Error("Clove mount missing or redirected");
  }
  return { ...backing, backingId: image.id };
}

async function checkCheckout({ home }: GenerationPaths, request: Reservation, run: AsyncRun) {
  const { repoPath: cwd, mountPath } = request;
  const gitDir = join(cwd, GIT_DIR);
  const modules = join(cwd, "node_modules");
  const dev = lstatSync(mountPath).dev;
  for (const path of [cwd, gitDir, modules]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || realpathSync(path) !== path || stat.dev !== dev) {
      throw new Error("Clove checkout left its private mount");
    }
  }
  // Find traverses the tree once. Do not descend onto other filesystems or follow links.
  const rows = (
    await run({
      executable: "/usr/bin/find",
      args: ["-x", ".", "(", "-type", "l", "-o", "-type", "f", "-links", "+1", ")", "-print0"],
      cwd,
      home,
    })
  ).split("\0");
  if (rows.pop() !== "") throw new Error("Incomplete Clove link audit");
  for (const row of rows) {
    const link = join(cwd, row);
    if (!(await lstat(link)).isSymbolicLink()) throw new Error("Shared file in Clove checkout");
    checkLink(cwd, link, await readlink(link), await realpath(link));
  }
  const git = async (...args: string[]) =>
    (await run({ executable: GIT, cwd, home, args })).trimEnd();
  verifyInnerRepo(
    {
      root: await git(HEAD, "--show-toplevel"),
      gitDir: await git(HEAD, "--absolute-git-dir"),
      head: await git(HEAD, "--verify", "HEAD"),
      commits: await git("rev-list", "HEAD"),
      reachable: await git("rev-list", "--objects", "--no-object-names", "HEAD"),
      stored: await git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)"),
      status: await git("status", "--porcelain", "--untracked-files=all"),
      remotes: await git("remote"),
      alternates: !absent(join(gitDir, "objects/info/alternates")),
      installed: readdirSync(modules).length > 0,
    },
    request
  );
}

export interface LocalCloveOptions {
  /** Bound by the caller to its trusted local main checkout, never a worker path. */
  trustedRepository: string;
  cloveBinary: string;
  /** Only the disposable fixture supplies a separate state directory. */
  fixtureState?: string;
}

export function createLocalCloveHost(options: LocalCloveOptions, run: AsyncRun = runChecked) {
  const repo = safePath(options.trustedRepository);
  const clove = safePath(options.cloveBinary);
  const bun = safePath(realpathSync(process.execPath));
  const stateDir = safePath(options.fixtureState ?? getMinskyStateDir());
  const root = join(stateDir, "clove");
  const profile = digest(JSON.stringify([repo, MINSKY_INSTALL, BUN_VERSION])).slice(0, 32);
  const controls: CloveControls = {
    kind: "clove",
    trustedRepository: repo,
    cloveBinary: clove,
    bunBinary: bun,
  };
  const namespace = join(root, profile);
  const home = join(root, "preflight");
  const pathsFor = (seed: Seed) => generationPaths(root, profile, seed.generation);
  const plan = (seed: Seed) => carrierPlan(repo, seed.sourceCommit, bun, pathsFor(seed).home);
  const git = (args: string[], input?: string) =>
    run({ executable: GIT, args, input, cwd: repo, home });
  const revision = (ref: string) => ({
    repository: repo,
    ref,
    install: MINSKY_INSTALL,
    platform: process.platform,
    arch: process.arch,
    bunVersion: BUN_VERSION,
  });
  async function preflight() {
    owned(repo, "dir");
    owned(join(repo, GIT_DIR), "dir");
    if (
      repo.startsWith(`${join(getMinskyStateDir(), "sessions")}/`) ||
      repo.startsWith(`${root}/`) ||
      (await git([HEAD, "--show-toplevel"])).trimEnd() !== repo ||
      (await git([HEAD, "--absolute-git-dir"])).trimEnd() !== join(repo, GIT_DIR)
    ) {
      throw new Error("Expected the trusted main checkout");
    }
    owned(clove);
    const hash = digest(await readFile(clove));
    if (hash !== CLOVE_SHA256) throw new Error("Clove executable digest mismatch");
    checkToolchain({
      digest: hash,
      version: (await run({ executable: clove, cwd: repo, home, args: ["--version"] })).trimEnd(),
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
    });
    return commitId.parse((await git([HEAD, "--verify", "refs/heads/main^{commit}"])).trimEnd());
  }

  async function verifyCarrier(seed: Seed) {
    const paths = pathsFor(seed);
    const { carrier, dir, home, state } = paths;
    for (const path of [dir, home, carrier]) privateDir(path);
    const expected = plan(seed);
    if (
      read(join(carrier, CONFIG_FILE)) !== expected.toml ||
      read(join(carrier, CONFIG)) !== IGNORE ||
      read(join(carrier, SEED_FILE)) !== JSON.stringify(seed) ||
      !absent(join(carrier, ".git/hooks")) ||
      !absent(join(home, "config")) ||
      !absent(join(state, "spare")) ||
      (!absent(join(state, "trash")) && readdirSync(join(state, "trash")).length > 0)
    ) {
      throw new Error("Clove carrier changed");
    }
    return carrierCommands(paths, clove, run).verify(expected.warm);
  }

  async function verifyGolden(seed: Seed) {
    const commit = await verifyCarrier(seed);
    const { state } = pathsFor(seed);
    const golden = join(state, "golden");
    if (readlinkSync(join(golden, "current")) !== "gen-1") throw new Error("Clove image changed");
    const dir = join(golden, "gen-1");
    checkGolden(decode(read(join(dir, META))), commit);
    return imageFile(dir);
  }

  async function observe(request: Reservation) {
    const paths = pathsFor(request);
    const backing = await checkMedia(paths, request, run);
    await checkCheckout(paths, request, run);
    return backing;
  }

  const host: CloveHost = {
    root,
    profile,
    lock() {
      owned(stateDir, "dir");
      for (const dir of [root, home, join(root, "owners"), join(root, "mounts"), namespace]) {
        privateDir(dir);
      }
      return lockProfile(root, profile);
    },
    async inspect() {
      if (!absent(mutationPath(root, profile))) throw new Error("Unresolved Clove operation");
      const main = await preflight();
      const dirs = readdirSync(namespace);
      if (dirs.length > MAX_GENERATIONS) throw new Error("Unexpected Clove generations");
      const seeds: Seed[] = [];
      for (const generation of dirs) {
        const { dir } = generationPaths(root, profile, generation);
        const seed = seedSchema.parse(decode(read(join(dir, READY))));
        if (seed.generation !== generation) throw new Error("Clove seed identity mismatch");
        await git(["merge-base", "--is-ancestor", seed.sourceCommit, main]);
        seeds.push(seed);
      }
      return { main, seeds };
    },
    async compare(source, target) {
      const result = await compareWorkspaceImageInputs(revision(source), revision(target), git);
      if (
        result.candidate &&
        (!("sourceCommit" in result) ||
          result.sourceCommit !== source ||
          result.targetCommit !== target)
      ) {
        throw new Error("Clove input resolution changed");
      }
      return result.reason;
    },
    save(record) {
      saveRecord(root, record, controls);
    },
    async build(seed) {
      // Revalidate the trust decision immediately before the only image-building command.
      if (
        (await git([HEAD, "--verify", "refs/heads/main^{commit}"])).trimEnd() !== seed.sourceCommit
      ) {
        throw new Error("Trusted checkout advanced during image selection");
      }
      checkTree(await git(["ls-tree", "-rz", "--full-tree", seed.sourceCommit]));
      const paths = pathsFor(seed);
      const { carrier, dir, home } = paths;
      for (const path of [dir, home, carrier]) privateDir(path, true);
      create(join(carrier, SEED_FILE), JSON.stringify(seed));
      create(join(carrier, CONFIG_FILE), plan(seed).toml);
      create(join(carrier, CONFIG), IGNORE);
      const tools = carrierCommands(paths, clove, run);
      await tools.initialize();
      const commit = await verifyCarrier(seed);
      checkGolden(await tools.clove("init", "--yes"), commit);
    },
    async mount(request) {
      const { id, generation, sourceCommit, mountPath } = request;
      const golden = await verifyGolden({ generation, sourceCommit });
      const paths = pathsFor(request);
      if (!absent(mountPath) || !absent(join(paths.state, "clones", id))) {
        throw new Error("Occupied Clove allocation");
      }
      const tools = carrierCommands(paths, clove, run);
      checkClone(await tools.clove("new", id, "--path", mountPath, "--no-fetch"), request);
      const backing = await observe(request);
      if (backing.backingId === golden.id) throw new Error("Shared Clove image");
      return backing;
    },
    publish(seed) {
      create(join(pathsFor(seed).dir, READY), JSON.stringify(seed));
    },
  };
  return {
    ...host,
    async verify(volume: CloveVolume) {
      if (
        volume.profile !== profile ||
        !Bun.deepEquals(decode(read(ownerPath(root, volume.id))), {
          ...controls,
          logicalPath: join(stateDir, "sessions", volume.id),
          ...volume,
        })
      ) {
        throw new Error("Clove owner changed");
      }
      await preflight();
      await verifyGolden({ generation: volume.generation, sourceCommit: volume.sourceCommit });
      if (!Bun.deepEquals({ ...volume, ...(await observe(volume)) }, volume)) {
        throw new Error("Clove volume changed");
      }
    },
  };
}
