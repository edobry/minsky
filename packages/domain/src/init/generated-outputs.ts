/**
 * Which files of a project are its own and which Minsky generates, for `init` and `setup`.
 *
 * The files compiled from `.minsky/` are not committed: they are written on each machine and
 * ignored by git. This module holds the three things both commands need for that: the list of
 * compile targets a project declares at `init`, the files those targets wrote (for the marked
 * block in `.gitignore`), and the text that tells the user which files to commit.
 *
 * Ownership is decided file by file, never by folder. `.claude/rules/` and `.claude/skills/`
 * hold hand-written files beside generated ones, so a folder line in `.gitignore` would hide
 * the user's own files, and a command on the folder would untrack them. A file counts as
 * generated when this run's compile wrote it, or when it carries the exact banner the target
 * for its place writes, where that target writes it (`./minsky-output-marks`). Another tool's
 * marker, the words "do not edit directly", or merely existing at an output path, do not count.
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
import {
  MONOLITHIC_TARGET_OUTPUTS,
  readMonolithicOwnership,
} from "../compile/monolithic-ownership";
import { MINSKY_OUTPUT_MARKS, type MinskyOutputMark } from "./minsky-output-marks";
import {
  LEFT_OUT_CONSEQUENCE,
  isMinskySourceCheckout,
  type SkippedSource,
} from "../compile/run-checkout-compile";
import { createRealFs } from "../interfaces/real-fs";
import {
  GENERATED_BLOCK_END,
  LOCAL_CONFIG_GITIGNORE_ENTRY,
  ensureGeneratedIgnoreBlock,
  generatedBlockPaths,
  listTrackedFiles,
  probePathIgnored,
  type GeneratedIgnoreBlockAction,
  type ListTrackedFiles,
  type ProbePathIgnored,
} from "./gitignore";
import { safeShellQuote } from "@minsky/shared/exec";

/** The command a user runs to regenerate. Not the one of Minsky's own checkout. */
export const REGENERATE_COMMAND = "minsky compile";

const PROJECT_CONFIG_PATH = ".minsky/config.yaml";
const AGENTS_FILE = MONOLITHIC_TARGET_OUTPUTS["agents.md"];
/** May hold a person's part beside Minsky's, so that the compile wrote one says nothing. */
const SHARED_FILES: readonly string[] = [".agents/hooks.json"];
/** Each decides whether any of Minsky's checks run in its app. */
const HOOK_LISTS: readonly string[] = [".codex/hooks.json", ".agents/hooks.json"];

/**
 * Where each compile target writes, relative to the project root. A folder ends in `/`.
 * `generated-outputs.test.ts` checks every folder and file against the target's own output path.
 */
export const TARGET_OUTPUT_PATHS: Readonly<Record<string, readonly string[]>> = {
  "claude-skills": [".claude/skills/"],
  "codex-skills": [".agents/skills/"],
  "cursor-rules-ts": [".cursor/rules/"],
  "claude.md": ["CLAUDE.md"],
  "agents.md": [AGENTS_FILE],
  "claude-rules": [".claude/rules/"],
  "claude-agents": [".claude/agents/"],
  "claude-hooks": [".claude/hooks/"],
  "cursor-hooks": [".cursor/hooks.json", ".cursor/hooks/", ".cursor/hooks.withheld.md"],
  "codex-hooks": [".codex/hooks/", ".codex/hooks.json", ".codex/hooks.withheld.md"],
  "codex-agents": [".codex/agents/"],
  "antigravity-rules": [".agents/rules/"],
  "antigravity-hooks": [
    ".agents/hooks.json",
    ".agents/minsky-hooks.json",
    ".agents/minsky-hook.sh",
  ],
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
 * Derive targets from installed sources. A Codex project that already chose its outputs
 * keeps the list, including omissions. Only an explicit Cursor request adds that output.
 */
export function declaredTargetsForInit(
  choice: InitTargetChoice,
  existing: readonly string[] = []
): string[] {
  const { client, sources } = choice;
  if (client === "codex" && existing.length > 0) {
    return choice.ruleFormat === "cursor"
      ? mergeDeclaredTargets(existing, ["cursor-rules-ts"])
      : [...existing];
  }
  const wanted = new Set<string>();
  if (client === "claude-code") {
    if (sources.rules) {
      wanted.add("claude-rules");
      if (choice.claudeMdGenerated) wanted.add("claude.md");
    }
    if (sources.skills) wanted.add("claude-skills");
    if (sources.agents) wanted.add("claude-agents");
    if (sources.hooks) {
      wanted.add("claude-hooks");
      wanted.add("cursor-hooks");
    }
  }
  if (client === "codex") {
    if (sources.skills) wanted.add("codex-skills");
    if (sources.rules && choice.ruleFormat === "minsky") wanted.add("agents.md");
  }
  if (sources.rules && (client === "cursor" || choice.ruleFormat === "cursor")) {
    wanted.add("cursor-rules-ts");
  }
  if (sources.hooks && client === "cursor") wanted.add("cursor-hooks");
  return mergeDeclaredTargets(existing, [...wanted]);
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
  /** Every file Minsky generated, by name: ignored by git, never committed. */
  generatedFiles: string[];
  /** The same files counted by the place they are written to, for the printed text. */
  generatedIn: { path: string; files: number }[];
  /**
   * Files in those places that Minsky did not generate: the user's own. Not ignored, and in
   * neither list above. An instruction file without Minsky's banner is one of them.
   */
  handWritten: string[];
  /**
   * Generated files that git tracks. Nothing was done to them. `null` when git could not say.
   */
  trackedGenerated: string[] | null;
  ignoreBlock: GeneratedIgnoreBlockAction;
  /** The line of `.gitignore` where a damaged block starts. The file was then not changed. */
  damagedBlockLine?: number;
  /** Whether git ignores the machine-local config file. `null` when git could not say. */
  localConfigIgnored: boolean | null;
}

export interface OwnershipDeps {
  listTracked?: ListTrackedFiles;
  isIgnored?: ProbePathIgnored;
  /** The files this run's compile wrote, absolute or relative to the project. */
  written?: readonly string[];
  /**
   * The compile did not finish, so `written` does not name every generated file. A file the
   * block already lists then stays listed: a failed compile must not make git show files that
   * an earlier run generated.
   */
  incomplete?: boolean;
}

/** Every file under a folder, relative to the project root. None when the folder is not there. */
async function filesUnder(repoPath: string, folder: string, fileSystem: FsLike): Promise<string[]> {
  let names: string[];
  try {
    names = await fileSystem.readdir(path.join(repoPath, folder));
  } catch {
    // intentional-swallow: a folder that is not there holds no files.
    return [];
  }
  const found: string[] = [];
  for (const name of names.sort()) {
    const relative = `${folder}${name}`;
    let isFolder = false;
    try {
      isFolder = (await fileSystem.stat(path.join(repoPath, relative))).isDirectory();
    } catch {
      // intentional-swallow: an entry that cannot be read is no generated file.
      continue;
    }
    if (isFolder) found.push(...(await filesUnder(repoPath, `${relative}/`, fileSystem)));
    else found.push(relative);
  }
  return found;
}

async function carriesMinskyMark(
  file: string,
  mark: MinskyOutputMark | undefined,
  fileSystem: FsLike
): Promise<boolean> {
  if (mark === undefined) return false;
  try {
    return mark(await fileSystem.readFile(file, "utf-8"));
  } catch {
    // intentional-swallow: a file that cannot be read is not shown to be Minsky's.
    return false;
  }
}

/**
 * Writes the ignore block for the files the declared targets generated and reports which files
 * are whose. Hand-written files in the same folders, and a `CLAUDE.md` or `AGENTS.md` without
 * Minsky's banner, are the user's: they are not put into the block. Tracked files are reported
 * and left as they are.
 */
export async function recordGeneratedOutputs(
  repoPath: string,
  declared: readonly string[],
  fileSystem: FsLike,
  deps: OwnershipDeps = {}
): Promise<FileOwnershipReport> {
  const written = new Set(
    (deps.written ?? []).map((file) =>
      (path.isAbsolute(file) ? path.relative(repoPath, file) : file).split(path.sep).join("/")
    )
  );
  if (deps.incomplete) {
    const gitignorePath = path.join(repoPath, ".gitignore");
    const listed = (await fileSystem.exists(gitignorePath))
      ? generatedBlockPaths(await fileSystem.readFile(gitignorePath, "utf8"))
      : [];
    for (const file of listed) written.add(file);
  }
  const generatedFiles: string[] = [];
  const generatedIn: { path: string; files: number }[] = [];
  const handWritten: string[] = [];
  const places = COMPILE_TARGET_ORDER.filter((name) => declared.includes(name)).flatMap(
    (target) => [...(TARGET_OUTPUT_PATHS[target] ?? [])]
  );

  // One rule for every place, a folder or a single file: a file is Minsky's when this run's
  // compile wrote it, or when it carries the mark the place's target writes. That a file
  // exists, or sits where a target would write, says nothing about whose it is.
  for (const place of places) {
    const before = generatedFiles.length;
    const candidates = place.endsWith("/")
      ? await filesUnder(repoPath, place, fileSystem)
      : (await fileSystem.exists(path.join(repoPath, place)))
        ? [place]
        : [];
    for (const file of candidates) {
      if (generatedFiles.includes(file) || handWritten.includes(file)) continue;
      // A project can replace AGENTS.md between compile and verification. Neither
      // the earlier write nor an old ignore block proves we still own this file.
      const filePath = path.join(repoPath, file);
      const ours =
        file === AGENTS_FILE
          ? (await readMonolithicOwnership(filePath, fileSystem)) === "generated"
          : (written.has(file) && !SHARED_FILES.includes(file)) ||
            (await carriesMinskyMark(filePath, MINSKY_OUTPUT_MARKS[place], fileSystem));
      (ours ? generatedFiles : handWritten).push(file);
    }
    const files = generatedFiles.length - before;
    if (files > 0) generatedIn.push({ path: place, files });
  }

  const block = await ensureGeneratedIgnoreBlock(repoPath, generatedFiles, fileSystem);

  const trackedGenerated = await (deps.listTracked ?? listTrackedFiles)(repoPath, generatedFiles);

  const ownFiles = [".gitignore", PROJECT_CONFIG_PATH];
  for (const folder of SOURCE_FOLDERS) {
    if (await fileSystem.exists(path.join(repoPath, ".minsky", folder))) {
      ownFiles.push(`.minsky/${folder}/`);
    }
  }

  return {
    ownFiles,
    generatedFiles,
    generatedIn,
    handWritten,
    // Only files that are in the list: git is asked by name, and a name is all it may return.
    trackedGenerated:
      trackedGenerated === null
        ? null
        : trackedGenerated.filter((file) => generatedFiles.includes(file)),
    ignoreBlock: block.action,
    ...(block.damagedAtLine !== undefined ? { damagedBlockLine: block.damagedAtLine } : {}),
    localConfigIgnored: await (deps.isIgnored ?? probePathIgnored)(
      repoPath,
      LOCAL_CONFIG_GITIGNORE_ENTRY
    ),
  };
}

const HAND_WRITTEN_SHOWN = 10;

function describeLocalConfig(ignored: boolean | null): string {
  if (ignored === true) {
    return `${LOCAL_CONFIG_GITIGNORE_ENTRY} holds this machine's settings. Git ignores it here.`;
  }
  if (ignored === false) {
    return (
      `${LOCAL_CONFIG_GITIGNORE_ENTRY} holds this machine's settings and can hold your database ` +
      `password. Git does NOT ignore it here: add it to .gitignore before you commit.`
    );
  }
  return (
    `${LOCAL_CONFIG_GITIGNORE_ENTRY} holds this machine's settings and is not meant to be ` +
    `committed. Git could not say whether it is ignored here.`
  );
}

/** The text of a report, one line per entry. Empty when there is nothing to say. */
export function describeFileOwnership(report: FileOwnershipReport): string[] {
  const indent = (entries: readonly string[]) => entries.map((entry) => `  ${entry}`);
  const lines: string[] = [];

  if (report.damagedBlockLine !== undefined) {
    lines.push(
      `.gitignore was NOT changed: line ${report.damagedBlockLine} is a marker of Minsky's block ` +
        `of generated files, but the block's start and end lines do not pair up, so where it ` +
        `ends is unknown. Restore the end line "${GENERATED_BLOCK_END}" after the block's last ` +
        `path, or delete the marker lines, then run this command again. Until then the ` +
        `generated files below may not be ignored.`
    );
  }
  if (report.ignoreBlock === "removed") {
    lines.push("No generated file is left, so Minsky's block was removed from .gitignore.");
  }

  if (report.generatedFiles.length > 0) {
    const count = (files: number) => (files === 1 ? "" : ` (${files} files)`);
    lines.push(
      "Your project's own files. Commit them:",
      ...indent(report.ownFiles),
      `Files Minsky generates from them (${report.generatedFiles.length}). Each is ignored by ` +
        `git, by name, in the marked block of .gitignore: do not commit or edit them:`,
      ...indent(report.generatedIn.map((place) => `${place.path}${count(place.files)}`)),
      `Regenerate them with \`${REGENERATE_COMMAND}\` after you edit a file under .minsky/ and ` +
        `after you pull. After adding a rule or a skill, run \`minsky setup\` once more, so ` +
        `that its new file is ignored too.`
    );
  }
  if (report.handWritten.length > 0) {
    const more = report.handWritten.length - HAND_WRITTEN_SHOWN;
    lines.push(
      `${report.handWritten.length} file(s) there were not written by this run and do not ` +
        `carry Minsky's banner, so they are treated as your own: not changed, not ignored, and ` +
        `in neither list:`,
      ...indent(report.handWritten.slice(0, HAND_WRITTEN_SHOWN)),
      ...(more > 0 ? [`  and ${more} more`] : [])
    );
  }
  if (lines.length === 0) return [];
  lines.push(describeLocalConfig(report.localConfigIgnored));

  if (report.trackedGenerated === null) {
    if (report.generatedFiles.length > 0) {
      lines.push(
        "Whether git tracks any of the generated files could not be checked (no repository " +
          "here, or git failed). If some are tracked, the ignore block does not apply to them."
      );
    }
  } else if (report.trackedGenerated.length > 0) {
    lines.push(
      `${report.trackedGenerated.length} generated file(s) are tracked by git, so the ignore ` +
        `block does not apply to them. Nothing was untracked or deleted. To stop tracking ` +
        `exactly these files (they stay on disk), run:`,
      `  git rm --cached -- ${report.trackedGenerated.map(safeShellQuote).join(" ")}`,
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
  skippedForeignOutputs?: { path: string; reason: string }[];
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

  // The compiler deliberately omits user-owned files from the staleness check.
  // A skipped AGENTS.md means Codex lacks the declared rules, even if skills compiled. A skipped
  // hook list means that no check runs in its app.
  const noteProtectedFiles = (result: DeclaredCompileResult): void => {
    for (const { path: file, reason } of result.skippedForeignOutputs ?? []) {
      const name = path.isAbsolute(file) ? path.relative(repoPath, file) : file;
      if (name === AGENTS_FILE || HOOK_LISTS.includes(name)) {
        failures.push({ subject: name, reason });
      }
    }
  };
  noteProtectedFiles(written);

  // A compile can end without an error and still leave an output missing or out of date. The
  // comparison is the one `minsky compile --check` runs.
  if (failures.length === 0) {
    try {
      const checked = await compile(repoPath, true);
      noteProtectedFiles(checked);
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
      { ...deps, written: compile.filesWritten, incomplete: compile.status === "failed" }
    );
    // A successful comparison predates this last ownership check. Never announce
    // success for a guide that disappeared or changed owners in between.
    if (
      compile.status === "compiled" &&
      compile.targets.includes("agents.md") &&
      !fileOwnership.generatedFiles.includes(AGENTS_FILE)
    ) {
      const reason = fileOwnership.handWritten.includes(AGENTS_FILE)
        ? "The guide is no longer managed by Minsky. Keep it, or move it aside before setup."
        : "The generated guide disappeared before setup finished. Run setup again.";
      const failed: DeclaredCompileOutcome = {
        ...compile,
        status: "failed",
        failures: [{ subject: AGENTS_FILE, reason }],
      };
      return {
        compile: failed,
        fileOwnership,
        lines: [...describeDeclaredCompile(failed), ...describeFileOwnership(fileOwnership)],
      };
    }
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
    ...outcome.failures.map((failure) => `  - ${failure.subject}: ${failure.reason}`),
    ...kinds.map((kind) => LEFT_OUT_CONSEQUENCE[kind]),
    `Repair what is named above, then run: ${REGENERATE_COMMAND}`,
  ];
}
