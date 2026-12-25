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
const REQUIRED = [MANIFEST, "bun.lock", "bunfig.toml"];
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

/** Preserve tabs and newlines in paths. Use complete, unfiltered ls-tree output. */
function parseTree(output: string): Files | undefined {
  const rows = output.split("\0");
  if (rows.pop() !== "") return;
  const files: Files = new Map();
  for (const row of rows) {
    const match = /^(100644|100755|120000) blob ([0-9a-f]{40})\t(.+)$/s.exec(row);
    if (!match) return; // Covers submodules and malformed records.
    const [, mode, oid, path] = match;
    if (!path || !oid || !mode || path.includes("\uFFFD")) return;
    const parts = path.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return;
    const name = parts.at(-1)?.toLowerCase();
    const patch = parts.includes("patches") || name?.endsWith(".patch");
    if (mode === "120000" && /^(packages|services)(\/[^/]+)?$/.test(path)) return;
    if (!name || (!INSTALL_FILES.has(name) && !patch)) continue;
    if (mode === "120000" || files.has(path)) return;
    files.set(path, { mode, oid });
  }
  if (REQUIRED.every((path) => files.has(path))) return files;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DEPENDENCY_GROUPS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "resolutions",
];

/** Reject local dependencies whose contents are not captured by manifest and lock IDs. */
function supportedManifest(path: string, raw: string, files: Files): boolean {
  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch {
    // intentional-swallow: never include manifest text in a parse error.
    return false;
  }
  if (!object(pkg) || typeof pkg.name !== "string" || !pkg.name) return false;
  if (path === MANIFEST) {
    if (pkg.name !== "@edobry/minsky") return false;
    const layout = ["packages/*", "services/*"];
    if (JSON.stringify(pkg.workspaces) !== JSON.stringify(layout)) return false;
  } else if (pkg.workspaces !== undefined) return false;
  for (const key of DEPENDENCY_GROUPS) {
    const group = pkg[key];
    if (group === undefined) continue;
    if (!object(group)) return false;
    for (const value of Object.values(group)) {
      if (typeof value !== "string" || !/^(workspace:)?[a-zA-Z0-9.*~^<>= |+-]+$/.test(value)) {
        return false;
      }
    }
  }
  const patches = pkg.patchedDependencies;
  return (
    patches === undefined ||
    (object(patches) &&
      Object.values(patches).every(
        (file) => typeof file === "string" && file.startsWith("patches/") && files.has(file)
      ))
  );
}

function sameInputs(before: Files, after: Files): boolean {
  if (before.size !== after.size) return false;
  for (const [path, { mode, oid }] of before) {
    const other = after.get(path);
    if (other?.oid !== oid || other.mode !== mode) return false;
  }
  return true;
}

async function supportedInstall(files: Files, git: ReadGit): Promise<boolean> {
  const ids = Array.from(files.values(), ({ oid }) => oid);
  const types = await git([CAT_FILE, "--batch-check=%(objecttype)"], `${ids.join("\n")}\n`);
  if (types !== "blob\n".repeat(files.size)) throw new Error("Missing input blob");
  for (const [path, { oid }] of files) {
    if (path !== MANIFEST && !MEMBER.test(path)) continue;
    if (!supportedManifest(path, await git([CAT_FILE, "blob", oid]), files)) return false;
  }
  return true;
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
