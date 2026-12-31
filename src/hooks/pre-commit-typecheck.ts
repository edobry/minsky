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
import { localTypecheckStore, runWithProof, type ProofStore } from "../utils/typecheck-proof";
import { safeShellQuote, type execAsync } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import {
  ALWAYS_CHECKED,
  type TypecheckTarget,
  defaultWorkspaceFs,
  listTypecheckProjects,
  type WorkspaceFs,
} from "../utils/typecheck-projects";
import {
  describeSlotWait,
  takeMachineSlot,
  type MachinePlaces,
  type SlotClock,
} from "../utils/machine-slots";
import { tsgoCheckArgs } from "../utils/tsgo-binary";
import { describeSubprocessFailure, TYPECHECK_TIMEOUT_MS } from "./pre-commit-subprocess-failure";

/**
 * How many checkers run at once. Each takes about 2 GB and several cores; six at once on a busy
 * 16-core Mac once took 279 s, far past the per-check timeout.
 */
export const TYPECHECK_CONCURRENCY = 3;
export type { TypecheckTarget };

/**
 * How long the checks of one commit wait for a place on this machine (`../utils/machine-slots`),
 * counted once from the start of the step for all of them together. After it nobody waits: a
 * check without a place runs anyway and says so.
 *
 * The limits above this step, and why the wait fits:
 *
 * - **Each check:** `TYPECHECK_TIMEOUT_MS`, 60 s. It starts with the check, after the wait, so
 *   waiting is never reported as a check that timed out.
 * - **This step:** after 120 s nobody waits, and what is left then is at most seven targets (two
 *   on every commit, five with folders of their own) for three lanes of at most 60 s each, which
 *   is three rounds. So the step ends within 120 + 3 x 60 = 300 s, where it was 180 s without the
 *   wait. `worstCaseStepMs` computes this from the lists themselves, and a test fails when a new
 *   project moves it, so that this paragraph and the next are read again.
 * - **The commit phase of `session_commit`:** `DEFAULT_COMMIT_PHASE_TIMEOUT_MS`
 *   (`packages/domain/src/session/session-commands.ts`) was 10 minutes and is 12: raised by
 *   exactly this wait. The 10 minutes were set against a sum of every step's own bound of 6 to 7
 *   minutes, in which these checks counted for two rounds. They can now take three, one minute
 *   more: 9 to 10 minutes with the wait, inside the 12. A test holds the numbers together.
 * - **The MCP call around it:** the shim cuts a call after 1920 s of silence
 *   (`REQUEST_TIMEOUT_MS`, `src/mcp/shim/client.ts`), and the client's own limit is longer. 12
 *   minutes for the commit phase and 15 for the push phase are below it.
 * - **The hook runner** (`.husky/pre-commit` starting `bun`) and a `git commit` typed at a
 *   terminal have no limit.
 */
export const TYPECHECK_PLACE_WAIT_MS = 120_000;

/**
 * The longest this step can take: the wait for a place, then every target a commit can have, in
 * rounds of {@link TYPECHECK_CONCURRENCY}, each check running into its own timeout.
 */
export function worstCaseStepMs(): number {
  const targets = ALWAYS_CHECKED.length + Object.keys(OWN_FOLDERS).length;
  const rounds = Math.ceil(targets / TYPECHECK_CONCURRENCY);
  return TYPECHECK_PLACE_WAIT_MS + rounds * TYPECHECK_TIMEOUT_MS;
}

/** The places of this machine that the checks of a commit share with every other workspace. */
export interface TypecheckPlaces {
  places: MachinePlaces;
  /** Defaults to {@link TYPECHECK_PLACE_WAIT_MS}. */
  waitMs?: number;
  clock?: SlotClock;
  /** Where a line about waiting goes. Defaults to the hook's own output. */
  report?: (line: string) => void;
}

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
    "drizzle.pg.config.ts",
  ],
  "tsconfig.hooks.json": [".minsky/hooks/", ".minsky/skills/", ".minsky/agents/"],
  "tsconfig.evals.json": ["evals/parity/", "evals/agent/"],
  "packages/domain/tsconfig.json": ["packages/domain/"],
  "packages/shared/tsconfig.json": ["packages/shared/"],
};

/** Every project extends the root tsconfig, and gets its dependencies from the root lockfile. */
const SHARED_INPUTS = new Set(["tsconfig.json", "bun.lock"]);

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
 *
 * @param machine The places of the whole machine. Each checker process takes one, not each
 *                commit. Without it only the limit of this commit holds, as on CI.
 */
export async function runTypecheckTargets(
  targets: TypecheckTarget[],
  checker: string,
  root: string,
  exec: typeof execAsync,
  machine?: TypecheckPlaces,
  env: Record<string, string | undefined> = process.env,
  store: ProofStore | undefined = localTypecheckStore(root, checker, env)
): Promise<TypecheckFailure[]> {
  const failures: Array<TypecheckFailure | undefined> = [];
  let next = 0;
  const now = () => (machine?.clock ? machine.clock.now() : performance.now());
  const waitUntil = now() + (machine?.waitMs ?? TYPECHECK_PLACE_WAIT_MS);
  const report = machine?.report ?? ((line: string) => log.cli(line));

  const worker = async () => {
    for (let i = next++; i < targets.length; i = next++) {
      const { label, tsconfig } = targets[i] as TypecheckTarget;
      const args = tsgoCheckArgs(checker, tsconfig, env);
      let proofWait = 0;
      const onWait = (ms: number) => {
        proofWait = ms;
      };
      await runWithProof(
        store,
        { checker, root, args, waitUntil, onWait, caller: "commit" },
        async () => {
          const commandArgs = tsgoCheckArgs(checker, tsconfig && safeShellQuote(tsconfig), env);
          const command = `${safeShellQuote(checker)} ${commandArgs.join(" ")}`;
          const hold = machine
            ? await takeMachineSlot({ ...machine.places, waitUntil, clock: machine.clock })
            : undefined;
          try {
            const waited =
              hold && describeSlotWait({ ...hold, waitedMs: hold.waitedMs + proofWait });
            if (waited) {
              report(`   ${label}: ${waited}`);
              proofWait = 0;
            }
            // The time limit of the check starts here, after the wait.
            const started = now();
            try {
              await exec(command, { cwd: root, timeout: TYPECHECK_TIMEOUT_MS });
              log.cli(`   ${label}: ok (${((now() - started) / 1000).toFixed(1)}s)`);
            } catch (error: unknown) {
              const err = error as { stdout?: string; stderr?: string; message?: string };
              const { stdout, message } = err;
              // Include BOTH streams — tsgo's real type errors print to stdout, but a runner
              // crash (missing tsconfig, spawn failure) often puts the actionable diagnostic on
              // stderr instead (PR #2057 R1).
              const output =
                [stdout, err.stderr].filter((s) => s && s.trim().length > 0).join("\n") ||
                message ||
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
          } finally {
            hold?.release();
          }
        }
      );
      if (proofWait >= 1000) {
        report(`   ${label}: waited ${(proofWait / 1000).toFixed(1)}s for an identical check`);
      }
    }
  };

  await Promise.all(Array.from({ length: TYPECHECK_CONCURRENCY }, worker));
  return failures.filter((f): f is TypecheckFailure => f !== undefined);
}
