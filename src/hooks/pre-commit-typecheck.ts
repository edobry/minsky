/**
 * Which TypeScript projects the commit hook checks, and how it runs them (mt#5876).
 *
 * - **Every commit** that reaches the step checks the root project and `src/cockpit/web`.
 * - **A commit that stages code of another project** (TypeScript, JavaScript, JSON or `bun.lock`
 *   in its folders, or its own tsconfig; deletions and renames included) checks that project too.
 *   The root `tsconfig.json` and `bun.lock` belong to all of them. The projects are
 *   those of `listTypecheckProjects`, the list `validate.typecheck` uses and that comes from the
 *   `typecheck:*` scripts CI runs; their folders are in `OWN_FOLDERS`.
 *
 * **Left to CI:** a change in one folder that breaks a project elsewhere, such as a change in
 * `src/` that breaks a script or a hook. Scripts, hooks and packages import much of the tree, so
 * catching it here would check all of them on almost every commit.
 */

import { join } from "path";
import { safeShellQuote, type execAsync } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import {
  defaultWorkspaceFs,
  listTypecheckProjects,
  type WorkspaceFs,
} from "../utils/typecheck-projects";
import { describeSubprocessFailure, TYPECHECK_TIMEOUT_MS } from "./pre-commit-subprocess-failure";

/**
 * How many checkers run at once. Each takes about 2 GB and several cores; six at once on a busy
 * 16-core Mac once took 279 s, far past the per-check timeout.
 */
export const TYPECHECK_CONCURRENCY = 3;

/**
 * Trees the hook leaves to CI: the services have their own checkers and installs, and `infra`
 * and `deploy` need their own install step. An exclusion list, so a new project is checked
 * unless someone says otherwise.
 */
const EXCLUDED_PREFIXES = ["services/", "infra/", "deploy/"];

/**
 * The folders (or files) of each project that is not always checked. A project without an entry
 * is checked whenever code is staged, and a test fails until it gets one.
 */
export const OWN_FOLDERS: Record<string, string[]> = {
  "tsconfig.scripts.json": [
    "scripts/",
    "vite.config.ts",
    "tailwind.config.ts",
    "drizzle.config.ts",
    "drizzle.pg.config.ts",
  ],
  "tsconfig.hooks.json": [".minsky/hooks/", ".minsky/skills/", ".minsky/agents/"],
  "packages/domain/tsconfig.json": ["packages/domain/"],
  "packages/shared/tsconfig.json": ["packages/shared/"],
};

/** Every project extends the root tsconfig, and gets its dependencies from the root lockfile. */
const SHARED_INPUTS = new Set(["tsconfig.json", "bun.lock"]);

/** Checked on every commit, whether or not the repo declares them. */
const ALWAYS_CHECKED: TypecheckTarget[] = [
  { label: "root" },
  { label: "cockpit-web", tsconfig: "src/cockpit/web/tsconfig.json" },
];

export interface TypecheckTarget {
  /** Name used in messages. */
  label: string;
  /** tsconfig path relative to the root; absent for the root project. */
  tsconfig?: string;
}

/** A staged path that can change the result of a type check. */
export function isTypecheckInput(path: string): boolean {
  return /(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json)|(^|\/)bun\.lock)$/.test(path);
}

/**
 * The targets for a commit.
 *
 * @param stagedFiles Every staged path, or null when they could not be read — which checks
 *                    everything rather than guessing that nothing changed.
 * @throws when `package.json` exists and cannot be parsed: project discovery would otherwise
 *         find nothing and the added checks would silently not run.
 */
export async function selectTypecheckTargets(
  root: string,
  stagedFiles: string[] | null,
  fsImpl?: WorkspaceFs
): Promise<TypecheckTarget[]> {
  const code = stagedFiles?.filter(isTypecheckInput) ?? null;
  if (code?.length === 0) return [...ALWAYS_CHECKED];
  const everyProject = code === null || code.some((file) => SHARED_INPUTS.has(file));

  await assertPackageJsonParses(root, fsImpl);
  const { projects } = await listTypecheckProjects(root, fsImpl);
  const already = new Set(ALWAYS_CHECKED.map((t) => t.tsconfig));
  const added = projects
    .filter((p): p is { label: string; tsconfig: string } => p.tsconfig !== undefined)
    .filter((p) => !already.has(p.tsconfig))
    .filter((p) => !EXCLUDED_PREFIXES.some((prefix) => p.tsconfig.startsWith(prefix)))
    .filter((p) => {
      if (everyProject) return true;
      const own = [p.tsconfig, ...(OWN_FOLDERS[p.tsconfig] ?? [""])];
      return code.some((file) => own.some((f) => file.startsWith(f)));
    });
  return [...ALWAYS_CHECKED, ...added];
}

async function assertPackageJsonParses(
  root: string,
  fsImpl: WorkspaceFs = defaultWorkspaceFs
): Promise<void> {
  const path = join(root, "package.json");
  // A tree with no package.json declares no projects to add.
  if (await fsImpl.exists(path)) JSON.parse(await fsImpl.readFile(path));
}

export interface TypecheckFailure {
  /** Says whether the check found errors, timed out, or was killed. */
  label: string;
  /** The checker's own output, naming the files. */
  output: string;
}

/**
 * Run the targets, at most {@link TYPECHECK_CONCURRENCY} at once. Every target runs even after
 * one fails, so a single commit attempt reports every error. Failures come back in target order.
 */
export async function runTypecheckTargets(
  targets: TypecheckTarget[],
  checker: string,
  root: string,
  exec: typeof execAsync
): Promise<TypecheckFailure[]> {
  const failures: Array<TypecheckFailure | undefined> = [];
  let next = 0;

  const worker = async () => {
    for (let i = next++; i < targets.length; i = next++) {
      const { label, tsconfig } = targets[i] as TypecheckTarget;
      const project = tsconfig ? ` -p ${safeShellQuote(tsconfig)}` : "";
      const started = Date.now();
      try {
        await exec(`${checker} --noEmit${project}`, { cwd: root, timeout: TYPECHECK_TIMEOUT_MS });
        log.cli(`   ${label}: ok (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      } catch (error: unknown) {
        const err = error as { stdout?: string; stderr?: string; message?: string };
        // Include BOTH streams — tsgo's real type errors print to stdout, but a runner
        // crash (missing tsconfig, spawn failure) often puts the actionable diagnostic on
        // stderr instead (PR #2057 R1).
        const output =
          [err.stdout, err.stderr].filter((s) => s && s.trim().length > 0).join("\n") ||
          err.message ||
          String(error);
        // mt#3406: "type errors found" is a claim this catch cannot make — a child the
        // kernel killed lands here too. describeSubprocessFailure only relabels when the
        // process demonstrably did not finish.
        failures[i] = {
          label: describeSubprocessFailure(error, {
            step: `TypeScript type check (${label})`,
            timeoutMs: TYPECHECK_TIMEOUT_MS,
          }),
          output,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: TYPECHECK_CONCURRENCY }, worker));
  return failures.filter((f): f is TypecheckFailure => f !== undefined);
}
