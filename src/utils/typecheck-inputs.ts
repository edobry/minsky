/** Inputs to a full native TypeScript invocation, independent of Git's index and ignore rules. */
import { lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { preProcessFile } from "typescript";
import { z } from "zod";
import type { ProofStore, TypecheckRequest } from "./typecheck-proof";

const MODULES = "node_modules";
const PACKAGE = "package.json";
const CONFIG = "tsconfig.json";
const NANOSECONDS_PER_MS = 1_000_000n;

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
 * An unresolved import may be legal (ambient module, @ts-expect-error, etc.). A new
 * file outside the checkout would then change resolution without touching the program.
 * Let TypeScript distinguish imports from comments and strings when the source contains
 * a candidate path. The fast path avoids parsing every declaration in the program again.
 */
function hasExternalLookup(root: string, file: string, text: string): boolean {
  const outside = (name: string) => {
    if (name.includes("\\")) return true;
    if (!name.startsWith(".") && !name.startsWith("/")) return name.split("/").includes("..");
    return !inside(root, resolve(dirname(file), name));
  };
  const specifiers =
    /(?:\bfrom|\bimport|\brequire|\breference\s+(?:path|types)\s*=)(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*["'`]([^"'`\n]+)/g;
  for (const match of text.matchAll(specifiers)) {
    if (!match[1] || !outside(match[1])) continue;
    const info = preProcessFile(text, true, true);
    return [...info.importedFiles, ...info.referencedFiles, ...info.typeReferenceDirectives].some(
      ({ fileName }) => outside(fileName)
    );
  }
  return false;
}

/**
 * Only these two names participate in ancestor lookups. Other entries in the
 * parent include Minsky's own changing state. Record existence before checking,
 * too: a removed lookup would otherwise leave no stamp in the final inventory.
 * A resolved external source in the compiler's list also refuses publication.
 */
export function ancestorInputs(root: string): string {
  const names: string[] = [];
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    for (const name of [MODULES, PACKAGE]) {
      const path = join(parent, name);
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (entry) names.push(`${path}:${entry.dev}:${entry.ino}:${entry.ctimeNs}`);
    }
    if (dirname(parent) === parent) return JSON.stringify(names);
  }
}

interface Directory {
  identity: string;
  entries: Dirent[];
}

/** Reuse directory listings only inside one command, rechecking every stamp on every pass. */
export function createInputReader(): ProofStore["fingerprint"] {
  const directories = new Map<string, Directory>();
  return (request, files, started, publishing) =>
    typecheckFingerprint(request, files, started, directories, publishing);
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
  publishing: boolean
): string | undefined {
  const project = args.indexOf("-p");
  const config = project < 0 ? CONFIG : args[project + 1];
  if (!config || !localConfig(root, resolve(root, config))) return undefined;
  const cutoff = BigInt(started) * NANOSECONDS_PER_MS;
  const hash = new Bun.CryptoHasher("sha256");
  function stamp(path: string) {
    const entry = lstatSync(path, { bigint: true });
    if (entry.ctimeNs >= cutoff || entry.ctimeNs <= 0n) {
      throw new Error("Typecheck inputs changed during the check");
    }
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
        (entry) =>
          entry.isDirectory() ||
          entry.isSymbolicLink() ||
          entry.name.endsWith(".json") ||
          entry.name === "bun.lock"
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
        hash.update(JSON.stringify(target));
      } else {
        stamp(path);
      }
    }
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
  const loader = Bun.which("node");
  if (!loader || process.env.NODE_OPTIONS || process.env.NODE_PATH) return undefined;
  const compiler = join(root, MODULES, "@typescript", "native-preview");
  for (const path of [
    realpathSync(loader),
    realpathSync(checker),
    join(compiler, "lib/getExePath.js"),
    join(`${compiler}-${process.platform}-${process.arch}`, "lib/tsgo"),
  ]) {
    if (!stamp(path).isFile()) return undefined;
  }
  for (const path of files) {
    if (resolve(path) !== path || !inside(root, path) || !stamp(path).isFile()) return undefined;
    const content = readFileSync(path);
    // Hits compare the full bytes with those inspected on publication.
    if (
      publishing &&
      !path.endsWith(".json") &&
      hasExternalLookup(root, path, content.toString("utf8"))
    )
      return undefined;
    hash.update(content);
  }
  return hash.digest("hex");
}
