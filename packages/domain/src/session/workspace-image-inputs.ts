import { z } from "zod";

/**
 * Eligibility for the controlled Minsky root install on macOS:
 * bun install --frozen-lockfile --ignore-scripts --no-env-file
 *
 * Assume the same isolated environment, registry, global config and checkout filters.
 * A match measures inputs only. Verify provenance and integrity independently. Recreate
 * workspace links, run required lifecycle steps (including prepare and postinstall) and
 * handle separate nested installs such as infra in each checkout.
 */
export const MINSKY_INSTALL = "minsky-root-frozen-no-scripts-v1";

export interface WorkspaceRevision {
  repository: string;
  ref: string;
  install: string;
  bunVersion: string;
  platform: string;
  arch: string;
}

/** Bound to one local repository. Reads return full stdout or throw on failure. */
export type ReadGit = (args: string[], input?: string) => string | Promise<string>;

const MANIFEST = "package.json";
const LOCK = "bun.lock";
export const COMPILER_WORKSPACE = "packages/tsgo";
const COMPILER_NAME = "@minsky/tsgo";
const COMPILER_FILE = "tsgo.js";
export const COMPILER_ENTRY = `${COMPILER_WORKSPACE}/${COMPILER_FILE}`;
const SETTINGS = "bunfig.toml";
const REQUIRED = [MANIFEST, LOCK, SETTINGS];
const INSTALL_FILES = new Set([
  ...REQUIRED,
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  ".npmrc",
  ".bun-version",
  ".node-version",
  ".nvmrc",
  ".tool-versions",
  "mise.toml",
  ".mise.toml",
  ".gitattributes",
]);
const MEMBER = /^(packages|services)\/[^/]+\/package\.json$/;
const REVISION = /^[A-Za-z0-9_][A-Za-z0-9_./-]*(?:[~^]\d*)*$/;
const OID = /^[0-9a-f]{40}$/;
const CAT_FILE = "cat-file";
type Files = Map<string, { oid: string; mode: string }>;

/** One definition for the image, the checkout index and files outside Git's view. */
export function isWorkspaceInstallInput(path: string, directory = false): boolean {
  const parts = path.toLowerCase().split("/");
  const name = parts.at(-1);
  return (
    !!name &&
    (path.toLowerCase() === COMPILER_ENTRY ||
      INSTALL_FILES.has(name) ||
      name.endsWith(".patch") ||
      (!directory && parts.includes("patches")))
  );
}

export function isWorkspacePackageRoot(path: string): boolean {
  return /^(packages|services)(\/[^/]+)?$/i.test(path);
}

/** Preserve tabs and newlines. Require complete ls-tree or unmerged-free ls-files --stage output. */
function parseTree(
  output: string,
  index = false,
  profile: "image" | "ordinary" = "image"
): Files | undefined {
  const record = index
    ? /^(100644|100755|120000) ([0-9a-f]{40}) 0\t(.+)$/s
    : /^(100644|100755|120000) blob ([0-9a-f]{40})\t(.+)$/s;
  const rows = output.split("\0");
  if (rows.pop() !== "") return;
  const files: Files = new Map();
  for (const row of rows) {
    const match = record.exec(row);
    if (!match) return; // Covers submodules and malformed records.
    const [, mode, oid, path] = match;
    if (!path || !oid || !mode || path.includes("\uFFFD")) return;
    const parts = path.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return;
    if (mode === "120000" && isWorkspacePackageRoot(path)) return;
    if (!isWorkspaceInstallInput(path)) continue;
    if (mode === "120000" || files.has(path)) return;
    files.set(path, { mode, oid });
  }
  return profile === "ordinary" || REQUIRED.every((path) => files.has(path)) ? files : undefined;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Bun 1.5 writes one-element workspace links and four-element registry records.
// An allowlist for both the tuple and its sources excludes local tarballs, including
// transitive resolutions, without trying to guess which paths an installer will read.
const versionRange = z.string().regex(/^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?[\w.*~^<>= |+-]+$/);
const dependencies = z.record(z.string(), versionRange);
const direct = z.record(z.string(), z.union([versionRange, z.literal("workspace:*")]));
const groups = {
  dependencies: direct.optional(),
  devDependencies: direct.optional(),
  optionalDependencies: direct.optional(),
  peerDependencies: direct.optional(),
};
const GROUP_KEYS = Object.keys(groups) as (keyof typeof groups)[];
const member = z.strictObject({
  name: z.string().min(1),
  version: z.string().optional(),
  bin: z.strictObject({ tsgo: z.literal(COMPILER_FILE) }).optional(),
  ...groups,
});
const metadata = z.strictObject({
  dependencies: dependencies.optional(),
  optionalDependencies: dependencies.optional(),
  peerDependencies: dependencies.optional(),
  optionalPeers: z.array(z.string()).optional(),
  os: z.string().optional(),
  cpu: z.string().optional(),
  bundled: z.boolean().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});
const registry = z.tuple([
  z.string().regex(/^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/),
  z.literal(""),
  metadata,
  z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
]);
const lockSchema = z.strictObject({
  lockfileVersion: z.literal(1),
  configVersion: z.literal(0),
  workspaces: z.record(z.string(), member),
  overrides: dependencies.optional(),
  packages: z.record(z.string(), z.union([registry, z.tuple([z.string()])])),
});
type Lockfile = z.infer<typeof lockSchema>;

const settingsSchema = z.strictObject({
  test: z.strictObject({
    preload: z.array(z.string()).optional(),
    randomize: z.boolean().optional(),
    pathIgnorePatterns: z.array(z.string()).optional(),
  }),
});

export function parseInstall(lock: string, settings: string): Lockfile | undefined {
  try {
    if (!settingsSchema.safeParse(Bun.TOML.parse(settings)).success) return;
    // The pinned Bun declarations predate JSONC. Older runtimes must fail closed.
    if (!("JSONC" in Bun) || !object(Bun.JSONC) || typeof Bun.JSONC.parse !== "function") return;
    const parsed = lockSchema.safeParse(Bun.JSONC.parse(lock)).data;
    if (!parsed) return;
    // Bun also records registry binaries. A workspace binary points back into the
    // checkout, so accept only the compiler entry we know how to verify.
    for (const [path, workspace] of Object.entries(parsed.workspaces)) {
      const compiler = path === COMPILER_WORKSPACE;
      if (compiler !== (workspace.name === COMPILER_NAME) || compiler !== !!workspace.bin) return;
    }
    return parsed;
  } catch {
    // intentional-swallow: parser diagnostics can contain registry credentials.
    return;
  }
}

// A name can be installed under its parent, under a nearer ancestor or at the
// root. Remove one whole package name at a time, including its optional scope.
function nearest(packages: Lockfile["packages"], parent: string, name: string) {
  while (parent) {
    const key = `${parent}/${name}`;
    if (Object.hasOwn(packages, key)) return packages[key];
    const up = parent.replace(/(?:^|\/)(?:@[^/]+\/)?[^/]+$/, "");
    if (up === parent) return;
    parent = up;
  }
  return Object.hasOwn(packages, name) ? packages[name] : undefined;
}

// Bun.semver.satisfies also accepts arbitrary tags. Restrict it to the range forms
// used here. The floating tag "latest" carries no historical version constraint.
function supportsRange(range: string): boolean {
  return range.split("||").every((part) => {
    const value = part.trim();
    return (
      value === "*" ||
      value === "latest" ||
      /^[~^]?v?\d+(?:\.(?:\d+|x)){0,2}(?:-[\w.-]+)?$/.test(value) ||
      /^\d+ - \d+$/.test(value) ||
      /^>=?\s*\d+(?:\.\d+){0,2}(?:\s+<=?\s*\d+(?:\.\d+){0,2})?$/.test(value)
    );
  });
}

function matchesResolution(lock: Lockfile, parent: string, name: string, spec: string): boolean {
  const row = nearest(lock.packages, parent, name);
  if (!row) return false;
  const override = Object.hasOwn(lock.overrides ?? {}, name) ? lock.overrides?.[name] : undefined;
  if (spec === "workspace:*") return override === undefined && row.length === 1;
  if (row.length === 1) return false;

  const requested = override ?? spec;
  const alias = requested.startsWith("npm:");
  if (override && spec.startsWith("npm:")) return false;
  const separator = requested.lastIndexOf("@");
  const expected = alias ? requested.slice(4, separator) : name;
  const range = alias ? requested.slice(separator + 1) : requested;
  const at = row[0].lastIndexOf("@");
  if (row[0].slice(0, at) !== expected || !supportsRange(range)) return false;
  return Bun.semver.satisfies(row[0].slice(at + 1), range);
}

function supportedGraph(lock: Lockfile): boolean {
  const { workspaces, packages } = lock;
  const links = new Map<string, string>();
  for (const [path, workspace] of Object.entries(workspaces)) {
    if (!path) continue;
    const name = workspace.name;
    if (!MEMBER.test(`${path}/${MANIFEST}`) || links.has(name)) return false;
    links.set(name, `${name}@workspace:${path}`);
  }
  for (const [key, row] of Object.entries(packages)) {
    if (row.length === 1) {
      if (links.get(key) !== row[0]) return false;
      links.delete(key);
      continue;
    }
    // Registry peer metadata describes compatibility with a host. It does not
    // select a package to install, and optional peers can legitimately be absent.
    const info = row[2];
    for (const deps of [info.dependencies, info.optionalDependencies]) {
      for (const [name, spec] of Object.entries(deps ?? {})) {
        if (!matchesResolution(lock, key, name, spec)) return false;
      }
    }
  }
  return links.size === 0 && Object.keys(packages).length > 0;
}

function supportedManifest(path: string, raw: string, lock: Lockfile): boolean {
  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch {
    // intentional-swallow: never include manifest text in a parse error.
    return false;
  }
  if (!object(pkg) || pkg.patchedDependencies !== undefined || pkg.resolutions !== undefined) {
    return false;
  }
  const root = path === MANIFEST;
  const dir = root ? "" : path.split("/").slice(0, -1).join("/");
  const workspace = lock.workspaces[dir];
  if (!workspace || (workspace.version && workspace.version !== pkg.version)) return false;
  if (root) {
    // The committed Bun lock retains the unscoped root name.
    if (pkg.name !== "@edobry/minsky" || workspace.name !== "minsky") return false;
    if (!Bun.deepEquals(pkg.workspaces, ["packages/*", "services/*"])) return false;
    if (!Bun.deepEquals(pkg.overrides, lock.overrides)) return false;
  } else if (
    pkg.name !== workspace.name ||
    !Bun.deepEquals(pkg.bin, workspace.bin) ||
    pkg.workspaces ||
    pkg.overrides
  )
    return false;
  for (const field of GROUP_KEYS) {
    const deps = workspace[field];
    if (!Bun.deepEquals(pkg[field] ?? {}, deps ?? {})) return false;
    for (const [name, spec] of Object.entries(deps ?? {})) {
      if (!matchesResolution(lock, root ? "" : workspace.name, name, spec)) return false;
    }
  }
  return true;
}

function sameInputs(before: Files, after: Files): boolean {
  if (before.size !== after.size) return false;
  for (const [path, { mode, oid }] of before) {
    const other = after.get(path);
    if (other?.oid !== oid || other.mode !== mode) return false;
  }
  return true;
}

/** Return committed blob identities only after comparing every staged install input. */
export function checkedWorkspaceInstallInputs(
  tree: string,
  index: string,
  profile: "image" | "ordinary" = "image"
) {
  const committed = parseTree(tree, false, profile);
  const staged = parseTree(index, true, profile);
  if (!committed || !staged || !sameInputs(committed, staged))
    throw new Error("Unverified staged install inputs");
  return committed;
}

async function supportedInstall(files: Files, git: ReadGit): Promise<boolean> {
  const ids = Array.from(files.values(), ({ oid }) => oid);
  const types = await git([CAT_FILE, "--batch-check=%(objecttype)"], `${ids.join("\n")}\n`);
  if (types !== "blob\n".repeat(files.size)) throw new Error("Missing input blob");
  const lockId = files.get(LOCK)?.oid;
  const settingsId = files.get(SETTINGS)?.oid;
  if (!lockId || !settingsId || files.has(".npmrc") || files.has("bun.lockb")) return false;
  const blob = (id: string) => git([CAT_FILE, "blob", id]);
  const lock = parseInstall(await blob(lockId), await blob(settingsId));
  if (!lock || !supportedGraph(lock)) return false;
  const compiler = files.get(COMPILER_ENTRY);
  if (lock.workspaces[COMPILER_WORKSPACE] ? compiler?.mode !== "100755" : compiler) return false;
  let manifests = 0;
  for (const [path, { oid }] of files) {
    if (path !== MANIFEST && !MEMBER.test(path)) continue;
    if (!supportedManifest(path, await blob(oid), lock)) return false;
    manifests++;
  }
  return manifests === Object.keys(lock.workspaces).length;
}

async function resolveCommit(git: ReadGit, ref: string): Promise<string> {
  const args = ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`];
  const oid = (await git(args)).trimEnd();
  if (!OID.test(oid)) throw new Error("Expected a full commit ID");
  return oid;
}

async function readInputs(git: ReadGit, commit: string) {
  return parseTree(await git(["ls-tree", "-rz", "--full-tree", commit]));
}

export async function compareWorkspaceImageInputs(
  source: WorkspaceRevision,
  target: WorkspaceRevision,
  git: ReadGit
) {
  const no = { candidate: false };
  const valid = (ref: string) =>
    typeof ref === "string" && REVISION.test(ref) && !ref.includes("..");
  if (!valid(source.ref) || !valid(target.ref)) {
    return { ...no, reason: "invalid-revision" };
  }
  const repo = source.repository;
  if (typeof repo !== "string" || !repo.trim() || repo !== target.repository) {
    return { ...no, reason: "repository-mismatch" };
  }
  const fields = ["install", "bunVersion", "arch", "platform"] as const;
  if (fields.some((key) => source[key] !== target[key])) {
    return { ...no, reason: "profile-mismatch" };
  }
  if (
    source.install !== MINSKY_INSTALL ||
    source.platform !== "darwin" ||
    !["arm64", "x64"].includes(source.arch) ||
    !/^\d+\.\d+\.\d+$/.test(source.bunVersion)
  ) {
    return { ...no, reason: "unsupported-profile" };
  }

  try {
    const sourceCommit = await resolveCommit(git, source.ref);
    const targetCommit = await resolveCommit(git, target.ref);
    const commits = { sourceCommit, targetCommit };
    const before = await readInputs(git, sourceCommit);
    const after = await readInputs(git, targetCommit);
    if (!before || !after) return { ...no, ...commits, reason: "unsupported-tree" };
    if (!sameInputs(before, after)) {
      return { ...no, ...commits, reason: "inputs-changed" };
    }
    // Equal object IDs in one repository let us inspect the shared blobs only once.
    if (!(await supportedInstall(before, git))) {
      return { ...no, ...commits, reason: "unsupported-install" };
    }
    return { candidate: true, ...commits, reason: "matching-inputs" };
  } catch {
    // intentional-swallow: Git diagnostics can include secrets or manifest contents.
    return { ...no, reason: "git-read-failed" };
  }
}
