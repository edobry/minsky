/**
 * Which files of a checkout a process loads, found by following imports from the files it starts
 * from: static and dynamic imports, `require`, and the workspace packages' `exports` maps.
 *
 * The answer is used to leave files OUT, so everything that could hide a loaded file is reported
 * in {@link LoadedFiles.gaps} instead of being skipped: an import that leads nowhere, a module that
 * cannot be scanned, a module that loads something by a computed path. A caller that sees a gap
 * must not treat an absent file as "not loaded".
 *
 * An import that could mean several files (`./a` with both `a.ts` and `a/index.ts` present) counts
 * all of them, and the paths it would also accept are kept in {@link LoadedFiles.alternatives}, so
 * that adding or removing one of those is noticed although the importing file did not change.
 *
 * Imported by hooks, so it uses nothing but Bun and node built-ins.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";

/** The reads this module makes, over repository-relative POSIX paths. */
export interface CheckoutReader {
  /** The file's text, or null when there is no such file. */
  read(path: string): string | null;
  /** Names of the files and directories directly in `dir`; empty when there is no such directory. */
  list(dir: string): readonly string[];
}

/**
 * Reads the working tree under `root`. Each file and directory is read once, so several walks over
 * the same reader cost one; make a new reader for every question, or it answers from the past.
 */
export function diskCheckout(root: string): CheckoutReader {
  const texts = new Map<string, string | null>();
  const listings = new Map<string, readonly string[]>();
  return {
    read(path) {
      let text = texts.get(path);
      if (text === undefined) {
        try {
          text = readFileSync(join(root, path), "utf8").toString();
        } catch {
          // intentional-swallow: null is the documented answer for a file that cannot be read.
          text = null;
        }
        texts.set(path, text);
      }
      return text;
    },
    list(dir) {
      let names = listings.get(dir);
      if (names === undefined) {
        try {
          names = readdirSync(join(root, dir));
        } catch {
          // intentional-swallow: a missing directory holds no files.
          names = [];
        }
        listings.set(dir, names);
      }
      return names;
    },
  };
}

/** What a module loads that its imports do not show. */
export interface ComputedLoad {
  /**
   * How many places in the module {@link countComputedLoads} finds. A place added later makes the
   * number wrong, which is a gap until someone has looked at what the new one loads.
   */
  places: number;
  /** Modules it imports by a computed path, or starts as a process of their own. */
  modules?: readonly string[];
  /** Follow only the static imports of `modules`: their dynamic ones are never called here. */
  staticImportsOnly?: boolean;
  /**
   * Files it reads. A path ending in `/` is a whole directory, and one `*` stands for one path
   * segment.
   */
  data?: readonly string[];
  /** Why this list is complete. */
  why: string;
}

export interface LoadSpec {
  /** The files the process starts from. */
  entries: readonly string[];
  /** True for a dynamic import this process never reaches. */
  skipDynamicImport?: (importer: string, specifier: string) => boolean;
  /** Keyed by module path. */
  computedLoads?: Readonly<Record<string, ComputedLoad>>;
}

export interface LoadedFiles {
  /** Every file reached, and the `package.json` and `tsconfig.json` that govern it. */
  files: ReadonlySet<string>;
  /** Paths that do not exist and that an import would accept if they did. */
  alternatives: ReadonlySet<string>;
  /** Data the reached modules read, as declared in `computedLoads`. */
  data: readonly string[];
  /** Why the answer may be incomplete. Empty: a module that is not in `files` is not loaded. */
  gaps: readonly string[];
}

const MODULE_FILE = /\.[cm]?[jt]sx?$/;

/** Whether `path` is code, which is loaded by being imported. */
export function isModuleFile(path: string): boolean {
  return MODULE_FILE.test(path);
}

const RESOLVED_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
] as const;

/** Directories whose subdirectories are workspace packages (root `package.json`, `workspaces`). */
const WORKSPACE_PARENTS = ["packages", "services"] as const;

/** The scope of this repository's own packages. A name in it that is no package is a gap. */
const WORKSPACE_SCOPE = "@minsky/";

const MANIFEST_FILE = "package.json";
const TSCONFIG_FILE = "tsconfig.json";

/**
 * The ways a module can load a file without an import that names it. A hit in a comment is ruled
 * out by {@link countComputedLoads}.
 */
const COMPUTED_LOAD = new RegExp(
  [
    // A path built from the module's own place in the checkout.
    String.raw`\bimport\.meta\.(?:url|dir|dirname|path|file|filename|resolve|resolveSync|require)\b`,
    String.raw`\b__(?:dirname|filename)\b`,
    // An import or require whose argument is not a plain string.
    String.raw`\bimport\(\s*(?!["'\s])`,
    String.raw`\brequire\(\s*(?!["'\s])`,
    String.raw`\bcreateRequire\(`,
    String.raw`\bnew Worker\(`,
  ].join("|"),
  "g"
);

/**
 * Plain text that every {@link COMPUTED_LOAD} match contains: far cheaper to look for. Each is
 * shorter than a match, so that this module does not find itself.
 */
const COMPUTED_LOAD_HINTS = [
  "import.meta.",
  "__dir",
  "__file",
  "import(",
  "require(",
  "createRequire",
  "new Worker",
] as const;

function transpilerFor(path: string): Bun.Transpiler {
  const loader = path.endsWith("x")
    ? path.endsWith("tsx")
      ? "tsx"
      : "jsx"
    : /\.[cm]?ts$/.test(path)
      ? "ts"
      : "js";
  return new Bun.Transpiler({ loader });
}

/** Bun's transpiler API rejects a `#!` line, which its runtime accepts. */
function withoutHashbang(code: string): string {
  return code.replace(/^#!/, "//");
}

/**
 * In how many places the module may load something its imports do not name. Comments and types do
 * not count: a match in the source is counted on the transpiled code, which has neither.
 */
export function countComputedLoads(path: string, code: string): number {
  if (!COMPUTED_LOAD_HINTS.some((hint) => code.includes(hint))) return 0;
  if (code.search(COMPUTED_LOAD) === -1) return 0;
  const transpiled = transpilerFor(path).transformSync(withoutHashbang(code));
  return transpiled.match(COMPUTED_LOAD)?.length ?? 0;
}

/** Whether `path` is `pattern`, or lies in it (see {@link ComputedLoad.data}). */
export function matchesData(path: string, pattern: string): boolean {
  const pathParts = path.split("/");
  const isDirectory = pattern.endsWith("/");
  const patternParts = (isDirectory ? pattern.slice(0, -1) : pattern).split("/");
  if (
    isDirectory ? pathParts.length <= patternParts.length : pathParts.length !== patternParts.length
  ) {
    return false;
  }
  return patternParts.every((part, i) => part === "*" || part === pathParts[i]);
}

interface WorkspacePackage {
  dir: string;
  exports: Readonly<Record<string, unknown>>;
}

/** One walk over one state of the checkout; nothing is kept between walks. */
class ImportWalk {
  readonly files = new Set<string>();
  readonly alternatives = new Set<string>();
  readonly data = new Set<string>();
  readonly gaps = new Set<string>();

  private readonly queue: string[] = [];
  private readonly followed = new Map<string, "static" | "all">();
  private readonly listings = new Map<string, ReadonlySet<string>>();
  /** The existing files each import target can mean. */
  private readonly targets = new Map<string, readonly string[]>();
  private readonly transpilers = new Map<string, Bun.Transpiler>();
  private packages: ReadonlyMap<string, WorkspacePackage> | null = null;

  constructor(
    private readonly checkout: CheckoutReader,
    private readonly spec: LoadSpec
  ) {}

  /** The walk, in steps of one file. */
  *steps(): Generator<void, LoadedFiles> {
    for (const entry of this.spec.entries) this.start(entry, "all", "a start file");
    for (let path = this.queue.pop(); path !== undefined; path = this.queue.pop()) {
      this.follow(path);
      yield;
    }
    for (const path of [...this.files]) this.addGoverningManifests(path);
    return {
      files: this.files,
      alternatives: this.alternatives,
      data: [...this.data],
      gaps: [...this.gaps],
    };
  }

  private start(path: string, imports: "static" | "all", what: string): void {
    if (this.exists(path)) this.enqueue(path, imports);
    else this.gaps.add(`${path}: ${what} that does not exist`);
  }

  private enqueue(path: string, imports: "static" | "all"): void {
    const before = this.followed.get(path);
    if (before === "all" || before === imports) return;
    this.followed.set(path, imports);
    this.files.add(path);
    if (isModuleFile(path)) this.queue.push(path);
  }

  private exists(path: string): boolean {
    const dir = posix.dirname(path);
    let names = this.listings.get(dir);
    if (names === undefined) {
      names = new Set(this.checkout.list(dir === "." ? "" : dir));
      this.listings.set(dir, names);
    }
    return names.has(posix.basename(path));
  }

  private follow(path: string): void {
    const code = this.checkout.read(path);
    if (code === null) {
      this.gaps.add(`${path}: cannot be read`);
      return;
    }
    let imports: Bun.Import[];
    let places: number;
    try {
      imports = this.transpiler(path).scanImports(withoutHashbang(code));
      places = countComputedLoads(path, code);
    } catch {
      // intentional-swallow: recorded as a gap, which makes the caller count every file.
      this.gaps.add(`${path}: its imports cannot be scanned`);
      return;
    }
    const staticOnly = this.followed.get(path) === "static";
    for (const { kind, path: specifier } of imports) {
      if (kind === "dynamic-import") {
        if (staticOnly || this.spec.skipDynamicImport?.(path, specifier) === true) continue;
      }
      this.resolve(path, specifier, staticOnly ? "static" : "all");
    }
    const declared = this.spec.computedLoads?.[path];
    if (places !== (declared?.places ?? 0)) {
      this.gaps.add(
        `${path}: loads files by a computed path in ${places} place(s), ` +
          `${declared?.places ?? 0} declared`
      );
    }
    if (declared !== undefined) {
      for (const module of declared.modules ?? []) {
        const how = declared.staticImportsOnly === true ? "static" : "all";
        this.start(module, how, `a module ${path} is declared to load`);
      }
      for (const data of declared.data ?? []) this.data.add(data);
    }
  }

  private transpiler(path: string): Bun.Transpiler {
    const extension = posix.extname(path);
    let transpiler = this.transpilers.get(extension);
    if (transpiler === undefined) {
      transpiler = transpilerFor(path);
      this.transpilers.set(extension, transpiler);
    }
    return transpiler;
  }

  private resolve(importer: string, specifier: string, imports: "static" | "all"): void {
    const target = this.targetOf(importer, specifier.replace(/[?#].*$/, ""));
    if (target === "external") return;
    const found = target === null ? [] : this.existingFiles(target);
    for (const file of found) this.enqueue(file, imports);
    if (found.length === 0)
      this.gaps.add(`${importer}: its import of ${specifier} leads to no file`);
  }

  private existingFiles(target: string): readonly string[] {
    const known = this.targets.get(target);
    if (known !== undefined) return known;
    const found: string[] = [];
    for (const candidate of candidatesFor(target)) {
      if (this.exists(candidate) && this.isFile(candidate)) found.push(candidate);
      else this.alternatives.add(candidate);
    }
    this.targets.set(target, found);
    return found;
  }

  /** `./a` may name a directory; only a path with an extension the scanner knows is a file here. */
  private isFile(path: string): boolean {
    return posix.extname(path) !== "" || this.checkout.read(path) !== null;
  }

  /** The path a specifier points at before extensions are tried; null when no package offers it. */
  private targetOf(importer: string, specifier: string): string | null | "external" {
    if (specifier.startsWith(".")) {
      return posix.normalize(posix.join(posix.dirname(importer), specifier));
    }
    const [, name, rest] = /^((?:@[^/]+\/)?[^/]+)(?:\/(.*))?$/.exec(specifier) ?? [];
    const found = name === undefined ? undefined : this.workspacePackages().get(name);
    if (found === undefined) return specifier.startsWith(WORKSPACE_SCOPE) ? null : "external";
    const exported = exportTarget(found.exports, rest === undefined ? "." : `./${rest}`);
    return exported === null ? null : posix.join(found.dir, exported);
  }

  private workspacePackages(): ReadonlyMap<string, WorkspacePackage> {
    if (this.packages !== null) return this.packages;
    const packages = new Map<string, WorkspacePackage>();
    for (const parent of WORKSPACE_PARENTS) {
      for (const entry of this.checkout.list(parent)) {
        const dir = `${parent}/${entry}`;
        const manifest = parseJson(this.checkout.read(`${dir}/${MANIFEST_FILE}`));
        if (manifest === null || typeof manifest["name"] !== "string") continue;
        packages.set(manifest["name"], { dir, exports: exportsOf(manifest) });
      }
    }
    this.packages = packages;
    return packages;
  }

  /** Bun reads the nearest `package.json` and `tsconfig.json` (with what it extends) for a file. */
  private addGoverningManifests(path: string): void {
    for (const manifest of [MANIFEST_FILE, TSCONFIG_FILE]) {
      let dir = posix.dirname(path);
      for (;;) {
        const candidate = dir === "." ? manifest : `${dir}/${manifest}`;
        if (this.files.has(candidate)) break;
        if (this.exists(candidate)) {
          this.files.add(candidate);
          if (manifest === TSCONFIG_FILE) this.addExtendedTsconfig(candidate);
          break;
        }
        this.alternatives.add(candidate);
        if (dir === ".") break;
        dir = posix.dirname(dir);
      }
    }
  }

  private addExtendedTsconfig(path: string): void {
    // Matched as text: a tsconfig may hold comments, which JSON.parse rejects.
    const base = /"extends"\s*:\s*"(\.[^"]+)"/.exec(this.checkout.read(path) ?? "")?.[1];
    if (base === undefined) return;
    const target = posix.normalize(posix.join(posix.dirname(path), base));
    if (this.files.has(target)) return;
    this.files.add(target);
    this.addExtendedTsconfig(target);
  }
}

/** Every file an import of `target` can mean: a path with a known extension means itself. */
function candidatesFor(target: string): string[] {
  const candidates = [target];
  if (!RESOLVED_EXTENSIONS.some((extension) => target.endsWith(extension))) {
    for (const extension of RESOLVED_EXTENSIONS) {
      candidates.push(`${target}${extension}`, `${target}/index${extension}`);
    }
  }
  // `./a.js` may name `a.ts`.
  const [, stem, kind, jsx] = /^(.*)\.([cm]?)js(x?)$/.exec(target) ?? [];
  if (stem !== undefined) candidates.push(`${stem}.${kind}ts${jsx}`, `${stem}.tsx`);
  return candidates;
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    // intentional-swallow: a broken manifest offers no package, so imports of it become gaps.
    return null;
  }
}

function exportsOf(manifest: Record<string, unknown>): Record<string, unknown> {
  const declared = manifest["exports"];
  if (typeof declared === "object" && declared !== null) return declared as Record<string, unknown>;
  const main = manifest["main"];
  return { ".": typeof main === "string" ? `./${main.replace(/^\.\//, "")}` : "./index" };
}

/**
 * The path a package offers for a subpath: the exact key, else the `*` key with the longest text
 * before the star. Null when none matches, or when the entry is a set of conditions, which this
 * repository's packages do not use.
 */
function exportTarget(exports: Readonly<Record<string, unknown>>, subpath: string): string | null {
  const exact = exports[subpath];
  if (exact !== undefined) return typeof exact === "string" ? exact : null;
  let best: { prefix: string; target: string } | null = null;
  for (const [key, value] of Object.entries(exports)) {
    const star = key.indexOf("*");
    if (star === -1 || typeof value !== "string") continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (best !== null && best.prefix.length >= prefix.length) continue;
    const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
    best = { prefix, target: value.replaceAll("*", matched) };
  }
  return best?.target ?? null;
}

/** A walk that broke off knows nothing for certain, which is what a gap says. */
function brokenOff(err: unknown): LoadedFiles {
  const reason = err instanceof Error ? err.message : String(err);
  return {
    files: new Set(),
    alternatives: new Set(),
    data: [],
    gaps: [`the imports could not be followed: ${reason}`],
  };
}

/** Follow the imports of `spec` through `checkout`, blocking the thread until done. */
export function findLoadedFiles(checkout: CheckoutReader, spec: LoadSpec): LoadedFiles {
  try {
    const steps = new ImportWalk(checkout, spec).steps();
    let step = steps.next();
    while (step.done !== true) step = steps.next();
    return step.value;
  } catch (err: unknown) {
    // intentional-swallow: reported to the caller as a gap.
    return brokenOff(err);
  }
}

/** How long the walk may hold the thread before other work gets a turn. */
const SLICE_MS = 10;

/**
 * {@link findLoadedFiles} for a process that answers requests meanwhile: a walk reads well over a
 * thousand files, which takes a second or more on a busy machine.
 */
export async function findLoadedFilesInSlices(
  checkout: CheckoutReader,
  spec: LoadSpec
): Promise<LoadedFiles> {
  try {
    const steps = new ImportWalk(checkout, spec).steps();
    let sliceStart = performance.now();
    let step = steps.next();
    while (step.done !== true) {
      if (performance.now() - sliceStart >= SLICE_MS) {
        await new Promise<void>((resume) => setImmediate(resume));
        sliceStart = performance.now();
      }
      step = steps.next();
    }
    return step.value;
  } catch (err: unknown) {
    // intentional-swallow: reported to the caller as a gap.
    return brokenOff(err);
  }
}
