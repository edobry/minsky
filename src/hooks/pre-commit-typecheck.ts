/**
 * Which TypeScript projects the commit hook checks, and how it runs them (mt#5876).
 *
 * - **Every commit** that reaches the step checks the root project and `src/cockpit/web`.
 * - **A commit that stages code** (TypeScript, JavaScript, JSON or `bun.lock`, deletions and
 *   renames included) also checks every other project in `listTypecheckProjects`, the list
 *   `validate.typecheck` uses and that comes from the `typecheck:*` scripts CI runs.
 *
 * The second rule is not split by folder because it cannot be: `tsconfig.scripts.json`,
 * `tsconfig.hooks.json` and `packages/domain` each reach most of the tree through imports, so
 * a change under `src/` or `packages/` can break any of them.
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
import type { SavedState } from "./pre-commit-typecheck-state";

/**
 * How many checkers run at once. Each takes about 2 GB and several cores. Measured on a
 * 16-core, 64 GB Mac over the six projects: one at a time 11.1 s, three 8.1 s, six 7.5 s.
 * Three keeps about half the peak memory of six for nearly the same time; in one run with
 * three other checkers looping, six at once took 279 s, far past the per-check timeout.
 */
export const TYPECHECK_CONCURRENCY = 3;

/**
 * Trees the hook leaves to CI: the services have their own checkers and installs, and `infra`
 * and `deploy` need their own install step. An exclusion list, so a new project is checked
 * unless someone says otherwise.
 */
const EXCLUDED_PREFIXES = ["services/", "infra/", "deploy/"];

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
  if (stagedFiles !== null && !stagedFiles.some(isTypecheckInput)) return [...ALWAYS_CHECKED];

  await assertPackageJsonParses(root, fsImpl);
  const { projects } = await listTypecheckProjects(root, fsImpl);
  const already = new Set(ALWAYS_CHECKED.map((t) => t.tsconfig));
  const added = projects
    .filter((p): p is { label: string; tsconfig: string } => p.tsconfig !== undefined)
    .filter((p) => !already.has(p.tsconfig))
    .filter((p) => !EXCLUDED_PREFIXES.some((prefix) => p.tsconfig.startsWith(prefix)));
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

/** Whether the checker was stopped, by the timeout or by a signal, before it gave an answer. */
function didNotFinish(error: unknown): boolean {
  const { killed, signal, code } = error as {
    killed?: boolean;
    signal?: string | null;
    code?: unknown;
  };
  return killed === true || Boolean(signal) || code === "ETIMEDOUT";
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
 *
 * With `state`, a pass may come from saved state (see ./pre-commit-typecheck-state.ts). A failure
 * never does: the project is checked again in full, and that answer is the one reported.
 */
export async function runTypecheckTargets(
  targets: TypecheckTarget[],
  checker: string,
  root: string,
  exec: typeof execAsync,
  state: SavedState | null = null
): Promise<TypecheckFailure[]> {
  const failures: Array<TypecheckFailure | undefined> = [];
  let next = 0;

  const worker = async () => {
    for (let i = next++; i < targets.length; i = next++) {
      const { label, tsconfig } = targets[i] as TypecheckTarget;
      const project = tsconfig ? ` -p ${safeShellQuote(tsconfig)}` : "";
      const started = Date.now();
      const check = (flags: string) =>
        exec(`${checker} --noEmit${flags}${project}`, {
          cwd: root,
          timeout: TYPECHECK_TIMEOUT_MS,
        });
      try {
        const attempt = await state?.prepare(tsconfig);
        if (attempt) {
          try {
            await check(attempt.flags);
            attempt.passed();
          } catch (error: unknown) {
            await attempt.failed();
            // A check that did not finish would not finish a second time either.
            if (didNotFinish(error)) throw error;
            await check("");
          }
        } else {
          await check("");
        }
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
  await state?.save();
  return failures.filter((f): f is TypecheckFailure => f !== undefined);
}
