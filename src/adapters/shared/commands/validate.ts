/**
 * Shared Validate Commands
 *
 * This module contains shared validation command implementations (lint, typecheck)
 * that can be registered in the shared command registry and exposed through
 * multiple interfaces (CLI, MCP).
 */

import { resolve } from "path";
import {
  LIST_INPUTS,
  splitTypecheckOutput,
  localTypecheckStore,
  runWithProof,
  type ProofStore,
  type RecordPass,
} from "../../../utils/typecheck-proof";
import { z } from "zod";
import { ProjectConfigReader } from "@minsky/domain/project/config-reader";
import { eslintCommand, lintProjectRoot } from "../../../utils/eslint-args";
import {
  sharedCommandRegistry,
  CommandCategory,
  defineCommand,
  type CommandDefinition,
  type CommandParameterMap,
} from "../command-registry";
import {
  listTypecheckProjects,
  type SkippedTypecheckProject,
  type TypecheckProjectList,
} from "../../../utils/typecheck-projects";
import {
  readPinnedTsgoVersion,
  resolveTsgoBinary,
  tsgoCheckArgs,
  type TsgoBinaryResolution,
} from "../../../utils/tsgo-binary";
import {
  realpathOfExistingPrefix,
  resolveWorkspaceInsideSession,
} from "./workspace-inside-session";
import {
  machineTypecheckPlaces,
  machineLintPlaces,
  runInLintPlace,
  type LintPlaceReport,
  type LintPlaces,
  VALIDATE_PLACE_WAIT_MS,
  takeMachineSlot,
  type MachinePlaces,
  type SlotClock,
} from "../../../utils/machine-slots";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { SessionProviderInterface } from "@minsky/domain/session";

export {
  discoverStandaloneTypecheckProjects,
  discoverTypecheckWorkspaces,
  type SkippedTypecheckProject,
  type StandaloneTypecheckProjects,
  type WorkspaceFs,
} from "../../../utils/typecheck-projects";

/**
 * What `workspace` means beside `task` / `sessionId`, said in every tool that takes both
 * (`validate.lint`, `validate.typecheck`, `compile`).
 */
export const WORKSPACE_BESIDE_SESSION_SENTENCE =
  "Beside `task` or `sessionId` it names a folder inside that session: a relative path is " +
  "taken from the session folder (`packages/domain` is `<session folder>/packages/domain`), " +
  "and a path that leads outside the session is refused. Without them a relative path is " +
  "taken from the server's own folder, the main checkout over MCP.";

// NOTE: `workspace` has NO defaultValue. If it defaulted to process.cwd(), the
// parameter layer would always populate `params.workspace` on every call, so
// resolveValidateWorkspace could not tell "no workspace given" (the whole session, or
// the cwd) from "this folder" (the cwd default is instead provided by
// resolveValidateWorkspace's own `cwd` fallback). See mt#2336.
const workspaceParam = {
  workspace: {
    schema: z.string(),
    description:
      "Workspace directory to run validation in. When omitted, the session folder of " +
      "`task`/`sessionId`, or without them the current working directory. " +
      `${WORKSPACE_BESIDE_SESSION_SENTENCE}`,
    required: false,
  },
};

const sessionParams = {
  task: {
    schema: z.string(),
    description: "Task ID whose session workspace should be validated (e.g. 'mt#123')",
    required: false,
  },
  sessionId: {
    schema: z.string(),
    description: "Session ID whose workspace should be validated",
    required: false,
  },
};

export const lintParams = {
  ...workspaceParam,
  ...sessionParams,
};

/**
 * Parameters for validate.typecheck.
 *
 * Unlike the shared `workspaceParam`, `workspace` here has NO default value so the
 * command can distinguish "no workspace given" (run the root tsconfig AND every
 * self-typechecking sub-workspace) from "explicit workspace given" (run only that
 * directory, backward-compatible single-workspace mode).
 */
export const typecheckParams = {
  workspace: {
    schema: z.string(),
    description:
      "Specific workspace directory to typecheck (uses that directory's tsconfig.json). " +
      "When omitted, typechecks the root tsconfig AND every workspace (packages/*, services/*) " +
      "that declares its own `typecheck` script, reporting per-workspace errors. " +
      `${WORKSPACE_BESIDE_SESSION_SENTENCE}`,
    required: false,
  },
  ...sessionParams,
};

/**
 * Result type for validate.lint command
 */
interface LintResult extends LintPlaceReport {
  success: boolean;
  errorCount: number;
  warningCount: number;
  fileCount: number;
  ruleBreakdown: Record<string, number>;
  status: "pass" | "fail";
  /** The directory that was actually validated — prevents silent main-repo checks. */
  validatedWorkspace: string;
  /** Runner exit code and stderr if the process failed or returned an invalid report. */
  diagnostic?: string;
}

/**
 * Result type for validate.typecheck command
 */
export interface TypecheckError {
  /** Workspace this error was reported in (e.g. "." for root, "services/reviewer"). */
  workspace: string;
  file: string;
  line: number;
  column: number;
  message: string;
  code: string;
}

/**
 * How long the checks of one `validate.typecheck` call wait for a place on this machine
 * (`utils/machine-slots`), counted once from the start of the call for all of its projects. After
 * it nobody waits: the projects that are left run without a place, and the result names them.
 *
 * The checks of this command have no time limit of their own, so waiting cannot be taken for a
 * check that timed out. The limit above the call is that of the MCP transport: the shim cuts a
 * call after 1920 s of silence (`REQUEST_TIMEOUT_MS`, `src/mcp/shim/client.ts`), and the client's
 * own limit is longer. 300 s of waiting leave 1620 s for the checks, which take about one to five
 * minutes together on a busy machine.
 */
export { VALIDATE_PLACE_WAIT_MS };

/** One project to check: the name its result goes by, and the check itself. */
export interface PlacedCheck {
  label: string;
  tsconfig?: string;
  check: (record?: RecordPass) => Promise<TypecheckError[]>;
}

/**
 * Runs the checks one after the other. Each checker process takes one of the machine's places, as
 * in the commit hook, and gives it back when it ends.
 *
 * @param machine `places` undefined: nothing is limited, as on CI.
 */
export async function runChecksInPlaces(
  checks: PlacedCheck[],
  machine: {
    places?: MachinePlaces;
    waitMs?: number;
    clock?: SlotClock;
    proof?: { store: ProofStore; root: string; checker: string; env: TypecheckRuntime["env"] };
  }
): Promise<Pick<TypecheckResult, "errors" | "waitedForPlaceMs" | "ranWithoutPlace">> {
  const { places, clock } = machine;
  const waitUntil =
    (clock ? clock.now() : performance.now()) + (machine.waitMs ?? VALIDATE_PLACE_WAIT_MS);
  const errors: TypecheckError[] = [];
  const ranWithoutPlace: string[] = [];
  let waitedForPlaceMs = 0;
  for (const { label, tsconfig, check } of checks) {
    const run = async (record?: RecordPass) => {
      const hold = places ? await takeMachineSlot({ ...places, waitUntil, clock }) : undefined;
      waitedForPlaceMs += Math.round(hold?.waitedMs ?? 0);
      try {
        if (hold?.without === "wait-limit" || hold?.without === "no-folder") {
          ranWithoutPlace.push(label);
        }
        errors.push(...(await check(record)));
      } finally {
        hold?.release();
      }
    };
    if (machine.proof) {
      const { root, checker, env, store } = machine.proof;
      const args = tsgoCheckArgs(checker, tsconfig, env);
      const onWait = (ms: number) => {
        waitedForPlaceMs += Math.round(ms);
      };
      await runWithProof(
        store,
        { root, checker, args, waitUntil, onWait, caller: "validation" },
        run
      );
    } else {
      await run();
    }
  }
  return { errors, waitedForPlaceMs, ranWithoutPlace };
}

export interface TypecheckResult {
  success: boolean;
  errorCount: number;
  errors: TypecheckError[];
  status: "pass" | "fail";
  /**
   * Every project that was typechecked. Entries are either a workspace LABEL (`.`,
   * `services/reviewer`, `src/cockpit/web`) or, for a standalone root-level project, its
   * tsconfig PATH (`tsconfig.hooks.json` — mt#3183). The two forms are deliberately mixed
   * because the underlying things differ: a workspace is a directory with its own
   * `tsconfig.json`, a standalone project IS a tsconfig file. Each entry is what a reader
   * would pass to reproduce that specific check, and each error's `workspace` field carries
   * the matching value, so the two are always joinable.
   */
  workspaces: string[];
  /** Milliseconds spent waiting for identical checks and for machine places, summed over projects. */
  waitedForPlaceMs: number;
  /** Projects checked despite a wait timeout or an unavailable machine folder. */
  ranWithoutPlace: string[];
  /** The base directory that was actually validated — prevents silent main-repo checks. */
  validatedWorkspace: string;
  /**
   * The checker version that ACTUALLY ran (mt#3657), or null when the checker could not be
   * resolved or would not report one.
   *
   * Recorded because for three months it was not what this repo pinned, and nothing in any
   * result said so: `bunx @typescript/native-preview` fetched `@latest` while `package.json`
   * declared a version three months older. An anomaly can now be attributed to a compiler
   * rather than re-litigated as a code problem.
   */
  checkerVersion: string | null;
  /**
   * What `package.json` DECLARES the checker version should be. Reported beside
   * `checkerVersion` so the two can be compared without reading the manifest — if they ever
   * diverge again, the result itself says so.
   */
  pinnedCheckerVersion: string | null;
  /**
   * Projects that were DISCOVERED but deliberately not run, each with why (mt#3895).
   *
   * Reported rather than dropped on purpose: skipping silently would trade a noisy false
   * positive for a quiet false negative, and a reader who trusts `workspaces` as "everything
   * that was checked" would be wrong with nothing in the result to say so. Empty in the
   * normal case.
   */
  skippedProjects: SkippedTypecheckProject[];
}

/**
 * ESLint JSON output file result shape (partial)
 */
const lintReport = z.array(
  z
    .object({
      filePath: z.string().trim().min(1),
      messages: z.array(
        z.object({
          ruleId: z.string().min(1).nullable(),
          severity: z.union([z.literal(1), z.literal(2)]),
          message: z.string().trim().min(1),
        })
      ),
      errorCount: z.number().int().nonnegative(),
      warningCount: z.number().int().nonnegative(),
    })
    .refine(
      (file) =>
        file.errorCount + file.warningCount === file.messages.length &&
        file.errorCount === file.messages.filter((message) => message.severity === 2).length
    )
);

/**
 * Resolve the workspace directory to validate against.
 *
 *   - `task` / `sessionId` alone: that session's folder, via the injected `resolveSessionDir`.
 *   - `task` / `sessionId` with `workspace`: the folder `workspace` names INSIDE that session.
 *     A relative path is taken from the session folder; a path that leads outside the session
 *     is refused (`resolveWorkspaceInsideSession`). It is never taken from `cwd`: a caller who
 *     names a session must not get a result for the main checkout.
 *   - `workspace` alone: returned as given.
 *   - none of them: `cwd`.
 *
 * The only I/O is behind the two injected callbacks, so this can be unit-tested without a real
 * container or filesystem.
 *
 * @param params           - The `workspace`, `task`, and `sessionId` fields from command params.
 * @param resolveSessionDir - Async callback that returns the session workdir given a task/sessionId.
 *                            Called whenever task/sessionId was supplied.
 * @param cwd               - Fallback directory when no routing field is given. Defaults to
 *                            `process.cwd()`; injectable so the fallback is unit-testable without
 *                            referencing the real cwd.
 * @param realpath          - Follows links, for the inside-the-session comparison. Called only
 *                            for `workspace` beside task/sessionId.
 */
export async function resolveValidateWorkspace(
  params: { workspace?: string; task?: string; sessionId?: string },
  resolveSessionDir: (q: { task?: string; sessionId?: string }) => Promise<string>,
  cwd: string = process.cwd(),
  realpath: (path: string) => string = realpathOfExistingPrefix
): Promise<string> {
  const workspace =
    params.workspace !== undefined && params.workspace !== "" ? params.workspace : undefined;
  if (params.task !== undefined || params.sessionId !== undefined) {
    const session = { task: params.task, sessionId: params.sessionId };
    const sessionDir = await resolveSessionDir(session);
    return workspace === undefined
      ? sessionDir
      : resolveWorkspaceInsideSession(sessionDir, workspace, session, realpath);
  }
  return workspace ?? cwd;
}

/**
 * The version string `tsgo --version` reports, e.g. `7.0.0-dev.20260419.1`.
 *
 * Null when the checker cannot be asked (spawn failure, unexpected output). A missing version
 * never fails the run: it degrades the ATTRIBUTION of a future anomaly, not the typecheck.
 */
export function parseTsgoVersionOutput(output: string): string | null {
  const match = /Version\s+(\S+)/i.exec(output);
  return match?.[1] ?? null;
}

/** {@link parseTsgoVersionOutput} against a real checker binary. */
async function readTsgoVersion(binaryPath: string): Promise<string | null> {
  try {
    const proc = Bun.spawn([binaryPath, "--version"], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    return parseTsgoVersionOutput(stdout) ?? parseTsgoVersionOutput(stderr);
  } catch {
    return null;
  }
}

interface TypecheckRuntime {
  env: Record<string, string | undefined>;
  spawn: (
    argv: string[],
    options: {
      cwd: string;
      stdout: "pipe";
      stderr: "pipe";
      env?: Record<string, string | undefined>;
    }
  ) => Pick<
    Bun.Subprocess<"ignore", "pipe", "pipe">,
    "stdout" | "stderr" | "exited" | "signalCode"
  >;
}

/**
 * Run `tsgo --noEmit` for one target and parse its errors.
 *
 * @param cwd            Directory to spawn the checker in.
 * @param workspaceLabel Label attributed to every error produced (e.g. "." or "services/reviewer").
 * @param binaryPath     The checker binary, resolved ONCE by the caller (mt#3657). Passing it in
 *                       rather than resolving per target is what makes every project in a run use
 *                       the same compiler — the property the `bunx` path could not offer, since
 *                       each invocation re-resolved `@latest` independently.
 * @param projectPath    Optional `-p <tsconfig>` path (relative to `cwd`). When omitted, the
 *                       checker uses `cwd`'s own `tsconfig.json`.
 */
async function runTypecheckTarget(
  cwd: string,
  workspaceLabel: string,
  binaryPath: string,
  projectPath?: string,
  runtime: TypecheckRuntime = {
    env: process.env,
    spawn: (argv, options) => Bun.spawn(argv, options),
  },
  record?: RecordPass
): Promise<TypecheckError[]> {
  const flags = tsgoCheckArgs(binaryPath, projectPath, runtime.env);
  // Admission can wait. Revalidate here, after the wait and with no async
  // gap before spawn. On a change use the original command and never save it.
  if (record && !record.eligible(flags)) record = undefined;
  const args = [binaryPath, ...flags];
  if (record) args.push(...LIST_INPUTS);
  // Supply the verified env-shebang interpreter directly. This fixes which
  // executable runs without changing the environment of any child process.
  if (record?.interpreter) args.unshift(record.interpreter);

  const proc = runtime.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  // Read both streams concurrently to avoid pipe-buffer deadlock, then await the exit code.
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  const diagnostics = record ? splitTypecheckOutput(stdout).diagnostics : stdout;

  // Parse tsgo output lines matching: file(line,col): error TSxxxx: message
  const errorPattern = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/;
  const errors: TypecheckError[] = [];

  for (const line of diagnostics.split("\n")) {
    const match = errorPattern.exec(line.trim());
    if (match) {
      errors.push({
        workspace: workspaceLabel,
        file: match[1] as string,
        line: parseInt(match[2] as string, 10),
        column: parseInt(match[3] as string, 10),
        code: match[4] as string,
        message: match[5] as string,
      });
    }
  }

  // A non-zero exit with NO parseable type errors means the checker itself failed to run
  // (missing package, config error, spawn failure) — never silently report this as a pass.
  // Surface a synthetic error carrying the exit code and a tail of stderr/stdout for diagnosis.
  // (When type errors WERE parsed, tsgo's non-zero exit is the normal "found errors" path.)
  if ((exitCode !== 0 || proc.signalCode) && errors.length === 0) {
    const diagnostic = (stderr.trim() || diagnostics.trim() || "no output").slice(0, 2000);
    // Name the SIGNAL when there is one (mt#3657). A killed checker and a checker that
    // exited with a config error are both "the check did not run", but only the first is
    // worth retrying, and reading `code null` left that undiagnosable — the mt#1383 →
    // mt#3546 → mt#3657 chain spent three months on "likely OOM" partly for want of this.
    const cause = proc.signalCode
      ? `was killed by ${proc.signalCode}`
      : `exited with code ${exitCode}`;
    errors.push({
      workspace: workspaceLabel,
      file: projectPath ?? cwd,
      line: 0,
      column: 0,
      code: "TSGO_RUNNER",
      message:
        `The type checker did not run: it ${cause} and produced no parseable errors. ` +
        `This is a TOOL failure — it says nothing about whether the code has type errors. ` +
        `Diagnostic: ${diagnostic}`,
    });
  }

  if (!errors.length) record?.save({ stdout, stderr });
  return errors;
}

/**
 * Build a session-directory resolver from the DI container's sessionDeps.
 *
 * Returns a function matching the `resolveValidateWorkspace` callback signature.
 * Throws with a clear message if the container or sessionDeps is missing when
 * a task/sessionId was explicitly requested.
 *
 * Uses `resolveSessionContextWithFeedback` + `getSessionWorkdir` — the same
 * pattern used by sibling session-aware commands.
 */
export function buildSessionDirResolver(
  container: AppContainerInterface | undefined
): (q: { task?: string; sessionId?: string }) => Promise<string> {
  return async (q: { task?: string; sessionId?: string }): Promise<string> => {
    if (!container?.has("sessionDeps")) {
      // Name the param the caller supplied so the message is actionable. We deliberately
      // do NOT fall back to cwd here: silently validating main is exactly the footgun this
      // task fixes — a caller who asked for session routing must get an error, not main.
      const provided = q.task
        ? `task='${q.task}'`
        : q.sessionId
          ? `sessionId='${q.sessionId}'`
          : "task/sessionId";
      throw new Error(
        // "this command", not "this validate command": `compile` shares this
        // resolver since mt#4394 (PR #3736 R1).
        `Cannot resolve session workspace for ${provided}: this command was registered ` +
          `without a DI container providing 'sessionDeps' (e.g. a CLI/bootstrap context that did not ` +
          `call container.initialize()). Pass an explicit 'workspace' directory instead, or invoke ` +
          `from a context where the container is initialized.`
      );
    }
    const { resolveSessionContextWithFeedback } = await import(
      "@minsky/domain/session/session-context-resolver"
    );
    const deps = container.get("sessionDeps") as {
      sessionProvider: SessionProviderInterface;
    };
    const resolved = await resolveSessionContextWithFeedback({
      sessionId: q.sessionId,
      task: q.task,
      sessionProvider: deps.sessionProvider,
      allowAutoDetection: false,
    });
    return deps.sessionProvider.getSessionWorkdir(resolved.sessionId);
  };
}

/** What one `eslint` run gave back. */
export interface EslintRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run `eslint . --format json` in `cwd`. */
async function runEslint(cwd: string): Promise<EslintRun> {
  const jsonCommand = await new ProjectConfigReader(lintProjectRoot(cwd)).getLintJsonCommand();
  const proc = Bun.spawn(eslintCommand(cwd, { jsonCommand }), {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  // Read both streams concurrently to avoid pipe-buffer deadlock, then await exit.
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

/**
 * What the two commands reach outside themselves: the folder they fall back to, the
 * filesystem, and the processes they start. Injectable so a test can run both commands and
 * read back WHERE each would have run its checker, without starting one (ADR-026: real
 * defaults in {@link liveValidateCommandDeps}, a test hands in its own).
 */
export interface ValidateCommandDeps {
  /** The fallback directory when no routing field is given. */
  cwd: () => string;
  /** Follows links, to tell whether a `workspace` beside a session lies inside it. */
  realpath: (path: string) => string;
  runEslint: (cwd: string) => Promise<EslintRun>;
  resolveTsgoBinary: (root: string) => TsgoBinaryResolution;
  readTsgoVersion: (binaryPath: string) => Promise<string | null>;
  readPinnedTsgoVersion: (root: string) => string | null;
  listTypecheckProjects: (root: string) => Promise<TypecheckProjectList>;
  runTypecheckTarget: typeof runTypecheckTarget;
  typecheckStore?: typeof localTypecheckStore;
  /** Independent pools for lint and type checks. Undefined disables admission. */
  lintPlaces: () => LintPlaces;
  lintClock?: SlotClock;
  machinePlaces: () => MachinePlaces | undefined;
}

export const liveValidateCommandDeps: ValidateCommandDeps = {
  cwd: () => process.cwd(),
  realpath: (path) => realpathOfExistingPrefix(path),
  runEslint,
  resolveTsgoBinary,
  readTsgoVersion,
  readPinnedTsgoVersion,
  listTypecheckProjects: (root) => listTypecheckProjects(root),
  runTypecheckTarget,
  typecheckStore: localTypecheckStore,
  lintPlaces: machineLintPlaces,
  machinePlaces: () => machineTypecheckPlaces(),
};

/** Where the commands are registered: the shared registry, or a test's own. */
export interface ValidateCommandRegistry {
  registerCommand: <T extends CommandParameterMap, R>(commandDef: CommandDefinition<T, R>) => void;
}

/**
 * Register the validate commands in the shared command registry.
 *
 * @param container Optional DI container — when provided, the `task` and `sessionId`
 *   parameters resolve to the session workspace via `resolveSessionContextWithFeedback`
 *   + `SessionProviderInterface.getSessionWorkdir` (see `buildSessionDirResolver`).
 *   Mirrors the pattern used by `registerPrWatchCommands` and `registerProvenanceCommands`.
 * @param deps See {@link ValidateCommandDeps}.
 * @param registry See {@link ValidateCommandRegistry}.
 */
export function registerValidateCommands(
  container?: AppContainerInterface,
  deps: ValidateCommandDeps = liveValidateCommandDeps,
  registry: ValidateCommandRegistry = sharedCommandRegistry
): void {
  const resolveSessionDir = buildSessionDirResolver(container);

  // Register validate.lint command
  registry.registerCommand(
    defineCommand({
      id: "validate.lint",
      category: CommandCategory.TOOLS,
      name: "lint",
      description: "Run ESLint and return structured results",
      parameters: lintParams,
      execute: async (params): Promise<LintResult> => {
        const workspacePath = await resolveValidateWorkspace(
          {
            workspace: params.workspace as string | undefined,
            task: params.task as string | undefined,
            sessionId: params.sessionId as string | undefined,
          },
          resolveSessionDir,
          deps.cwd(),
          deps.realpath
        );

        const { result, ...admission } = await runInLintPlace(
          deps.lintPlaces(),
          () => deps.runEslint(workspacePath),
          deps.lintClock
        );
        const { stdout: output, stderr, exitCode } = result;

        let fileResults: z.infer<typeof lintReport> = [];
        let failure: string | undefined;
        try {
          fileResults = lintReport.parse(JSON.parse(output));
        } catch {
          failure = "produced invalid ESLint JSON";
        }

        let totalErrors = 0;
        let totalWarnings = 0;
        const ruleBreakdown: Record<string, number> = {};
        for (const fileResult of fileResults) {
          totalErrors += fileResult.errorCount;
          totalWarnings += fileResult.warningCount;
          for (const msg of fileResult.messages) {
            if (msg.ruleId) {
              ruleBreakdown[msg.ruleId] = (ruleBreakdown[msg.ruleId] ?? 0) + 1;
            }
          }
        }

        // A runner can fail after emitting a report. Only exit 1 with actual errors
        // is the ordinary ESLint findings path for this invocation.
        if (exitCode !== 0 && !(exitCode === 1 && totalErrors > 0)) {
          failure ??= "failed while producing the report";
        }
        const success = !failure && totalErrors === 0;
        // ESLint JSON may contain the entire source of a file with findings.
        const detail = (stderr.trim() || "no stderr").slice(0, 2000);
        return {
          ...admission,
          success,
          errorCount: failure && !totalErrors ? 1 : totalErrors,
          warningCount: totalWarnings,
          fileCount: fileResults.length,
          ruleBreakdown,
          status: success ? "pass" : "fail",
          ...(failure && {
            diagnostic: `ESLINT_RUNNER: eslint exited with code ${exitCode} and ${failure}: ${detail}`,
          }),
          validatedWorkspace: workspacePath,
        };
      },
    })
  );

  // Register validate.typecheck command
  registry.registerCommand(
    defineCommand({
      id: "validate.typecheck",
      category: CommandCategory.TOOLS,
      name: "typecheck",
      description:
        "Run TypeScript type checker and return structured results. By default covers the root " +
        "tsconfig, every self-typechecking sub-workspace (e.g. services/reviewer), " +
        "src/cockpit/web (the cockpit frontend's own project, mt#2424), AND every standalone " +
        "tsconfig project the root package.json typechecks via a `typecheck:*` script " +
        "(tsconfig.hooks.json, tsconfig.scripts.json — mt#3183), so a clean result means the " +
        "same set CI checks. Pass `workspace` to " +
        "typecheck a single directory only (error `file` paths are then relative to THAT " +
        "workspace, not the overall root — multi-workspace mode's `file` paths are " +
        "root-relative). Pass `task` or `sessionId` to run against a session workspace; " +
        "`workspace` beside them is a directory inside that session, and one outside it is " +
        "refused.",
      parameters: typecheckParams,
      execute: async (params): Promise<TypecheckResult> => {
        const explicitWorkspace = params.workspace as string | undefined;
        const task = params.task as string | undefined;
        const sessionId = params.sessionId as string | undefined;

        // Resolve the base directory for this run.
        // - explicit `workspace` → single-workspace mode (backward compat); beside
        //   task / sessionId it is a directory INSIDE that session, already absolute
        // - task / sessionId   → session workdir (multi-workspace mode, base = session dir)
        // - neither            → the cwd (multi-workspace mode, base = main repo)
        //
        // `resolve(...)` normalizes to an ABSOLUTE path unconditionally: a no-op when the
        // value is already absolute (an explicit `workspace` from `session_dir`, a session
        // workdir from `resolveSessionDir`, or a directory inside one), and resolves against
        // the cwd when it's relative (an explicit `workspace` like "services/reviewer" with
        // NO session, or the cwd fallback itself). Without this, a RELATIVE explicit
        // `workspace` flowed unresolved into the single-workspace branch below and got joined
        // against itself a second time, producing a nonexistent nested path and a synthetic
        // TSGO_RUNNER crash instead of a real typecheck result (reviewer finding, PR #2057
        // R1; also independently found and filed as mt#2930 before the review landed).
        const cwd = deps.cwd();
        const rootDir = resolve(
          cwd,
          await resolveValidateWorkspace(
            { workspace: explicitWorkspace, task, sessionId },
            resolveSessionDir,
            cwd,
            deps.realpath
          )
        );

        // Resolve the checker ONCE for the whole run (mt#3657). Every target below shares
        // this binary, so a multi-project run can no longer typecheck project A with one
        // compiler and project B with another — which is what `bunx @latest` per target
        // allowed, and what produced a 4260-error `lib` explosion in one project beside
        // clean results in the rest.
        const resolution = deps.resolveTsgoBinary(rootDir);
        if (resolution.kind === "missing") {
          return {
            success: false,
            errorCount: 1,
            errors: [
              {
                workspace: ".",
                file: resolution.searchedPaths[0] ?? rootDir,
                line: 0,
                column: 0,
                code: "TSGO_MISSING",
                message: resolution.message,
              },
            ],
            status: "fail",
            workspaces: [],
            waitedForPlaceMs: 0,
            ranWithoutPlace: [],
            skippedProjects: [],
            validatedWorkspace: rootDir,
            checkerVersion: null,
            pinnedCheckerVersion: deps.readPinnedTsgoVersion(rootDir),
          };
        }
        const binaryPath = resolution.binaryPath;
        // The pin is read from the directory that actually PROVIDED the binary, not from the
        // target — a workspace like `services/reviewer` declares no checker of its own and
        // uses the hoisted root install, so reading its package.json would report "no pin"
        // for a checker that is very much pinned.
        const installRoot = resolution.installRoot;

        const checks: PlacedCheck[] = [];
        const skippedProjects: SkippedTypecheckProject[] = [];

        if (explicitWorkspace) {
          // Single-workspace mode (backward compatible). `rootDir` (now guaranteed
          // absolute, see above) already IS the target workspace directory itself — no
          // `-p` needed, tsgo picks up that directory's own tsconfig.json, mirroring the
          // multi-workspace branch's root target (`runTypecheckTarget(rootDir, ".", binaryPath)`)
          // below.
          checks.push({
            label: explicitWorkspace,
            check: (record) =>
              deps.runTypecheckTarget(
                rootDir,
                explicitWorkspace,
                binaryPath,
                undefined,
                undefined,
                record
              ),
          });
        } else {
          // Multi-workspace mode: every project the repo declares (see
          // `listTypecheckProjects`). When task/sessionId was given, rootDir is the session
          // workspace; otherwise it is process.cwd() (the main repo).
          const list = await deps.listTypecheckProjects(rootDir);
          skippedProjects.push(...list.skipped);
          for (const project of list.projects) {
            checks.push({
              label: project.label,
              tsconfig: project.tsconfig,
              check: (record) =>
                deps.runTypecheckTarget(
                  rootDir,
                  project.label,
                  binaryPath,
                  project.tsconfig,
                  undefined,
                  record
                ),
            });
          }
        }

        const store = deps.typecheckStore?.(rootDir, binaryPath);
        const { errors, waitedForPlaceMs, ranWithoutPlace } = await runChecksInPlaces(checks, {
          places: deps.machinePlaces(),
          proof: store && { root: rootDir, checker: binaryPath, env: process.env, store },
        });
        const status: "pass" | "fail" = errors.length === 0 ? "pass" : "fail";

        return {
          success: errors.length === 0,
          errorCount: errors.length,
          errors,
          status,
          workspaces: checks.map(({ label }) => label),
          waitedForPlaceMs,
          ranWithoutPlace,
          skippedProjects,
          validatedWorkspace: rootDir,
          checkerVersion: await deps.readTsgoVersion(binaryPath),
          pinnedCheckerVersion: deps.readPinnedTsgoVersion(installRoot),
        };
      },
    })
  );
}
