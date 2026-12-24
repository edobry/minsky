/**
 * Which files of a project are its own and which Minsky generates, for `init` and `setup`.
 *
 * The files compiled from `.minsky/` are not committed: they are written on each machine and
 * ignored by git. This module holds the three things both commands need for that: the list of
 * compile targets a project declares at `init`, the paths those targets write (for the marked
 * block in `.gitignore`), and the text that tells the user which files to commit.
 *
 * Nothing here untracks or deletes a file. A generated file that git already tracks is named,
 * with the commands that stop tracking it; running them is the project's decision.
 */

import * as path from "path";
import { parse as parseYaml } from "yaml";
import type { FsLike } from "../interfaces/fs-like";
import { getErrorMessage } from "../errors/index";
import { runMinskyCompile } from "../compile/compile";
import { COMPILE_TARGET_ORDER, readDeclaredCompileTargets } from "../compile/declared-targets";
import { monolithicOutputName, readMonolithicOwnership } from "../compile/monolithic-ownership";
import {
  LEFT_OUT_CONSEQUENCE,
  describeSkippedSource,
  isMinskySourceCheckout,
  type SkippedSource,
} from "../compile/run-checkout-compile";
import { createRealFs } from "../interfaces/real-fs";
import {
  ensureGeneratedIgnoreBlock,
  listTrackedFiles,
  type GeneratedIgnoreBlockAction,
  type ListTrackedFiles,
} from "./gitignore";

/** The command a user runs to regenerate. Not the one of Minsky's own checkout. */
export const REGENERATE_COMMAND = "minsky compile";

const PROJECT_CONFIG_PATH = ".minsky/config.yaml";
const LOCAL_CONFIG_PATH = ".minsky/config.local.yaml";

/**
 * What each compile target writes, relative to the project root. A folder ends in `/`.
 * `generated-outputs.test.ts` checks every folder and file against the target's own output path.
 */
export const TARGET_OUTPUT_PATHS: Readonly<Record<string, readonly string[]>> = {
  "claude-skills": [".claude/skills/"],
  "codex-skills": [".agents/skills/"],
  "cursor-rules-ts": [".cursor/rules/"],
  "claude.md": ["CLAUDE.md"],
  "agents.md": ["AGENTS.md"],
  "claude-rules": [".claude/rules/"],
  "claude-agents": [".claude/agents/"],
  "claude-hooks": [".claude/hooks/"],
  "codex-hooks": [".codex/hooks/", ".codex/hooks.json", ".codex/hooks.withheld.md"],
  "codex-agents": [".codex/agents/"],
};

/** The `.minsky/` folders a project may have, which are its own. */
const SOURCE_FOLDERS = ["rules", "skills", "agents", "hooks"] as const;
type SourceFolder = (typeof SOURCE_FOLDERS)[number];

export interface InitTargetChoice {
  /** The harness `init` runs for. */
  client: string;
  ruleFormat: "cursor" | "generic" | "minsky";
  /** Whether a `CLAUDE.md` that Minsky generated is there, which `claude.md` then maintains. */
  claudeMdGenerated: boolean;
  /** Which `.minsky/` source folders exist. A target without its folder is refused by compile. */
  sources: Record<SourceFolder, boolean>;
}

/**
 * The targets `init` declares for a harness, in compile order. The same choice `init` made before
 * the list existed for rules and skills. Under Claude Code also its agents and hooks, where the
 * project has such sources, as a compile without a list picks them.
 */
export function declaredTargetsForInit(choice: InitTargetChoice): string[] {
  const { client, sources } = choice;
  const wanted = new Set<string>();
  if (client === "claude-code") {
    if (sources.rules) {
      wanted.add("claude-rules");
      if (choice.claudeMdGenerated) wanted.add("claude.md");
    }
    if (sources.skills) wanted.add("claude-skills");
    if (sources.agents) wanted.add("claude-agents");
    if (sources.hooks) wanted.add("claude-hooks");
  }
  // Codex gets what `init` compiled for it before the list existed, and no more here.
  if (client === "codex" && sources.skills) wanted.add("codex-skills");
  if (sources.rules && (client === "cursor" || choice.ruleFormat === "cursor")) {
    wanted.add("cursor-rules-ts");
  }
  return COMPILE_TARGET_ORDER.filter((target) => wanted.has(target));
}

/**
 * The `compile.targets` list in a config text, or `undefined` when it has none that can be used.
 * For `init --overwrite`, which keeps a list the project already declares.
 */
export function declaredTargetsInConfigText(configText: string | null): string[] | undefined {
  if (configText === null) return undefined;
  try {
    const targets = (parseYaml(configText) as { compile?: { targets?: unknown } } | null)?.compile
      ?.targets;
    if (!Array.isArray(targets) || targets.length === 0) return undefined;
    return targets.every((target): target is string => typeof target === "string")
      ? targets
      : undefined;
  } catch {
    // intentional-swallow: the caller's merge of the same text refuses a config it cannot parse.
    return undefined;
  }
}

/**
 * A list the project already declares with the targets `init` compiles added, in compile order.
 * A name that is no target is kept at the end, so that the compile names it and refuses it.
 */
export function mergeDeclaredTargets(
  existing: readonly string[],
  forHarness: readonly string[]
): string[] {
  const all = new Set([...existing, ...forHarness]);
  return [
    ...COMPILE_TARGET_ORDER.filter((target) => all.has(target)),
    ...[...all].filter((target) => !COMPILE_TARGET_ORDER.includes(target)),
  ];
}

/** Which files are whose, as `init` and `setup` return and print it. */
export interface FileOwnershipReport {
  /** The project's own files and folders: committed. */
  ownFiles: string[];
  /** What Minsky generates from them: ignored by git, never committed. */
  generatedFiles: string[];
  /** Instruction files without Minsky's banner: the user's, left alone and not ignored. */
  leftAlone: string[];
  /**
   * Generated files that git tracks. Nothing was done to them. `null` when git could not say.
   */
  trackedGenerated: string[] | null;
  /** The generated paths that have tracked files under them, for the command that untracks. */
  trackedUnder: string[];
  ignoreBlock: GeneratedIgnoreBlockAction;
}

export interface OwnershipDeps {
  listTracked?: ListTrackedFiles;
}

/**
 * Writes the ignore block for the declared targets and reports which files are whose. A
 * `CLAUDE.md` or `AGENTS.md` without Minsky's banner is the user's file: it is not put into the
 * block. Tracked files are reported and left as they are.
 */
export async function recordGeneratedOutputs(
  repoPath: string,
  declared: readonly string[],
  fileSystem: FsLike,
  deps: OwnershipDeps = {}
): Promise<FileOwnershipReport> {
  const generatedFiles: string[] = [];
  const leftAlone: string[] = [];
  for (const target of COMPILE_TARGET_ORDER.filter((name) => declared.includes(name))) {
    const monolith = monolithicOutputName(target);
    if (monolith !== undefined) {
      const owner = await readMonolithicOwnership(path.join(repoPath, monolith), {
        readFile: (file, encoding) => fileSystem.readFile(file, encoding),
      });
      if (owner === "foreign" || owner === "unreadable") {
        leftAlone.push(monolith);
        continue;
      }
    }
    for (const output of TARGET_OUTPUT_PATHS[target] ?? []) {
      if (!generatedFiles.includes(output)) generatedFiles.push(output);
    }
  }

  const ignoreBlock = await ensureGeneratedIgnoreBlock(repoPath, generatedFiles, fileSystem);

  const trackedGenerated = await (deps.listTracked ?? listTrackedFiles)(repoPath, generatedFiles);
  const trackedUnder = generatedFiles.filter((output) =>
    (trackedGenerated ?? []).some((file) =>
      output.endsWith("/") ? file.startsWith(output) : file === output
    )
  );

  const ownFiles = [".gitignore", PROJECT_CONFIG_PATH];
  for (const folder of SOURCE_FOLDERS) {
    if (await fileSystem.exists(path.join(repoPath, ".minsky", folder))) {
      ownFiles.push(`.minsky/${folder}/`);
    }
  }

  return { ownFiles, generatedFiles, leftAlone, trackedGenerated, trackedUnder, ignoreBlock };
}

const TRACKED_SHOWN = 10;

/** The text of a report, one line per entry. Empty when nothing is generated. */
export function describeFileOwnership(report: FileOwnershipReport): string[] {
  if (report.generatedFiles.length === 0 && report.leftAlone.length === 0) return [];
  const indent = (entries: readonly string[]) => entries.map((entry) => `  ${entry}`);
  const lines = [
    "Your project's own files. Commit them:",
    ...indent(report.ownFiles),
    "Files Minsky generates from them. They are ignored by git (the marked block in " +
      ".gitignore): do not commit or edit them:",
    ...indent(report.generatedFiles),
    `Regenerate them with \`${REGENERATE_COMMAND}\` after you edit a file under .minsky/ and ` +
      `after you pull.`,
    `${LOCAL_CONFIG_PATH} holds this machine's settings and is not committed either.`,
  ];
  for (const file of report.leftAlone) {
    lines.push(
      `${file} has no Minsky banner, so it is your own file: it was not changed and is not ignored.`
    );
  }
  const tracked = report.trackedGenerated ?? [];
  if (tracked.length > 0) {
    const more = tracked.length - TRACKED_SHOWN;
    lines.push(
      `${tracked.length} generated file(s) are tracked by git, so the ignore block does not ` +
        `apply to them. Nothing was untracked or deleted:`,
      ...indent(tracked.slice(0, TRACKED_SHOWN)),
      ...(more > 0 ? [`  and ${more} more`] : []),
      "To stop tracking them (the files stay on disk), run:",
      `  git rm -r --cached -- ${report.trackedUnder.map((p) => p.replace(/\/$/, "")).join(" ")}`,
      '  git commit -m "Stop tracking files generated by Minsky"',
      "Whether to do that is your project's decision."
    );
  }
  return lines;
}

/** One thing that went wrong in a compile: what, and why. */
export interface CompileFailure {
  subject: string;
  reason: string;
}

/**
 * What `setup` did about the generated files.
 *
 * - `compiled`: every declared target was compiled and a check found the outputs current.
 * - `failed`: the compile threw, left a source out, or left an output out of date. `failures`
 *   names each with its reason. Files written before the failure are still listed.
 * - `no-declared-targets`: the project's config has no `compile.targets`, so nothing was
 *   compiled and `.gitignore` was not touched, as before the list existed.
 * - `minsky-source-checkout`: Minsky's own repository; nothing was done.
 */
export interface DeclaredCompileOutcome {
  status: "compiled" | "failed" | "no-declared-targets" | "minsky-source-checkout";
  targets: string[];
  filesWritten: string[];
  failures: CompileFailure[];
  skippedSources: SkippedSource[];
}

/** The part of a compile result this module reads. */
export interface DeclaredCompileResult {
  filesWritten: string[];
  skippedSources?: SkippedSource[];
  stale?: boolean;
  staleFile?: string;
  targets?: { target: string; stale?: boolean; staleFile?: string }[];
}

export interface DeclaredCompileDeps {
  readDeclared?: (repoPath: string) => Promise<string[] | undefined>;
  /** The compile of every declared target; with `check`, the comparison that writes nothing. */
  compile?: (repoPath: string, check: boolean) => Promise<DeclaredCompileResult>;
}

const compileDeclared = (repoPath: string, check: boolean): Promise<DeclaredCompileResult> =>
  runMinskyCompile({ workspacePath: repoPath, ...(check ? { check: true } : {}) });

/**
 * Compiles the targets a project declares, the way `minsky compile` does, and then checks that
 * the outputs are current. Never throws: what went wrong comes back in `failures`.
 */
export async function compileDeclaredTargets(
  repoPath: string,
  deps: DeclaredCompileDeps = {}
): Promise<DeclaredCompileOutcome> {
  const compile = deps.compile ?? compileDeclared;
  const failed = (
    targets: string[],
    filesWritten: string[],
    failures: CompileFailure[],
    skippedSources: SkippedSource[] = []
  ): DeclaredCompileOutcome => ({
    status: "failed",
    targets,
    filesWritten,
    failures,
    skippedSources,
  });

  let targets: string[];
  try {
    const declared = await (deps.readDeclared ?? readDeclaredCompileTargets)(repoPath);
    if (declared === undefined) {
      return {
        status: "no-declared-targets",
        targets: [],
        filesWritten: [],
        failures: [],
        skippedSources: [],
      };
    }
    targets = declared;
  } catch (error) {
    return failed([], [], [{ subject: PROJECT_CONFIG_PATH, reason: getErrorMessage(error) }]);
  }

  let written: DeclaredCompileResult;
  try {
    written = await compile(repoPath, false);
  } catch (error) {
    return failed(targets, [], [{ subject: "compile", reason: getErrorMessage(error) }]);
  }
  const skippedSources = written.skippedSources ?? [];
  const failures: CompileFailure[] = skippedSources.map((source) => ({
    subject: `${source.kind} ${source.name}`,
    reason: source.reason,
  }));

  // A compile can end without an error and still leave an output missing or out of date. The
  // comparison is the one `minsky compile --check` runs.
  if (failures.length === 0) {
    try {
      const checked = await compile(repoPath, true);
      const stale = (checked.targets ?? [{ target: targets.join(", "), ...checked }]).filter(
        (target) => target.stale
      );
      for (const target of stale) {
        failures.push({
          subject: target.target,
          reason: `not current after the compile${target.staleFile ? `: ${target.staleFile}` : ""}`,
        });
      }
    } catch (error) {
      failures.push({ subject: "compile --check", reason: getErrorMessage(error) });
    }
  }

  return failures.length > 0
    ? failed(targets, written.filesWritten, failures, skippedSources)
    : { status: "compiled", targets, filesWritten: written.filesWritten, failures, skippedSources };
}

/** What `setup` did about the generated files, with the text it prints. */
export interface GeneratedOutputsResult {
  compile: DeclaredCompileOutcome;
  /** Absent when no target is declared, and when the report could not be made. */
  fileOwnership?: FileOwnershipReport;
  lines: string[];
}

export interface GenerateDeclaredOutputsDeps extends DeclaredCompileDeps, OwnershipDeps {
  fileSystem?: FsLike;
  isMinskySourceCheckout?: (repoPath: string) => boolean;
}

/**
 * The step `setup` runs for an existing project: compile what it declares, write the ignore
 * block, and say which files are whose. Never throws.
 *
 * Minsky's own source checkout is left alone: its files are generated by the checkout's own
 * command line (`./run-checkout-compile`), and its `.gitignore` is not this step's to change.
 */
export async function generateDeclaredOutputs(
  repoPath: string,
  deps: GenerateDeclaredOutputsDeps = {}
): Promise<GeneratedOutputsResult> {
  if ((deps.isMinskySourceCheckout ?? isMinskySourceCheckout)(repoPath)) {
    return {
      compile: {
        status: "minsky-source-checkout",
        targets: [],
        filesWritten: [],
        failures: [],
        skippedSources: [],
      },
      lines: [],
    };
  }
  const compile = await compileDeclaredTargets(repoPath, deps);
  const lines = describeDeclaredCompile(compile);
  if (compile.targets.length === 0) return { compile, lines };
  try {
    const fileOwnership = await recordGeneratedOutputs(
      repoPath,
      compile.targets,
      deps.fileSystem ?? createRealFs(),
      deps
    );
    return { compile, fileOwnership, lines: [...lines, ...describeFileOwnership(fileOwnership)] };
  } catch (error) {
    return {
      compile,
      lines: [
        ...lines,
        `Could not write the block of generated files into .gitignore: ${getErrorMessage(error)}. ` +
          `The files Minsky generates from .minsky/ are not meant to be committed.`,
      ],
    };
  }
}

/** What `setup` says about its compile. */
export function describeDeclaredCompile(outcome: DeclaredCompileOutcome): string[] {
  if (outcome.status === "minsky-source-checkout") return [];
  if (outcome.status === "no-declared-targets") {
    return [
      `This project declares no compile targets (compile.targets in ${PROJECT_CONFIG_PATH}), so ` +
        `setup generated no files and left .gitignore as it is. \`${REGENERATE_COMMAND}\` ` +
        `writes them; \`minsky init --overwrite\` declares the list.`,
    ];
  }
  if (outcome.status === "compiled") {
    return [
      `Generated ${outcome.filesWritten.length} file(s) from .minsky/ ` +
        `(${outcome.targets.join(", ")}).`,
    ];
  }
  const kinds = [...new Set(outcome.skippedSources.map((source) => source.kind))];
  return [
    "Generating the files from .minsky/ FAILED. The files your agent reads may be missing or " +
      "out of date:",
    ...(outcome.skippedSources.length > 0
      ? outcome.skippedSources.map((source) => `  - ${describeSkippedSource(source)}`)
      : outcome.failures.map((failure) => `  - ${failure.subject}: ${failure.reason}`)),
    ...kinds.map((kind) => LEFT_OUT_CONSEQUENCE[kind]),
    `Repair what is named above, then run: ${REGENERATE_COMMAND}`,
  ];
}
