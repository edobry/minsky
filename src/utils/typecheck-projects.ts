/**
 * The list of TypeScript projects this repo type-checks (mt#2256, mt#2424, mt#3183).
 *
 * Shared by `validate.typecheck` (`src/adapters/shared/commands/validate.ts`) and the commit
 * hook (`src/hooks/pre-commit-typecheck.ts`), so a new project cannot be added to one and
 * forgotten in the other. It is derived from what the repo already declares: the root
 * `package.json` `workspaces` globs and its `typecheck:*` scripts, which CI runs.
 */

import { readFile, readdir } from "fs/promises";
import { existsSync } from "fs";
import { dirname, join } from "path";

/** A discovered typecheck project that was not run, and why (mt#3895). */
export interface SkippedTypecheckProject {
  /** The tsconfig path, as it would appear in `workspaces` had it been run. */
  project: string;
  /** Human-readable cause, including what to do to include it. */
  reason: string;
}

/** What {@link discoverStandaloneTypecheckProjects} found: the runnable set, plus the skips. */
export interface StandaloneTypecheckProjects {
  projects: string[];
  skipped: SkippedTypecheckProject[];
}

/**
 * Minimal filesystem surface used by {@link discoverTypecheckWorkspaces}.
 *
 * Injectable so the discovery logic can be unit-tested against an in-memory tree (no real
 * filesystem). The default implementation ({@link defaultWorkspaceFs}) wraps Node/Bun `fs`.
 * All members are async so a slow/remote filesystem can be modeled without a sync footgun.
 */
export interface WorkspaceFs {
  /** Read a UTF-8 text file. Rejects if the file does not exist or is unreadable. */
  readFile(path: string): Promise<string>;
  /** List the entries of a directory. Rejects if the directory does not exist. */
  readdir(path: string): Promise<string[]>;
  /** Whether a path exists. */
  exists(path: string): Promise<boolean>;
}

export const defaultWorkspaceFs: WorkspaceFs = {
  readFile: async (path) => (await readFile(path, "utf8")).toString(),
  readdir: async (path) => readdir(path),
  exists: async (path) => existsSync(path),
};

/**
 * The cockpit frontend's dedicated typecheck project (mt#2424). Not discovered via
 * {@link discoverTypecheckWorkspaces} — see its usage site below for why.
 */
const COCKPIT_WEB_TSCONFIG_REL = "src/cockpit/web";

/** Checked on every commit, whether or not the repo declares them. */
export const ALWAYS_CHECKED: readonly TypecheckTarget[] = [
  { label: "root" },
  { label: "cockpit-web", tsconfig: `${COCKPIT_WEB_TSCONFIG_REL}/tsconfig.json` },
];

const SCRIPTS = "tsconfig.scripts.json";
const HOOKS = "tsconfig.hooks.json";
const DOMAIN = "packages/domain/tsconfig.json";

/** A traced check and full input scan can cost more than a small project's checker. */
export const CONDITIONAL_PROOF_PROJECTS: readonly string[] = [SCRIPTS, HOOKS, DOMAIN];

/**
 * The folders (or files) of each project that is not always checked. A project without an entry
 * is checked whenever code is staged, and a test fails until it gets one.
 */
export const OWN_FOLDERS: Record<string, string[]> = {
  [SCRIPTS]: ["scripts/", "vite.config.ts", "tailwind.config.ts", "drizzle.pg.config.ts"],
  [HOOKS]: [".minsky/hooks/", ".minsky/skills/", ".minsky/agents/"],
  "tsconfig.evals.json": ["evals/parity/", "evals/agent/"],
  [DOMAIN]: ["packages/domain/"],
  "packages/shared/tsconfig.json": ["packages/shared/"],
};

/** A staged path that can change the result of a type check. */
export function isTypecheckInput(path: string): boolean {
  return /(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json)|(^|\/)bun\.lock)$/.test(path);
}

export interface TypecheckTarget {
  /** Name used in messages. */
  label: string;
  /** tsconfig path relative to the root; absent for the root project. */
  tsconfig?: string;
}

/**
 * Directory names a `<glob>/*` workspace pattern must never enumerate into — heavy or
 * irrelevant trees that can never be a declared workspace. Guards against a stray pattern
 * like `*` or `./*` walking `node_modules` on some layouts. Dot-directories are also skipped.
 */
const WORKSPACE_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage"]);

/**
 * Discover sub-workspaces that own their own typecheck.
 *
 * Reads the root `package.json` `workspaces` globs, enumerates each matching directory,
 * and returns the relative paths of those that BOTH declare a `typecheck` script AND have
 * their own `tsconfig.json`. Discovery is by trigger condition (own `typecheck` script),
 * not by hardcoded path — a future workspace that adds its own typecheck is covered
 * automatically. This mirrors what the CI `build` job runs as separate per-service
 * typecheck steps (`.github/workflows/ci.yml`).
 *
 * Fail-open: any read/parse error skips the offending workspace rather than throwing, so the
 * root typecheck still runs. Glob support matches the conservative pre-commit detector
 * convention: literal paths and single trailing `*` (e.g. `packages/*`, `services/*`).
 * Patterns with `**`, negations, or character classes are skipped rather than mis-interpreted.
 * Enumerated entries in {@link WORKSPACE_SKIP_DIRS} (and dot-directories) are excluded before
 * any `package.json`/`tsconfig.json` probing.
 */
export async function discoverTypecheckWorkspaces(
  rootDir: string,
  fsImpl: WorkspaceFs = defaultWorkspaceFs
): Promise<string[]> {
  let rootPkg: { workspaces?: string[] | { packages?: string[] } };
  try {
    rootPkg = JSON.parse(await fsImpl.readFile(join(rootDir, "package.json"))) as {
      workspaces?: string[] | { packages?: string[] };
    };
  } catch {
    return [];
  }

  const patterns: string[] = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : (rootPkg.workspaces?.packages ?? []);

  const candidates: string[] = [];
  for (const pattern of patterns) {
    if (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*")) {
      const parent = pattern.slice(0, -2);
      let entries: string[];
      try {
        entries = await fsImpl.readdir(join(rootDir, parent));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.startsWith(".") || WORKSPACE_SKIP_DIRS.has(entry)) {
          continue;
        }
        candidates.push(`${parent}/${entry}`);
      }
    } else if (!pattern.includes("*")) {
      candidates.push(pattern);
    }
    // Patterns with `**`, embedded globs, negations, or character classes are
    // conservatively skipped (under-flag rather than mis-flag).
  }

  const result: string[] = [];
  for (const rel of candidates) {
    const dir = join(rootDir, rel);
    if (!(await fsImpl.exists(join(dir, "tsconfig.json")))) {
      continue;
    }
    let pkg: { scripts?: Record<string, string> };
    try {
      pkg = JSON.parse(await fsImpl.readFile(join(dir, "package.json"))) as {
        scripts?: Record<string, string>;
      };
    } catch {
      continue;
    }
    const typecheckScript = pkg.scripts?.typecheck;
    if (typeof typecheckScript === "string" && typecheckScript.trim().length > 0) {
      result.push(rel);
    }
  }

  result.sort();
  return result;
}

/**
 * Discover standalone tsconfig PROJECTS the root `package.json` typechecks via its own
 * `typecheck:*` scripts — `tsconfig.hooks.json`, `tsconfig.scripts.json`, and any future
 * sibling.
 *
 * {@link discoverTypecheckWorkspaces} finds sub-WORKSPACES (a directory with its own
 * `package.json` + `tsconfig.json`). These projects are neither: they are extra tsconfigs at
 * the repo root, each covering a directory the root tsconfig excludes. Nothing about a
 * workspace glob can reach them, which is why `scripts/**` and `.claude/hooks/**` type errors
 * passed a default `validate_typecheck` and then failed CI (mt#3183).
 *
 * **Why the package.json scripts are the source of truth, not a `tsconfig.*.json` glob.** The
 * invariant that broke is "this tool checks what CI checks," and CI runs exactly these scripts.
 * Deriving from the same declaration makes the two agree by construction. A glob would diverge
 * in both directions: it would claim coverage for a tsconfig no CI step runs, and miss a
 * project whose script points somewhere the glob does not match.
 *
 * (This used to say CI's `build` job runs them "as separate steps". `typecheck:infra` broke
 * that clause in mt#3817 — it runs in its own JOB, after a `pulumi install` the `build` job
 * does not perform. The invariant survives; what it needed was the local-precondition case
 * {@link uninstalledSubProjectReason} now handles. mt#3895.)
 *
 * Returns tsconfig paths relative to `rootDir`, in script-declaration order, deduplicated.
 * `typecheck:root` (no `-p`) is skipped — the root project is always checked directly by the
 * caller. Fail-open: any read/parse error returns [] so the root typecheck still runs.
 */
export async function discoverStandaloneTypecheckProjects(
  rootDir: string,
  fsImpl: WorkspaceFs = defaultWorkspaceFs
): Promise<StandaloneTypecheckProjects> {
  let rootPkg: {
    scripts?: Record<string, string>;
    workspaces?: string[] | { packages?: string[] };
  };
  try {
    rootPkg = JSON.parse(await fsImpl.readFile(join(rootDir, "package.json"))) as {
      scripts?: Record<string, string>;
      workspaces?: string[] | { packages?: string[] };
    };
  } catch {
    return { projects: [], skipped: [] };
  }

  const scripts = rootPkg.scripts ?? {};
  const workspacePatterns: string[] = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : (rootPkg.workspaces?.packages ?? []);
  const found: string[] = [];
  const skipped: SkippedTypecheckProject[] = [];

  for (const [name, body] of Object.entries(scripts)) {
    if (!name.startsWith("typecheck:")) continue;
    if (typeof body !== "string") continue;
    // `-p <path>`, `--project <path>`, and their equals forms (`-p=<path>`,
    // `--project=<path>`) — npm/bun scripts use both spellings, and a project declared with
    // the equals form would otherwise be silently dropped, recreating this task's own bug in
    // a new shape. The value may be quoted with either quote style. EVERY match counts: a
    // script may chain several checks (`typecheck:packages` does).
    const matches = body.matchAll(
      /(?:^|\s)(?:-p|--project)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g
    );
    for (const match of matches) {
      const projectPath = match[1] ?? match[2] ?? match[3];
      if (!projectPath) continue;
      if (found.includes(projectPath)) continue;
      if (skipped.some((entry) => entry.project === projectPath)) continue;
      if (!(await fsImpl.exists(join(rootDir, projectPath)))) continue;

      const reason = await uninstalledSubProjectReason(
        rootDir,
        projectPath,
        workspacePatterns,
        fsImpl
      );
      if (reason !== null) {
        skipped.push({ project: projectPath, reason });
        continue;
      }
      found.push(projectPath);
    }
  }

  return { projects: found, skipped };
}

/**
 * Why a discovered standalone project cannot be checked here, or `null` if it can.
 *
 * Returns a reason ONLY for a self-contained sub-project that a root `bun install` never
 * populates and that has not been installed by hand — today that is exactly `infra/`, whose
 * `node_modules/` and generated Pulumi SDK are gitignored and produced by `pulumi install`
 * (mt#3817 brought it into discovery; mt#3895 is this fix). Running its project anyway
 * reports two `TS2307` module-resolution errors against a tree the caller never touched.
 *
 * **All three conditions are required, and the workspaces test is the load-bearing one.**
 * The tempting shorter rule — "has a package.json but no node_modules" — is wrong here:
 * `packages/domain` and `packages/shared` match it, because bun HOISTS workspace deps to the
 * root, and skipping them would silently drop the two projects mt#3102 brought under
 * coverage. Membership in a root `workspaces` glob is what separates "installed at the root"
 * from "never installed at all".
 *
 * Glob handling deliberately mirrors {@link discoverTypecheckWorkspaces}: a literal path or a
 * single trailing `*`. A pattern this cannot parse makes the directory count as NOT a member,
 * which fails toward running the project (a possible false error) rather than skipping it (a
 * silent coverage hole) — the safer direction for a check whose job is to catch things.
 */
async function uninstalledSubProjectReason(
  rootDir: string,
  projectPath: string,
  workspacePatterns: readonly string[],
  fsImpl: WorkspaceFs
): Promise<string | null> {
  const projectDir = dirname(projectPath);
  // A root-level tsconfig (`tsconfig.hooks.json`) has no sub-directory of its own; its deps
  // are the root's, which are installed by definition if anything is running at all.
  if (projectDir === "." || projectDir === "") return null;
  if (!(await fsImpl.exists(join(rootDir, projectDir, "package.json")))) return null;
  if (isWorkspaceMember(projectDir, workspacePatterns)) return null;
  if (await fsImpl.exists(join(rootDir, projectDir, "node_modules"))) return null;

  // The install command is directory-specific, so it is only named for a directory we
  // actually know one for. A future sub-project gets the generic instruction rather than an
  // inherited `pulumi install` that would be wrong for it (PR #2743 R1).
  const installHint =
    INSTALL_COMMAND_BY_DIR[projectDir] !== undefined
      ? `Run \`${INSTALL_COMMAND_BY_DIR[projectDir]}\` in ${projectDir}/ to include it.`
      : `Install its dependencies to include it.`;

  return (
    `${projectDir}/ declares its own package.json, is not a root workspace, and has no ` +
    `node_modules — its dependencies are not installed here, so typechecking it would ` +
    `report module-resolution errors unrelated to the caller's changes. ${installHint} ` +
    `CI runs this project with its own install step, so coverage is unaffected.`
  );
}

/**
 * Install command per non-workspace sub-project directory, for the skip reason above.
 *
 * Deliberately a lookup rather than a default: naming the wrong command is worse than naming
 * none, because a reader who runs it and sees nothing change learns to distrust the message.
 */
const INSTALL_COMMAND_BY_DIR: Record<string, string | undefined> = {
  infra: "pulumi install",
};

/**
 * Whether `dir` is matched by one of the root `workspaces` globs.
 *
 * Both sides are normalized before comparison — a leading `./` and a trailing `/` are both
 * legal in a `workspaces` entry (`"./packages/*"` is as valid as `"packages/*"`), and without
 * normalizing them a legitimate workspace member reads as a non-member, which would make
 * {@link uninstalledSubProjectReason} skip a project it must always run (PR #2743 R1).
 */
function isWorkspaceMember(dir: string, patterns: readonly string[]): boolean {
  const target = normalizeWorkspacePath(dir);
  for (const raw of patterns) {
    const pattern = normalizeWorkspacePath(raw);
    if (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*")) {
      const parent = pattern.slice(0, -2);
      if (target.startsWith(`${parent}/`) && !target.slice(parent.length + 1).includes("/")) {
        return true;
      }
    } else if (!pattern.includes("*") && pattern === target) {
      return true;
    }
  }
  return false;
}

/** Strip a leading `./` and any trailing `/` so two spellings of one path compare equal. */
function normalizeWorkspacePath(path: string): string {
  return path.replace(/^\.\//, "").replace(/\/+$/, "");
}

/** One project to check: how to report it, and the `-p` argument that selects it. */
export interface TypecheckProject {
  /** `.`, a workspace directory, or a standalone tsconfig path. */
  label: string;
  /** tsconfig path relative to the root; absent for the root project itself. */
  tsconfig?: string;
}

/** What {@link listTypecheckProjects} found. */
export interface TypecheckProjectList {
  projects: TypecheckProject[];
  skipped: SkippedTypecheckProject[];
}

/**
 * Every project, once each, in the order they are reported: the root, the workspaces with
 * their own `typecheck` script, the cockpit frontend, then the standalone projects.
 */
export async function listTypecheckProjects(
  rootDir: string,
  fsImpl: WorkspaceFs = defaultWorkspaceFs
): Promise<TypecheckProjectList> {
  const projects: TypecheckProject[] = [{ label: "." }];
  const seen = new Set(["tsconfig.json"]);
  const add = (label: string, tsconfig: string) => {
    if (seen.has(tsconfig)) return;
    seen.add(tsconfig);
    projects.push({ label, tsconfig });
  };

  for (const ws of await discoverTypecheckWorkspaces(rootDir, fsImpl)) {
    add(ws, `${ws}/tsconfig.json`);
  }

  // src/cockpit/web (mt#2424) is a dedicated typecheck project but NOT a package.json
  // `workspaces` entry (it has no package.json of its own — it's a subdirectory of the root
  // package, built by vite), so workspace discovery never finds it. Check for its tsconfig
  // directly instead. The root tsconfig excludes this directory, and `vite build` transpiles
  // it without type-checking.
  const cockpitWebTsconfig = `${COCKPIT_WEB_TSCONFIG_REL}/tsconfig.json`;
  if (await fsImpl.exists(join(rootDir, cockpitWebTsconfig))) {
    add(COCKPIT_WEB_TSCONFIG_REL, cockpitWebTsconfig);
  }

  // Standalone root-level tsconfig projects (mt#3183). Deduplicated against the above:
  // cockpit-web is also declared as a `typecheck:cockpit-web` script.
  const standalone = await discoverStandaloneTypecheckProjects(rootDir, fsImpl);
  for (const projectPath of standalone.projects) {
    add(projectPath, projectPath);
  }

  return { projects, skipped: standalone.skipped };
}
