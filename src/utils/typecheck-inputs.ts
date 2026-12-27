/** Inputs to a full native TypeScript invocation, independent of Git's index and ignore rules. */
import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Dirent,
} from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { TSGO_COMPILER, TSGO_EXECUTABLE } from "./tsgo-binary";
import type { ProofStore, TypecheckRequest } from "./typecheck-proof";

const MODULES = "node_modules";
const PACKAGE = "package.json";
// A lookup for package.json can open package.JSON on the host volume.
const METADATA = /(?:\.json|^bun\.lock)$/i;
const CONFIG = "tsconfig.json";
const NANOSECONDS_PER_MS = 1_000_000n;

/**
 * The wrapper uses /usr/bin/env. A relative or empty PATH segment is
 * interpreted from the checker cwd, which may differ from the validator's.
 * Unknown search paths and custom module loading always get a full check.
 */
export function interpreterSearchPath(env: Record<string, string | undefined>): string | undefined {
  const override = Object.keys(env).some((key) => /^(?:DY)?LD_/.test(key) && env[key]);
  if (
    override ||
    env.NODE_OPTIONS ||
    env.NODE_PATH ||
    !env.PATH?.split(delimiter).every(isAbsolute)
  ) {
    return undefined;
  }
  return env.PATH;
}

function inside(root: string, path: string) {
  return path.startsWith(`${root}/`) && !path.startsWith(`${root}/.git/`);
}

const pathsSchema = z.array(z.string()).optional();
const projectSchema = z.object({
  extends: z.string().optional(),
  files: pathsSchema,
  include: pathsSchema,
  references: z.never().optional(),
  compilerOptions: z
    .object({
      typeRoots: pathsSchema,
      rootDirs: pathsSchema,
      paths: z.never().optional(),
      baseUrl: z.never().optional(),
      incremental: z.literal(false).optional(),
      composite: z.literal(false).optional(),
      tsBuildInfoFile: z.never().optional(),
    })
    .optional(),
});

/** A project that may import another config or enumerate sources outside this tree runs normally. */
function localConfig(root: string, path: string, seen = new Set<string>()): boolean {
  if (seen.has(path) || !inside(root, path) || !path.endsWith(".json")) return false;
  seen.add(path);
  // Our Bun declarations predate JSONC. Older runtimes must check in full.
  if (
    !("JSONC" in Bun) ||
    !Bun.JSONC ||
    typeof Bun.JSONC !== "object" ||
    !("parse" in Bun.JSONC) ||
    typeof Bun.JSONC.parse !== "function"
  )
    return false;
  const config = projectSchema.parse(Bun.JSONC.parse(readFileSync(path, "utf8")));
  const options = config.compilerOptions ?? {};
  const dir = dirname(path);
  const paths = [
    ...(config.files ?? []),
    ...(config.include ?? []),
    ...(options.typeRoots ?? []),
    ...(options.rootDirs ?? []),
  ];
  for (const candidate of paths) {
    if (typeof candidate !== "string" || candidate.includes("\\")) return false;
    const target = resolve(dir, candidate);
    if (target !== root && !inside(root, target)) return false;
  }
  if (!config.extends) return true;
  return (
    typeof config.extends === "string" &&
    config.extends.startsWith(".") &&
    localConfig(root, resolve(dir, config.extends), seen)
  );
}

/**
 * Inspect the native checker's file and directory probes, including failures.
 * Matching from the opening quote avoids treating an apostrophe in a path as
 * its end. Compiler-reported absolute paths must be in a monitored tree. An
 * outside probe matters even on a successful check: e.g. a missing package
 * entry point can be created later and take precedence over a local fallback.
 */
export function localLookups(root: string, trace: string): boolean {
  // Require complete resolution blocks as well as the independent file count.
  // Unknown framing (including a changed compiler format) costs a full check.
  let modulesPending = 0;
  let typesPending = 0;
  for (const marker of trace.matchAll(/^======== (.*)$/gm)) {
    const line = marker[1];
    if (!line?.endsWith(" ========")) return false;
    if (line.startsWith("Resolving module ")) modulesPending++;
    else if (line.startsWith("Resolving type reference directive ")) typesPending++;
    else if (line.startsWith("Module name ")) modulesPending--;
    else if (line.startsWith("Type reference directive ")) typesPending--;
    else return false;
    if (modulesPending < 0 || typesPending < 0) return false;
  }
  if (
    modulesPending ||
    typesPending ||
    !trace.startsWith("======== Resolving ") ||
    !trace.includes("'/")
  )
    return false;
  const trees = [`${root}/`];
  const exact: string[] = [];
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    const modules = join(parent, MODULES);
    trees.push(`${modules}/`);
    exact.push(`${modules}'`, `${join(parent, PACKAGE)}'`);
    if (dirname(parent) === parent) break;
  }
  if (/\/\.git(?:\/|')/i.test(trace)) return false;
  let index = 0;
  while ((index = trace.indexOf("'/", index)) !== -1) {
    index++;
    if (
      !trees.some((dir) => trace.startsWith(dir, index)) &&
      !exact.some((path) => trace.startsWith(path, index))
    )
      return false;
  }
  return true;
}

// Limit reuse to recognized native runtime installations.
// An opaque launcher can itself search PATH or load a different runtime after
// validation. Unknown layouts still run with the wrapper's original shebang.
const RUNTIME_INSTALL = [
  /^\/usr\/(?:local\/)?bin\/node(?:js)?$/,
  /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/node(?:@\d+)?\/[^/]+\/bin\/node$/,
];

export function installedRuntime(path: string, home: string): boolean {
  if (RUNTIME_INSTALL.some((pattern) => pattern.test(path))) return true;
  const nvm = join(home, ".nvm", "versions", "node");
  const fnm = join(home, ".local", "share", "fnm", "node-versions");
  return (
    /^v\d+\.\d+\.\d+\/bin\/node$/.test(relative(nvm, path)) ||
    /^v\d+\.\d+\.\d+\/installation\/bin\/node$/.test(relative(fnm, path))
  );
}

// The wrapper selects its platform package by the interpreter's architecture.
// Only accept the native machine type we actually monitor in the fingerprint.
function nativeHeader(header: Buffer): boolean {
  if (process.arch !== "arm64" && process.arch !== "x64") return false;
  const arm = process.arch === "arm64";
  if (process.platform === "darwin") {
    // 64-bit little-endian Mach-O and CPU_TYPE_ARM64 or CPU_TYPE_X86_64.
    return (
      header.readUInt32LE() === 0xfeedfacf &&
      header.readUInt32LE(4) === (arm ? 0x100000c : 0x1000007)
    );
  }
  // ELF64, little endian, EM_AARCH64 or EM_X86_64.
  return (
    process.platform === "linux" &&
    header.readUInt32BE() === 0x7f454c46 &&
    header[4] === 2 &&
    header[5] === 1 &&
    header.readUInt16LE(18) === (arm ? 183 : 62)
  );
}

function interpreter(root: string): string {
  const PATH = interpreterSearchPath(process.env);
  const loader = PATH && Bun.which("node", { PATH, cwd: root });
  if (!loader) throw new Error("Unknown typecheck interpreter");
  const target = realpathSync(loader);
  if (
    inside(root, target) ||
    !installedRuntime(target, userInfo().homedir) ||
    !lstatSync(target).isFile()
  ) {
    throw new Error("Unsupported typecheck launcher");
  }
  // A script installed at a familiar path can still delegate to another tool.
  const fd = openSync(target, "r");
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header) !== header.length || !nativeHeader(header)) {
      throw new Error("Unsupported typecheck interpreter");
    }
  } finally {
    closeSync(fd);
  }
  return loader;
}

/**
 * Validation selects the interpreter by absolute path. Recheck its path
 * components and symlinks around the child and the scan. These directory
 * stamps need not match between separate commands.
 */
function interpreterInputs(loader: string): string[] {
  const names = [realpathSync(loader)];
  const pending = [loader];
  const visited = new Set<string>();
  const links = new Set<string>();
  for (const candidate of pending) {
    for (let path = candidate; !visited.has(path); path = dirname(path)) {
      visited.add(path);
      const entry = lstatSync(path, { bigint: true });
      const id = `${entry.dev}:${entry.ino}`;
      names.push(`${path}:${id}:${entry.ctimeNs}`);
      // Keep ".." intact until the filesystem has followed links. A relative
      // link resolves from its own containing directory, even with hard links.
      if (!entry.isSymbolicLink()) continue;
      const parent = realpathSync(dirname(path));
      const link = `${parent}/${id}`;
      if (links.has(link)) continue;
      links.add(link);
      const target = readlinkSync(path);
      pending.push(isAbsolute(target) ? target : `${parent}/${target}`);
    }
  }
  return names;
}

/** Recheck the interpreter and ancestor package lookups around validation and each scan. */
export function ancestorInputs(root: string) {
  const loader = interpreter(root);
  const names = interpreterInputs(loader);
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    for (const name of [MODULES, PACKAGE]) {
      const path = join(parent, name);
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (entry) names.push(`${path}:${entry.dev}:${entry.ino}:${entry.ctimeNs}`);
    }
    if (dirname(parent) === parent) return { interpreter: loader, identity: JSON.stringify(names) };
  }
}

interface Directory {
  identity: string;
  entries: Dirent[];
}

/** Reuse directory listings only inside one command, rechecking every stamp on every pass. */
export function createInputReader(
  readSource: (path: string) => Buffer = (path) => readFileSync(path)
): ProofStore["fingerprint"] {
  const directories = new Map<string, Directory>();
  return (request, files, started) =>
    typecheckFingerprint(request, files, started, directories, readSource);
}

/**
 * Hash the program the compiler itself enumerated, including installed declarations, imported
 * JSON and ignored files. A changed directory can introduce a previously missing import or
 * ambient declaration without touching the consuming file. Include every directory, link,
 * config and package manifest, also in ancestor module search locations. A link that leaves
 * its tree, missing file, unsupported project or failed read denies reuse.
 *
 * The change timestamp cannot be reset by restoring content and mtime. Check it against the
 * start of the invocation, including directories for create/remove and rename/restore. A hit
 * must reproduce the same stamps and bytes. Use bigint throughout for nanosecond timestamps.
 */
function typecheckFingerprint(
  { root, checker, args }: TypecheckRequest,
  files: string[],
  started: number,
  directories: Map<string, Directory>,
  readSource: (path: string) => Buffer
): string | undefined {
  const project = args.indexOf("-p");
  const config = project < 0 ? CONFIG : args[project + 1];
  if (!config || !localConfig(root, resolve(root, config))) return undefined;
  const cutoff = BigInt(started) * NANOSECONDS_PER_MS;
  const hash = new Bun.CryptoHasher("sha256");
  const ancestors = ancestorInputs(root);
  const observed = new Map<string, string>();
  function stamp(path: string) {
    const entry = lstatSync(path, { bigint: true });
    if (entry.ctimeNs >= cutoff || entry.ctimeNs <= 0n) {
      throw new Error("Typecheck inputs changed during the check");
    }
    observed.set(path, `${entry.dev}:${entry.ino}:${entry.ctimeNs}`);
    hash.update(
      JSON.stringify([
        path,
        String(entry.dev),
        String(entry.ino),
        String(entry.size),
        String(entry.ctimeNs),
        String(entry.mtimeNs),
        String(entry.mode),
      ])
    );
    return entry;
  }

  function tree(dir: string, boundary: string) {
    const stat = stamp(dir);
    const identity = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}`;
    let listing = directories.get(dir);
    if (listing?.identity !== identity) {
      const entries = readdirSync(dir, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() || entry.isSymbolicLink() || METADATA.test(entry.name)
      );
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      listing = { identity, entries };
      directories.set(dir, listing);
    }
    for (const entry of listing.entries) {
      if (dir === root && entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        tree(path, boundary);
      } else if (entry.isSymbolicLink()) {
        stamp(path);
        const target = realpathSync(path);
        if (!inside(boundary, target)) throw new Error("External typecheck input");
        // The target may have no extension and escape the normal directory filter.
        if (METADATA.test(entry.name)) stamp(target);
        hash.update(JSON.stringify(target));
      } else {
        stamp(path);
      }
    }
  }

  // Source edits and removals are common. Test them before walking installed packages.
  for (const path of files) {
    if (resolve(path) !== path || !inside(root, path) || !stamp(path).isFile()) return undefined;
    hash.update(readSource(path));
  }

  tree(root, root);
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    for (const name of [MODULES, PACKAGE]) {
      const path = join(parent, name);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) continue;
      if (entry.isSymbolicLink()) return undefined;
      if (entry.isDirectory()) tree(path, path);
      else stamp(path);
    }
    if (dirname(parent) === parent) break;
  }

  // The pinned executable is a JS wrapper. Its interpreter, resolver and platform
  // binary can all change in place, independently of the dependency version.
  const loader = interpreter(root);
  const executable = realpathSync(loader);
  if (loader !== executable) stamp(loader);
  const compiler = join(root, TSGO_COMPILER);
  for (const path of [
    executable,
    realpathSync(checker),
    join(compiler, "lib/tsc.js"),
    join(compiler, "lib/getExePath.js"),
    join(root, TSGO_EXECUTABLE),
  ]) {
    if (!stamp(path).isFile()) return undefined;
  }
  // An in-place edit to the first file need not change a directory timestamp.
  // Verify that all paths still identify the same files and directories after
  // reading the last byte. Also check the formerly absent ancestor lookups.
  for (const [path, identity] of observed) {
    const current = lstatSync(path, { bigint: true });
    if (`${current.dev}:${current.ino}:${current.ctimeNs}` !== identity) return undefined;
  }
  if (ancestors.identity !== ancestorInputs(root).identity) return undefined;
  return hash.digest("hex");
}
