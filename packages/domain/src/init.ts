import * as path from "path";
import { z } from "zod";
import { enumSchemas } from "./configuration/schemas/base";
import { createDirectoryIfNotExists, createFileIfNotExists } from "./init/file-system";
import type { FsLike } from "./interfaces/fs-like";
import { createRealFs } from "./interfaces/real-fs";
import { getMinskyConfigContentYaml } from "./init/config-content";
import {
  ensurePathIgnored,
  LOCAL_CONFIG_GITIGNORE_ENTRY,
  type ListTrackedFiles,
} from "./init/gitignore";
import {
  declaredTargetsForInit,
  declaredTargetsInConfigText,
  recordGeneratedOutputs,
  REGENERATE_COMMAND,
  type CompileFailure,
  type FileOwnershipReport,
} from "./init/generated-outputs";
import { readOriginRemote } from "./init/git-remote";
import { isGitHubRemoteUrl } from "./session/repository-backend-detection";
import { mergeProjectConfigYaml, UnmergeableConfigError } from "./init/config-merge";
import {
  describeScaffoldResult,
  scaffoldRulesFromCorpus,
  type DeclinableRule,
} from "./init/rule-corpus-scaffold";
import { readRuleSelectionConfig } from "./rules/selection-resolution";
import {
  describeSkillScaffoldResult,
  readSkillSelectionConfig,
  scaffoldSkillsFromCorpus,
  SKILL_SOURCE_DIR,
} from "./init/skill-corpus-scaffold";
import type { LocalDaemonEnsureOutcome } from "./setup";
import { RULE_FORMAT_OUTPUT_DIR, RULE_SOURCE_DIR } from "./rules/types";
import { runMinskyCompile } from "./compile/compile";
import { isMinskySourceCheckout } from "./compile/run-checkout-compile";
import { declaredCompileTargets, readProjectConfig } from "./compile/declared-targets";
import { readShortTextSetting, shortTextSetting } from "./compile/short-text";
import {
  claudeMdIsOurs,
  MONOLITHIC_TARGET_OUTPUTS,
  readMonolithicOwnership,
} from "./compile/monolithic-ownership";
/**
 * The per-target rule accounting {@link initializeProject} consumes (mt#4770).
 *
 * Declared here rather than as a `Pick<>` of the compile service's result so
 * this seam — and the tests that stub it — do not have to know the compile
 * service's typing (PR #3489 R1). The tie to the real pipeline is still
 * enforced by the compiler: the default `compileForHarness` below returns
 * `runMinskyCompile`'s result directly, so if `MinskyCompileServiceResult`
 * ever stops carrying these two fields, that assignment fails typecheck.
 */
export interface HarnessCompileAccounting {
  definitionsIncluded: string[];
  definitionsSkipped: string[];
  /** The files the compile wrote. Optional so every existing stub keeps compiling. */
  filesWritten?: string[];
  /**
   * Monolithic outputs the compile refused to write because they are the
   * user's own file (mt#4986 SC2).
   *
   * Optional so every existing stub keeps compiling; absent and empty mean the
   * same thing. The same compiler tie described above applies — the default
   * `compileForHarness` returns `runMinskyCompile`'s result directly.
   */
  skippedForeignOutputs?: { path: string; reason: string }[];
  /**
   * The sources the compile could not read (mt#6318). One of kind `rule` means the rule
   * targets wrote no file. Optional for the same reason as the field above.
   */
  skippedSources?: SkippedSource[];
}
import type { SkippedSource } from "./compile/types";
import { unreadableRuleSources } from "./compile/targets/rule-loader";
import {
  resolveRepositoryFromGitRemote,
  type ResolvedRepositoryConfig,
} from "./session/repository-backend-detection";
import { performSetup } from "./setup";
import { provisionObservabilityHooks } from "./setup/hook-provisioning";
import {
  HARNESS_SOURCES,
  MANAGED_CLIENTS,
  type HarnessSource,
  type ManagedClient,
} from "./runtime/harness-detection";
import { log } from "./utils/logger";

export type { ResolvedRepositoryConfig } from "./session/repository-backend-detection";

/**
 * Detects the repository backend configuration from the git remote URL at the given path.
 * Convenience wrapper around resolveRepositoryFromGitRemote for use in init commands.
 */
export function detectRepositoryBackend(repoPath: string): ResolvedRepositoryConfig {
  return resolveRepositoryFromGitRemote(repoPath);
}

// Re-export content helpers for consumers that may reference them
export { getMinskyConfigContentYaml } from "./init/config-content";
// mt#4974 SC6: `getMinskyRuleContent` / `getRulesIndexContent` /
// `generateRulesWithTemplateSystem` are gone with the template system. The
// corpus scaffold replaces them; its result type is what callers now inspect.
export {
  describeScaffoldResult,
  scaffoldRulesFromCorpus,
  type DeclinableRule,
  type ScaffoldResult,
} from "./init/rule-corpus-scaffold";

/**
 * What `init` reports back to whoever called it (mt#4872 SC2).
 *
 * `initializeProject` returned `Promise<void>` until this task, which is why
 * the selection surface could not exist on the agent path: `init`'s operator
 * messages go to stdout, and an agent calling the `mcp__minsky__init` tool
 * never sees stdout. A printed list is not a reportable one, so the list became
 * a return value.
 */
export interface InitializeProjectResult {
  /**
   * Rules installed that the user may turn off, each with its own description.
   *
   * Empty is a real answer, not a failure: a project whose config already
   * declines everything declinable has nothing left to be asked about.
   */
  readonly declinable: DeclinableRule[];
  /** Rules that ship with Minsky and were not installed (`style`, or declined). */
  readonly withheld: string[];
  /** The operator-facing lines `init` emitted, in order, for callers that render their own output. */
  readonly notices: string[];
  /** The existing project may deliberately exclude the default Codex rules output. */
  readonly ruleNotice?: string;
  /** The compile targets the project's config declares after this run (`compile.targets`). */
  readonly declaredTargets: string[];
  /** The declared targets whose compile failed, each with the reason. Empty when none did. */
  readonly compileFailures: CompileFailure[];
  /**
   * Which files are the project's own and which are generated and ignored. Absent when the
   * ignore block or the report could not be written; a warning in `notices` then says why.
   */
  readonly fileOwnership?: FileOwnershipReport;
}

export const initializeProjectParamsSchema = z.object({
  repoPath: z.string(),
  backend: enumSchemas.backendType,
  ruleFormat: z.enum(["cursor", "generic", "minsky"] as const),
  mcp: z
    .object({
      enabled: z.boolean().optional().default(true),
      transport: z.enum(["stdio", "sse", "httpStream"]).optional().default("stdio"),
      port: z.number().optional(),
      host: z.string().optional(),
    })
    .optional(),
  overwrite: z.boolean().optional().default(false),
  // mt#5153: the adapter resolves the client (flag → MCP caller identity → CLI
  // env → the single installed client) and passes the answer in, with how it
  // was reached. The domain never guesses one.
  // Enumerated from the runtime lists (PR #3759 R1) so a new client or source
  // is added in ONE place; `isManagedClient` and the schema cannot disagree.
  client: z.enum(MANAGED_CLIENTS as [ManagedClient, ...ManagedClient[]]).optional(),
  harnessSource: z.enum(HARNESS_SOURCES as [HarnessSource, ...HarnessSource[]]).optional(),
  repository: z
    .object({
      backend: z.enum(["github", "gitlab", "local"]),
      url: z.string().optional(),
      github: z
        .object({
          owner: z.string(),
          repo: z.string(),
        })
        .optional(),
    })
    .optional(),
});

export type InitializeProjectParams = z.infer<typeof initializeProjectParamsSchema>;

/**
 * The interface-agnostic function for initializing a project with Minsky configuration.
 * This function acts as the primary domain function for the init command.
 */
export async function initializeProjectFromParams(
  params: InitializeProjectParams,
  /**
   * Injected collaborators (mt#4707). Optional so every existing caller is
   * unaffected; the CLI adapter supplies `ensureLocalDaemon`, which cannot be
   * defaulted here because it lives under `src/`.
   */
  deps: InitializeProjectDeps = {}
): Promise<InitializeProjectResult> {
  // Validate the parameters
  const validatedParams = initializeProjectParamsSchema.parse(params);

  // Call the original initialization function
  return initializeProject(validatedParams, undefined, deps);
}

export interface InitializeProjectOptions {
  repoPath: string;
  backend: z.infer<typeof enumSchemas.backendType>;
  ruleFormat: "cursor" | "generic" | "minsky";
  mcp?: {
    enabled: boolean;
    transport?: "stdio" | "sse" | "httpStream";
    port?: number;
    host?: string;
  };
  overwrite?: boolean;
  repository?: ResolvedRepositoryConfig;
  /**
   * The MCP client to scaffold for and register with (mt#5153), resolved by the
   * adapter. When absent the `resolveClient` test seam supplies it; a caller
   * that supplies neither is a programming error, and is refused rather than
   * defaulted — a default here is exactly what wrote `harness: cursor` for
   * every no-signal run (mt#5152).
   */
  client?: ManagedClient;
  /** How `client` was chosen; recorded beside it in `config.local.yaml`. */
  harnessSource?: HarnessSource;
}

/**
 * Orchestrates project initialization in two phases:
 *
 * Phase 1 (project-init): Creates project-level files checked into the repo —
 *   .minsky/config.yaml (with mcp section), process/tasks/ dir, rules directory,
 *   rule files. No harness-specific files.
 *
 * Phase 2 (developer-setup): Calls performSetup() to handle developer-local
 *   configuration — MCP client registration (.cursor/mcp.json) and
 *   .minsky/config.local.yaml with workspace.mainPath and harness field.
 *   Skipped when mcp.enabled is false.
 */
/**
 * Injectable collaborators for {@link initializeProject} (mt#4715).
 *
 * `compileForHarness` exists as a SEAM rather than a direct `runMinskyCompile`
 * call because that function resolves and writes through the REAL filesystem,
 * while `initializeProject` is otherwise driven by an injected {@link FsLike}.
 * Calling it unguarded would make a unit test with a mock filesystem reach the
 * actual repo — so the collaborator is handed in instead of reached for, per
 * `testing-standards.mdc §Testable Design`.
 */
export interface InitializeProjectDeps {
  /** Apply --enable and --disable after checking ownership but before choosing sources. */
  applyRuleSelection?: () => Promise<void>;
  /**
   * Compile one target into `workspacePath`. Defaults to the real pipeline.
   *
   * Returns the target's per-rule accounting (mt#4770). This used to be
   * `Promise<void>`: the result was awaited and discarded, so init could not
   * tell whether the rules it had just scaffolded actually landed anywhere the
   * running harness reads.
   *
   * **Every supplier of this seam is in-repo and enumerable** — `@minsky/domain`
   * is `private: true` and never published, and the only sites passing it are
   * this package's own tests (PR #3489 R1 adoption sweep). A caller that omits
   * `deps` entirely, which is every production call site, is unaffected.
   */
  compileForHarness?: (target: string, workspacePath: string) => Promise<HarnessCompileAccounting>;
  /**
   * Ensure the shared local MCP daemon is running (mt#4707).
   *
   * Threaded straight through to `performSetup`'s own seam in Phase 2 rather
   * than called here, because it is a SETUP concern: `init` under `CLAUDECODE=1`
   * reaches it only via `performSetup`, which is also `minsky setup`'s entry
   * point, so both paths get the step from one place. Same injected shape and
   * same reason as `compileForHarness` above — the implementation lives under
   * `src/`, which this package may not import.
   */
  ensureLocalDaemon?: (repoPath: string) => Promise<LocalDaemonEnsureOutcome>;
  /**
   * Test seam for the client when the options carry none (mt#5153). Production
   * callers pass `client` in the options instead; this no longer defaults to a
   * real detector, because the detection belongs to the adapter, which is the
   * only layer that can prompt or refuse when nothing resolves.
   */
  resolveClient?: () => string;
  /**
   * Operator-facing INFORMATIONAL sink (mt#4974). Defaults to `log.cli`.
   *
   * Deliberately separate from `warn` below. `warn` means something is wrong,
   * and `init-backend-selection.test.ts` asserts it stays empty on a healthy
   * run — so routine scaffold reporting ("wrote 4 base rules", "13 declinable
   * rules were not installed") cannot share it without making a successful
   * init indistinguishable from a broken one.
   */
  info?: (message: string) => void;
  /**
   * Operator-facing warning sink (mt#4770). Defaults to `log.cliWarn`.
   *
   * Injected for the same reason `compileForHarness` is: the messages below
   * are the observable behavior under test, and the alternative is patching
   * the logger module the function reaches itself — the shape
   * `testing-standards.mdc §Testable Design` tells us to treat as design
   * feedback rather than work around with a spy.
   */
  warn?: (message: string) => void;
  /** Which generated files git tracks. Defaults to asking git in `repoPath`. */
  listTracked?: ListTrackedFiles;
}

/**
 * Refuse before even the selection flags can create a partial project. --overwrite
 * updates Minsky configuration and sources, never the project's own instructions.
 */
async function checkCodexInstructions(repoPath: string, fileSystem: FsLike): Promise<void> {
  const output = MONOLITHIC_TARGET_OUTPUTS["agents.md"];
  const owner = await readMonolithicOwnership(path.join(repoPath, output), fileSystem);
  if (owner === "unreadable") {
    throw new Error(
      `Cannot initialize Codex. ${output} could not be read and was left untouched. ` +
        "Check its permissions and try again."
    );
  }
  if (owner === "foreign") {
    throw new Error(
      `Cannot initialize Codex. ${output} belongs to this project and was left untouched. ` +
        "Keep your file, or move it aside and rerun init to let Minsky generate it."
    );
  }
}

export async function initializeProject(
  {
    repoPath,
    backend,
    ruleFormat,
    mcp,
    overwrite = false,
    repository,
    client,
    harnessSource,
  }: InitializeProjectOptions,
  fileSystem: FsLike = createRealFs(),
  deps: InitializeProjectDeps = {}
): Promise<InitializeProjectResult> {
  // Every operator-facing line is also COLLECTED (mt#4872 SC2), not only sunk.
  // The MCP path has no stdout, so the caller needs the lines as data; the
  // sinks stay exactly as they were for the CLI path.
  const notices: string[] = [];
  const emitWarn = deps.warn ?? ((message: string) => log.cliWarn(message));
  const warn = (message: string): void => {
    notices.push(message);
    emitWarn(message);
  };
  // Separate channel from `warn` on purpose (mt#4974): `warn` is mt#4770's
  // "something is wrong" signal, and a successful scaffold must not use it.
  const emitInfo = deps.info ?? ((message: string) => log.cli(message));
  const info = (message: string): void => {
    notices.push(message);
    emitInfo(message);
  };
  let declinable: DeclinableRule[] = [];
  let withheld: string[] = [];
  let deliberatelyOnDemand: string[] = [];
  const compileOneTarget =
    deps.compileForHarness ??
    (async (target: string, workspacePath: string) => runMinskyCompile({ target, workspacePath }));
  // Every file this run's compiles wrote. Which files are generated is decided by this list and
  // by Minsky's banner, file by file: the output folders also hold the user's own files.
  const writtenFiles: string[] = [];
  const compileForHarness = async (
    target: string,
    workspacePath: string
  ): Promise<HarnessCompileAccounting> => {
    const result = await compileOneTarget(target, workspacePath);
    writtenFiles.push(...(result.filesWritten ?? []));
    return result;
  };
  // Resolved ONCE, by the adapter, and reused: the rule-scaffolding step below
  // and performSetup must agree about which harness is running, or a project
  // could be scaffolded for one client and registered with another. There is
  // no in-domain fallback (mt#5153): the adapter is the layer that can ask or
  // refuse when nothing resolves, and a default here would silently answer
  // the question it exists to surface.
  const initClient = client ?? deps.resolveClient?.();
  if (initClient === undefined) {
    throw new Error(
      "initializeProject: no client resolved — the caller must pass `client` in the options " +
        "(the adapters resolve it with resolveClientForCommand, which wraps " +
        "resolveInitClient in runtime/harness-detection.ts), or a test must inject " +
        "`deps.resolveClient`."
    );
  }
  // An existing list may deliberately exclude a default output. Keep the list and
  // compile only what it names, plus Cursor if the caller explicitly requests it.
  let codexTargets: string[] | undefined;
  let ruleNotice: string | undefined;
  // Validate the existing selector before selection flags, scaffolding or a compile can write.
  if (initClient === "codex") {
    const config = await readProjectConfig(repoPath, fileSystem);
    codexTargets = declaredCompileTargets(config);
    shortTextSetting(config, "codex");
    if (codexTargets ? codexTargets.includes("agents.md") : ruleFormat === "minsky") {
      await checkCodexInstructions(repoPath, fileSystem);
    } else if (codexTargets && ruleFormat === "minsky") {
      ruleNotice =
        "This project's compile.targets excludes agents.md, so Minsky did not generate " +
        "AGENTS.md. To include these rules, add agents.md to compile.targets in " +
        ".minsky/config.yaml and run `minsky compile`.";
      notices.push(ruleNotice);
    }
  } else if (overwrite) {
    // Keep the path-specific merge error for unreadable or malformed YAML on this path.
    await readShortTextSetting(repoPath, fileSystem, "claude");
  }

  // === Phase 1: Project initialization ===
  const minskyDir = path.join(repoPath, ".minsky");
  const configPath = path.join(minskyDir, "config.yaml");
  // The selection commands may create the first config. Merge that file only when this
  // invocation created it, without granting --overwrite to any scaffolded file.
  const mergeConfig =
    overwrite || (deps.applyRuleSelection !== undefined && !(await fileSystem.exists(configPath)));
  await deps.applyRuleSelection?.();

  // Create process/tasks directory structure
  const tasksDir = path.join(repoPath, "process", "tasks");
  await createDirectoryIfNotExists(tasksDir, fileSystem);

  // Initialize the tasks backend based on user selection
  switch (backend) {
    case "github-issues":
      // GitHub Issues backend uses external GitHub repository - no local files needed
      // Configuration will be set up in the config file below
      break;

    case "minsky":
      // Minsky backend uses database - no task files needed
      // Database configuration will be set up in the config file below
      break;

    default:
      throw new Error(`Backend "${backend}" is not supported.`);
  }

  // Create the rule SOURCE directory (mt#573 SC3).
  //
  // One directory for every `ruleFormat`, always `.minsky/rules` — see
  // `RULE_SOURCE_DIR` for why. This used to resolve through
  // `RULE_FORMAT_OUTPUT_DIR[ruleFormat]` (mt#4714), which sent a `cursor` or
  // unsignalled `init` straight into `.cursor/rules/`. That directory is a
  // compile OUTPUT, so those projects had no source layer for selection to
  // filter and their rule set was fixed at `init` forever.
  //
  // `RULE_FORMAT_OUTPUT_DIR` is not retired — it still says where each format's
  // compiled output goes, and the target selection below reads it. What is
  // retired is its use as a SOURCE location.
  const rulesDirPath = path.join(repoPath, ...RULE_SOURCE_DIR.split("/"));
  await createDirectoryIfNotExists(rulesDirPath, fileSystem);

  // mt#4974 SC3/SC5: scaffold from the package-resident product corpus.
  //
  // This replaces `generateRulesWithTemplateSystem`, which rendered six
  // TypeScript string templates that Claude Code could not reach and three of
  // which carried wrong instructions. Two differences matter beyond the source:
  //
  //   - Only the `base` tier is written. Opinionated rules ship in the corpus
  //     and are deliberately withheld until Phase 2 (mt#573) can ask the user,
  //     so no intermediate state emits more than was chosen.
  //   - The failure is SURFACED, not swallowed. The old call sat in a bare
  //     `catch {}` because the template renderer needs the shared command
  //     registry loaded and throws without it — which meant a real scaffolding
  //     failure and a unit-test environment were indistinguishable, and a
  //     project with zero rules looked exactly like a successful run. The
  //     corpus reader has no registry dependency, so there is nothing left to
  //     tolerate.
  try {
    // Read the project's EXISTING selection before scaffolding (mt#4872 SC5).
    // The config rewrite below happens later in this function, so this sees the
    // user's own `disabled` entries rather than the proposal init is about to
    // write — which is what keeps an `--overwrite` from re-installing a rule
    // they already declined.
    const selection = await readRuleSelectionConfig(repoPath, fileSystem);
    const scaffold = await scaffoldRulesFromCorpus(
      rulesDirPath,
      overwrite,
      fileSystem,
      undefined,
      undefined,
      selection
    );
    declinable = scaffold.declinable;
    withheld = scaffold.withheld;
    deliberatelyOnDemand = scaffold.deliberatelyOnDemand;
    const described = describeScaffoldResult(scaffold);
    // Routine outcomes go to `info`; only a kept-because-edited rule warns. The
    // warning channel is mt#4770's "something is wrong" signal and
    // `init-backend-selection.test.ts` asserts it stays empty on a healthy run.
    for (const line of described.info) info(line);
    for (const line of described.warnings) warn(line);
  } catch (error) {
    // `init` still succeeds — a project with config but no rules is recoverable
    // by re-running — but the operator has to hear about it
    // (`work-completion.mdc §Invocation path`).
    warn(
      `minsky init: could not scaffold rules from the shipped corpus. The rest of ` +
        `initialization completed; run \`minsky init --overwrite\` to retry (a plain ` +
        `\`minsky init\` stops early once the project has a config). Cause: ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
  }

  // Skills, right after the rules that name them (mt#5158). The installed rules
  // send the agent to `/plan-task`, `/implement-task` and so on; until this
  // step a managed project held none of those skills. Same posture as the rule
  // step above: install, say what was installed and how to leave one out, and
  // on failure warn without failing `init`.
  let skillsInstalled = false;
  try {
    const skillSelection = await readSkillSelectionConfig(repoPath, fileSystem);
    if (skillSelection.parseError) {
      warn(
        `minsky init: ${skillSelection.parseError}. skills.disabled could not be read, so ` +
          `every shipped skill was treated as wanted.`
      );
    }
    const skillScaffold = await scaffoldSkillsFromCorpus(repoPath, overwrite, fileSystem, {
      disabled: skillSelection.disabled,
    });
    skillsInstalled = await fileSystem.exists(path.join(repoPath, ...SKILL_SOURCE_DIR.split("/")));
    const described = describeSkillScaffoldResult(skillScaffold);
    for (const line of described.info) info(line);
    for (const line of described.warnings) warn(line);
  } catch (error) {
    warn(
      `minsky init: could not install the shipped skills. The rules that were installed name ` +
        `them, so an agent will be sent to commands it does not have until this is fixed; ` +
        `run \`minsky init --overwrite\` to retry (a plain \`minsky init\` stops early once ` +
        `the project has a config). Cause: ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
  }

  // mt#4715: scaffolding SOURCES is only half the job. `ruleFormat` picks a
  // directory, and Claude Code reads NONE of the three it can pick — it reads
  // `CLAUDE.md` and `.claude/rules`, which the compile pipeline produces FROM
  // `.minsky/rules/*.mdc` sources. Those are exactly what the step above just
  // wrote (`getRulePath` emits `<id>.mdc`, bodies carry YAML frontmatter), so
  // this is a wiring step, not a format conversion. Without it a Claude Code
  // project is scaffolded with files its own harness never opens.
  //
  // Only the two channels Claude Code actually implements are compiled
  // (mt#3107): `claude.md` for the always-apply corpus and `claude-rules` for
  // path-scoped `.claude/rules/<id>.md`. Cursor's other two rule types have no
  // delivery mechanism here, so emitting more targets would write files nothing
  // reads — the very defect this step removes.
  //
  // The FORMAT gate this block used to carry is RETIRED (mt#573 SC3). It read
  // `const sourcesAreWhereCompileReads = ruleFormat === "minsky"` and warned
  // that `--rule-format cursor` under Claude Code produced no `CLAUDE.md`,
  // because sources landed in `.cursor/rules` where the compile pipeline does
  // not look. Sources now always land in `.minsky/rules` (`RULE_SOURCE_DIR`),
  // so the condition the warning described can no longer arise and the gate is
  // vacuously true. Compiling for Cursor is a separate step below rather than
  // an alternative to this one: the two harnesses are not exclusive, and a
  // project can legitimately want both.
  //
  // Channel note (mt#4770). Every operator-facing message in this block uses
  // `log.cliWarn`, never `log.warn`. `log.warn` routes through
  // `emitDiagnostic` (`packages/shared/src/logger.ts`), which DISCARDS in HUMAN
  // mode when stderr is a terminal — i.e. exactly the interactive `minsky init`
  // these messages are written for. That is mt#3119's finding, and it is why
  // the two warnings here were invisible to the operator they addressed. This
  // is the init surface only; the compile pipeline's own `SkipLogFn` default
  // still uses `log.warn` and stays mt#3119's to fix.
  // mt#6318. Rule sources the compile could not read, from every rule target run below. One of
  // them means no rule file was written. Report it once after all declared targets run.
  const unreadableRules: SkippedSource[] = [];
  // Every target this run tried to compile, and the ones that threw. The declared list is
  // compiled in full further down: what is not in `attempted` by then is compiled there.
  const attempted = new Set<string>();
  const compileFailures: CompileFailure[] = [];
  const noteCompileFailure = (target: string, error: unknown): string => {
    const reason = error instanceof Error ? error.message : String(error);
    compileFailures.push({ subject: target, reason });
    return reason;
  };
  // The list the project's config declares before this run, read ahead of the compiles because
  // it decides their order. Unreadable or absent is "none" here: the merge of the same file
  // further down is what refuses a config it cannot parse.
  let priorDeclaredTargets: string[] = [];
  try {
    if (initClient === "claude-code" && overwrite && (await fileSystem.exists(configPath))) {
      priorDeclaredTargets =
        declaredTargetsInConfigText(await fileSystem.readFile(configPath, "utf8")) ?? [];
    }
  } catch {
    // intentional-swallow: see the comment above; the later read of this file reports it.
  }
  // The sources a compile left out because it could not read them: a rule stops every rule
  // file and is reported once, further down; a skill, an agent or a hook is a failure of its own.
  const noteSkippedSources = (result: HarnessCompileAccounting): void => {
    noteUnreadableRules(result);
    for (const source of result.skippedSources ?? []) {
      if (source.kind === "rule") continue;
      const subject = `${source.kind} ${source.name}`;
      if (compileFailures.some((known) => known.subject === subject)) continue;
      compileFailures.push({ subject, reason: source.reason });
      warn(
        `minsky init: the ${source.kind} source "${source.name}" could not be read, so its ` +
          `generated file is missing or out of date: ${source.reason}\n` +
          `Repair it, then run \`${REGENERATE_COMMAND}\`.`
      );
    }
  };
  const noteUnreadableRules = (result: HarnessCompileAccounting): void => {
    for (const source of result.skippedSources ?? []) {
      if (source.kind !== "rule") continue;
      if (!unreadableRules.some((known) => known.name === source.name)) {
        unreadableRules.push(source);
      }
    }
  };

  if (initClient === "claude-code") {
    // mt#4770: scaffolding the sources and compiling them is STILL not the
    // whole job — a rule can compile cleanly into NEITHER Claude Code target
    // and leave no trace of having done so, which is how a fresh project ends
    // up with a 90-byte CLAUDE.md, an empty .claude/rules, and no signal that
    // anything is wrong. An empty ruleset is otherwise indistinguishable from
    // a correctly-tiered one.
    //
    // Reachability is READ from the pipeline's own per-rule accounting, not
    // re-derived here: `buildClaudeRulesContent` already records every rule
    // failing `isEligibleForClaudeRules` in `definitionsSkipped`, and
    // `buildClaudeMdContent` records every non-ALWAYS_APPLY rule the same way.
    // Re-applying those two predicates at this call site would be a second
    // source of truth that a later change to either one could silently falsify.
    const reachable = new Set<string>();
    const compiled = new Set<string>();
    const foreignOutputs: { path: string; reason: string }[] = [];
    let accountingComplete = true;

    // mt#5003. `claude.md` is compiled ONLY when a CLAUDE.md we generated is
    // already there — `init` on a fresh project no longer creates one, and the
    // always-apply rules reach the agent through `.claude/rules/` instead. This
    // list is explicit rather than probed (`init` names its targets), so the
    // predicate has to be applied here too or `init` would keep creating the
    // file that `compile` has stopped creating.
    //
    // `claude-rules` is unconditional: it is the channel that now carries both
    // tiers, and it is the one Claude Code always reads.
    // `fileSystem`, not the real disk: `initializeProject` is driven by an
    // injected `FsLike`, and reaching past it made this decision depend on
    // whatever happened to be at `<repoPath>/CLAUDE.md` on the machine running
    // the tests (PR #3646 CI — green locally on a stale `/tmp/test-repo`, red in
    // CI without one).
    //
    // Also when the project's own list declares `claude.md` (`init --overwrite` in a checkout
    // where the generated file is not on disk, which is the usual state now that generated files
    // are not committed). `claude.md` goes FIRST, as in a bare compile: `claude-rules` writes the
    // always-apply rules itself when no generated CLAUDE.md is there, so the other order puts
    // them in both places. A hand-written CLAUDE.md is refused by the target and reported.
    const initTargets =
      (await claudeMdIsOurs(repoPath, fileSystem)) || priorDeclaredTargets.includes("claude.md")
        ? ["claude.md", "claude-rules"]
        : ["claude-rules"];

    for (const target of initTargets) {
      attempted.add(target);
      try {
        const result = await compileForHarness(target, repoPath);
        for (const id of result.definitionsIncluded ?? []) {
          reachable.add(id);
          compiled.add(id);
        }
        for (const id of result.definitionsSkipped ?? []) {
          compiled.add(id);
        }
        foreignOutputs.push(...(result.skippedForeignOutputs ?? []));
        noteUnreadableRules(result);
      } catch (error) {
        // SURFACED, not swallowed (mt#4715 SC5). `init` must still succeed —
        // a project with sources but no compiled output is recoverable by
        // running `minsky compile` — but a silently un-scaffolded project is
        // the defect, not the mitigation (`work-completion.mdc §Invocation
        // path`), so the failure has to reach someone.
        accountingComplete = false;
        warn(
          `minsky init: could not compile "${target}" for claude-code. The rule sources in ` +
            `.minsky/rules were written; run \`minsky compile\` to produce CLAUDE.md and ` +
            `.claude/rules. Cause: ${noteCompileFailure(target, error)}`
        );
      }
    }

    // Assert unreachability ONLY when both targets actually reported (SC3). A
    // rule absent because a target THREW is not evidence that it is
    // ineligible — the per-target failure above already covers that case, and
    // stacking an "unreachable" claim on top of it would state a conclusion
    // this run cannot support.
    // mt#4986 SC2. Emitted BEFORE the unreachability warning below, and that
    // order is load-bearing: when `CLAUDE.md` is the user's, every base rule
    // also shows up as unreachable, and the two messages together are the whole
    // truth — this one says which file was left alone and why, the next says
    // what that costs. On its own the unreachability warning would send the
    // operator hunting for a frontmatter problem that does not exist.
    for (const { reason } of foreignOutputs) {
      // `reason` already names the file (`foreignOutputSkipReason`), so there is
      // nothing to interpolate here.
      warn(`minsky init: ${reason}`);
    }

    // mt#6318. With a rule source that cannot be read, no rule file was written, so every rule
    // reports as not included. That is not "lands in neither CLAUDE.md nor .claude/rules":
    // the warning after both blocks gives the real cause.
    if (accountingComplete && unreadableRules.length === 0) {
      // mt#4872: a rule that DECLARES `onDemand: true` (mt#3107) is reachable
      // only via `rules_get <name>` on purpose, so reporting it as unreachable
      // states a defect that does not exist. `isReachableOrDeliberate` has
      // drawn this distinction since mt#4974 and the corpus test asserts it;
      // this warning never consulted it, and until now never had to — every
      // on-demand rule in the corpus is `opinionated`, and opinionated rules
      // were not scaffolded. Proposing them (ask#11764) made 8 of 13 land here
      // on a healthy first run, which reads as "Minsky installed 8 broken
      // rules" to exactly the new user this phase exists to serve.
      const onDemand = new Set(deliberatelyOnDemand);
      const unreachable = [...compiled]
        .filter((id) => !reachable.has(id) && !onDemand.has(id))
        .sort();
      if (onDemand.size > 0) {
        info(
          `minsky init: ${onDemand.size} rule(s) are reference material your agent looks up by ` +
            `name rather than loading automatically — ${[...onDemand].sort().join(", ")}. ` +
            `That is deliberate, not a misconfiguration.`
        );
      }
      if (unreachable.length > 0) {
        warn(
          `minsky init: ${unreachable.length} scaffolded rule(s) are not reachable by Claude ` +
            `Code — ${unreachable.join(", ")}. They were written to .minsky/rules, but land in ` +
            `neither CLAUDE.md (which carries rules marked alwaysApply: true) nor .claude/rules ` +
            `(which carries rules that declare globs). Nothing in Claude Code retrieves them ` +
            `automatically; an agent has to ask for one by name with \`rules_get <name>\`.`
        );
      }
    }
  }

  // mt#573 SC3, second half: compile `.cursor/rules/` FROM the sources.
  //
  // Fires for an explicit `--rule-format cursor` and for a Cursor harness.
  // (Until mt#5153 a project with no harness signal also landed here, because
  // `resolveInitClient` fell back to `cursor`; it no longer resolves anything
  // by default.) Before this, those projects
  // got their sources written straight into `.cursor/rules/` and nothing
  // upstream of it; now they get sources in `.minsky/rules/` and compiled
  // output here, which is what makes `rules disable` able to REMOVE a file
  // (SC4's banner-gated orphan removal) instead of leaving it forever.
  //
  // The two harness blocks are independent, not exclusive: a project can be
  // detected as Claude Code and still ask for `--rule-format cursor`, and it
  // should get both. That is the whole point of one source directory.
  if (ruleFormat === "cursor" || initClient === "cursor") {
    attempted.add("cursor-rules-ts");
    try {
      noteUnreadableRules(await compileForHarness("cursor-rules-ts", repoPath));
    } catch (error) {
      // Same posture as the claude-code block above (mt#4715 SC5): `init`
      // succeeds, because sources on disk are recoverable with `minsky
      // compile`, but the operator hears about it.
      warn(
        `minsky init: could not compile "cursor-rules-ts". The rule sources in ` +
          `${RULE_SOURCE_DIR} were written; run \`minsky compile\` to produce ` +
          `${RULE_FORMAT_OUTPUT_DIR.cursor}. Cause: ` +
          `${noteCompileFailure("cursor-rules-ts", error)}`
      );
    }
  }

  // Skill sources alone are not readable by a harness: compile them to where
  // this project's harness looks. Claude Code reads `.claude/skills`, Codex reads
  // `.agents/skills`. Kept out of the rule accounting above, whose
  // `definitionsIncluded` are rule ids. Under any other client the sources are
  // written and nothing is compiled, and `init` says so.
  const skillsTarget =
    initClient === "claude-code"
      ? "claude-skills"
      : initClient === "codex"
        ? "codex-skills"
        : undefined;
  if (
    skillsInstalled &&
    skillsTarget !== undefined &&
    (!codexTargets || codexTargets.includes(skillsTarget))
  ) {
    attempted.add(skillsTarget);
    try {
      const result = await compileForHarness(skillsTarget, repoPath);
      for (const { reason } of result.skippedForeignOutputs ?? []) {
        warn(`minsky init: ${reason}`);
      }
      noteSkippedSources(result);
    } catch (error) {
      warn(
        `minsky init: could not compile "${skillsTarget}". The skill sources in ` +
          `${SKILL_SOURCE_DIR} were written; run \`minsky compile --target ${skillsTarget}\` ` +
          `to produce the files your agent reads. Cause: ` +
          `${noteCompileFailure(skillsTarget, error)}`
      );
    }
  } else if (skillsInstalled && skillsTarget === undefined) {
    info(
      `minsky init: skills were written to ${SKILL_SOURCE_DIR} but not compiled, because ` +
        `Minsky has no skills output for "${initClient}". Under Claude Code or Codex, run ` +
        `\`minsky compile --target claude-skills\` or \`--target codex-skills\`.`
    );
  }

  // `generic` is the one format that loses a directory to SC3, so it is said
  // out loud rather than left to be discovered. There is no compile target that
  // writes `.ai/rules`, so a generic project's rules now live only in
  // `${RULE_SOURCE_DIR}` — which `RuleService` reads first, and which is where
  // `minsky compile` would read them from if a target for that format ever
  // ships. Silence here would be the mt#4735 shape: a directory the operator
  // expects, quietly not written.
  if (ruleFormat === "generic") {
    warn(
      `minsky init: --rule-format "generic" no longer writes rule sources to ` +
        `${RULE_FORMAT_OUTPUT_DIR.generic} (mt#573). They were written to ${RULE_SOURCE_DIR}, ` +
        `the one source directory for every format, and no compile target produces ` +
        `${RULE_FORMAT_OUTPUT_DIR.generic} today. \`minsky rules list\` still finds them.`
    );
  }

  // Create main Minsky configuration file with user's backend choice
  await createDirectoryIfNotExists(minskyDir, fileSystem);
  const mcpForConfig =
    mcp?.enabled !== false
      ? { transport: mcp?.transport, port: mcp?.port, host: mcp?.host }
      : undefined;
  // Pass repoPath so getMinskyConfigContentYaml can auto-derive the project slug
  // from the git remote (mt#2414). Falls back gracefully when no remote exists.
  // `mcpForConfig` is NOT passed here any more (mt#4699) — it now goes to
  // performSetup below, which writes it to the machine-local overlay instead of
  // the committed config.

  // mt#4866 SC2: `--overwrite` MERGES rather than replaces. `init` returns early
  // when the config exists and `--overwrite` is absent, so this is the only
  // re-init path — and it used to delete every top-level key `init` does not
  // emit. Measured: a `rules:` block AND an unrelated key both vanished.
  //
  // The merge lives here, in `init`, rather than in `getMinskyConfigContentYaml`
  // (SC2 is explicit about this): the generator's job is to say what the vendor
  // owns, and teaching it about `rules:` would make it own a key it does not
  // emit. It also must NOT change `createFileIfNotExists`, whose other callers
  // (`setup.ts`, `mcp/registration.ts`, and every rule-file write in this
  // function) rely on plain overwrite semantics.
  // FAILS CLOSED on a config that exists but cannot be read or parsed (PR #3623
  // R1). Warning and overwriting anyway would reintroduce exactly the data loss
  // SC2 exists to stop, and would do it on the path where the user is LEAST able
  // to notice — a non-interactive `--overwrite` in CI, where `warn` goes nowhere
  // anyone reads and the command still reports success. SC2 requires every unowned
  // key to survive; when the file cannot be read there is no way to honour that,
  // so refusing and naming the file is the only faithful outcome. The user can
  // repair the file or move it aside.
  let existingConfigYaml: string | null = null;
  if (mergeConfig && (await fileSystem.exists(configPath))) {
    try {
      existingConfigYaml = await fileSystem.readFile(configPath, "utf8");
    } catch (error) {
      throw new UnmergeableConfigError(configPath, error);
    }
  }

  // The declared list also controls a fresh checkout, where generated files are absent.
  const sourceExists = (folder: string): Promise<boolean> =>
    fileSystem.exists(path.join(minskyDir, folder));
  const declaredTargets = declaredTargetsForInit(
    {
      client: initClient,
      ruleFormat,
      claudeMdGenerated: await claudeMdIsOurs(repoPath, fileSystem),
      sources: {
        rules: await sourceExists("rules"),
        skills: skillsInstalled,
        agents: await sourceExists("agents"),
        hooks: await sourceExists("hooks"),
      },
    },
    codexTargets ?? declaredTargetsInConfigText(existingConfigYaml)
  );
  const configContent = getMinskyConfigContentYaml(
    backend,
    repository,
    { repoPath },
    declaredTargets,
    existingConfigYaml
  );

  // Throws UnmergeableConfigError when the file is present but unparseable.
  const { merged: mergedConfigContent, preservedKeys } = mergeProjectConfigYaml(
    existingConfigYaml,
    configContent,
    configPath
  );
  if (preservedKeys.length > 0) {
    log.debug("minsky init: preserved existing top-level config keys across --overwrite", {
      configPath,
      preserved: preservedKeys,
    });
  }

  await createFileIfNotExists(configPath, mergedConfigContent, mergeConfig, fileSystem);

  // `claude-rules` decides where the always-apply rules go from the list in the config file,
  // and it ran above, before that file held the list of this run. Where this run ADDED
  // `claude.md` to a list the project already had, it therefore wrote those rules although
  // CLAUDE.md carries them. It runs once more against the list as written, and removes them.
  if (
    attempted.has("claude-rules") &&
    priorDeclaredTargets.length > 0 &&
    !priorDeclaredTargets.includes("claude.md") &&
    declaredTargets.includes("claude.md")
  ) {
    try {
      noteSkippedSources(await compileForHarness("claude-rules", repoPath));
    } catch (error) {
      warn(
        `minsky init: could not compile "claude-rules" again after adding "claude.md" to the ` +
          `declared targets, so the always-loaded rules may be in both CLAUDE.md and ` +
          `.claude/rules/. Run \`${REGENERATE_COMMAND}\` after repairing the cause: ` +
          `${noteCompileFailure("claude-rules", error)}`
      );
    }
  }

  // Every declared target is compiled, also the ones the harness blocks above do not name: the
  // agents and hooks of a project that has such sources, and whatever a list the project
  // already had names.
  for (const target of declaredTargets.filter((name) => !attempted.has(name))) {
    try {
      const result = await compileForHarness(target, repoPath);
      for (const { reason } of result.skippedForeignOutputs ?? []) {
        // The file can appear between preflight and compile. Report the writer's refusal
        // in the returned command result as well as on the terminal.
        if (target === "agents.md") noteCompileFailure(target, reason);
        warn(`minsky init: ${reason}`);
      }
      noteSkippedSources(result);
    } catch (error) {
      warn(
        `minsky init: could not compile "${target}", which ${configPath} declares. Run ` +
          `\`${REGENERATE_COMMAND}\` after repairing the cause: ${noteCompileFailure(target, error)}`
      );
    }
  }

  if (unreadableRules.length > 0) {
    warn(
      `minsky init: No rule file was written, because ` +
        `${unreadableRuleSources(unreadableRules)}:\n` +
        `${unreadableRules.map((source) => `  ${source.name}: ${source.reason}`).join("\n")}\n` +
        `While a rule source cannot be read, Minsky writes none of the files generated from ` +
        `rules (CLAUDE.md, AGENTS.md, .claude/rules, .cursor/rules), so your agent has the ` +
        `rules an earlier compile wrote, or none. The sources are in ${RULE_SOURCE_DIR}. ` +
        `Repair or remove the one named above, then run \`minsky compile\`.`
    );
  }

  // === Phase 2: Developer-local setup ===
  // Skipped when MCP is explicitly disabled (e.g. in tests or non-MCP workflows).
  // performSetup() writes .minsky/config.local.yaml (with harness field) and
  // registers Minsky with the MCP client (e.g. .cursor/mcp.json).
  if (mcp?.enabled !== false) {
    // mt#4676: resolve the harness from the environment (CLAUDECODE=1, etc.)
    // before falling back to filesystem installed-ness, rather than
    // hardcoding "cursor" regardless of what is actually running `init`.
    // mt#4699: hand the MCP options straight to performSetup rather than
    // routing them through the committed config.yaml it used to read them
    // back out of. They land in `.minsky/config.local.yaml`, which is where
    // machine-scope settings belong.
    await performSetup(
      // `initClient`, not a second resolveInitClient() call (mt#4715): rule
      // scaffolding above already branched on it, and two independent
      // resolutions could disagree.
      { repoPath, client: initClient, harnessSource, overwrite, mcp: mcpForConfig },
      fileSystem,
      {},
      {},
      // mt#4707: `init` under CLAUDECODE=1 is the cold-machine case — the very
      // first run, where nothing has started a daemon yet. Threading the seam
      // here is what makes that path get the step, not just `minsky setup`.
      { ensureLocalDaemon: deps.ensureLocalDaemon }
    );

    // Install the observability baseline so this project's conversations are
    // visible to cockpit attach + presence (mt#3499). Automatic, per ask#6671.
    // Developer-local like the rest of Phase 2: the hooks register in
    // `.claude/settings.local.json` and install into a Minsky-owned state
    // directory, so nothing lands in the project's committed tree.
    //
    // Non-fatal: a project that is otherwise correctly initialized must not
    // fail `init` because instrumentation could not be installed. The failure
    // is surfaced, not swallowed — a silently un-instrumented project is the
    // exact bug this provisioning exists to fix, so it must never look like
    // success.
    try {
      await provisionObservabilityHooks({ repoPath }, fileSystem);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // mt#4770: `warn`, not `log.warn` — the comment above says this "must
      // never look like success", which is exactly what `log.warn` produces in
      // HUMAN mode. Same class as the rule-reachability messages; see the
      // channel note above.
      warn(
        `Minsky observability hooks were NOT installed: ${reason}\n` +
          `The project is initialized, but its conversations will not appear in the cockpit ` +
          `(attach and presence will read UNKNOWN). Re-run 'minsky init' after resolving the above.`
      );
    }
  }

  // mt#5014: keep the machine-local config out of git. `performSetup` above
  // created `.minsky/config.local.yaml`, and `setup db` later writes the
  // Postgres connection string — password included — into that same file. Until
  // now nothing added it to `.gitignore`, so on a fresh repository it sat
  // untracked-and-unignored: the state where `git add -A` commits a credential.
  //
  // Written here rather than when the secret arrives, because the file is
  // committable from the moment it exists.
  //
  // This writes a `.gitignore` even when the directory is not a git repository
  // yet (PR #3682 R1). Deliberate: `minsky init` before `git init` is a real
  // ordering, and gating on `.git` would leave that project's local config
  // unignored the moment it becomes a repo — reopening the exposure for exactly
  // the greenfield case this defect was found in. A `.gitignore` in a
  // not-yet-repository is inert until it becomes one.
  //
  // Non-fatal, and deliberately outside the `mcp?.enabled !== false` block
  // above: a project must not fail `init` because a `.gitignore` could not be
  // written, but it must not look like success either — an un-ignored local
  // config is the exact defect this exists to prevent, so the failure is
  // surfaced with the manual remedy.
  try {
    const ignoreResult = await ensurePathIgnored(
      repoPath,
      LOCAL_CONFIG_GITIGNORE_ENTRY,
      fileSystem
    );
    log.debug("minsky init: local config gitignore state", {
      action: ignoreResult.action,
      gitignorePath: ignoreResult.gitignorePath,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `Could not add '${LOCAL_CONFIG_GITIGNORE_ENTRY}' to .gitignore: ${reason}\n` +
        `That file holds machine-local settings and, after 'minsky setup db', your database ` +
        `password. Add it to .gitignore by hand before committing.`
    );
  }

  // mt#5015: tell the user NOW if sessions cannot work here.
  //
  // GitHub is the only repository backend Minsky implements, and nothing said so
  // until the first `session start` — after init, the database, migrations, and
  // a created task. The mt#5012 cold-agent run invested that whole setup and then
  // hit a wall. The constraint is real and stays (mt#1018 tracks adding another
  // forge); what changes is WHEN the user hears about it.
  //
  // Warning, not an error: task creation and tracking work fine without a GitHub
  // remote, so a project that only wants those is correctly initialized. Non-fatal
  // for the same reason the two checks above are — init must not fail over this —
  // but routed through `warn` so it does not read as success.
  // `readOriginRemote` answers `null` for every "no remote to read" case rather
  // than throwing, so there is nothing to catch here: no remote means say
  // nothing, which is what the condition below does.
  const originUrl = readOriginRemote(repoPath);
  if (originUrl !== null && !isGitHubRemoteUrl(originUrl)) {
    warn(
      `This repository's 'origin' is ${originUrl}, which is not a GitHub remote.\n` +
        `Tasks will work. Sessions, PRs and review will NOT — GitHub is currently the only ` +
        `repository backend Minsky implements.\n` +
        `To use them, push this repository to GitHub and re-point origin at it: ` +
        `git remote set-url origin git@github.com:<owner>/<repo>.git`
    );
  }

  // Which files are whose. The generated files are not committed: they go into one marked block
  // of `.gitignore`, and the user is told which files to commit and how to regenerate. A file
  // git already tracks is named and left as it is.
  //
  // Not in Minsky's own source checkout: its `.gitignore` is not this step's to change.
  let fileOwnership: FileOwnershipReport | undefined;
  try {
    if (!isMinskySourceCheckout(repoPath)) {
      // Returned, not printed here: the command puts the text into its message, which is the one
      // place both the command line and a tool call read.
      fileOwnership = await recordGeneratedOutputs(repoPath, declaredTargets, fileSystem, {
        listTracked: deps.listTracked,
        written: writtenFiles,
        incomplete: compileFailures.length > 0 || unreadableRules.length > 0,
      });
    }
  } catch (error) {
    warn(
      `Could not write the block of generated files into .gitignore: ` +
        `${error instanceof Error ? error.message : String(error)}\n` +
        `The files Minsky generates from .minsky/ are not meant to be committed. Repair the ` +
        `cause, then run \`minsky setup\`: it writes the block again, naming each generated ` +
        `file. Do not add their folders to .gitignore: that would also hide your own files there.`
    );
  }

  for (const source of unreadableRules) {
    compileFailures.push({ subject: `rule ${source.name}`, reason: source.reason });
  }

  return {
    declinable,
    withheld,
    notices,
    ...(ruleNotice ? { ruleNotice } : {}),
    declaredTargets,
    compileFailures,
    ...(fileOwnership ? { fileOwnership } : {}),
  };
}
