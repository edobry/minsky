/**
 * Compile Pipeline Types
 *
 * Shared interfaces for the Minsky compile pipeline. Targets read TypeScript
 * definition modules and emit harness-specific output files.
 */

import type { MemoryLoadingMode } from "../configuration/schemas/memory";
import type { SizeBudget } from "./size-budget";
import type { SkippedSource } from "./run-checkout-compile";

export interface MinskyTargetOptions {
  /** Per-check map from successfully rendered source paths to the output paths used.
   * The service supplies a fresh map to the dry run and its staleness comparison. */
  renderedBySource?: Map<string, string>;
  /** Override output directory (default: target-specific) */
  outputPath?: string;
  /**
   * When true, compute output without writing files.
   * Targets MUST populate `content` and/or `contentsByPath` on the result.
   */
  dryRun?: boolean;
  /**
   * Controls whether the memory-usage directive is emitted in `claude.md`
   * (mt#2992, threaded from the legacy `TargetOptions.memoryLoadingMode`).
   * - `"on_demand"` (default): emit the directive so the agent calls
   *   `memory_search`.
   * - `"legacy"`: suppress the directive; relies on the MEMORY.md preamble
   *   loader.
   * Only the `claude.md` target reads this — other targets ignore it.
   */
  memoryLoadingMode?: MemoryLoadingMode;
  /**
   * Per-call override of a target's default size budget (mt#2802, threaded
   * into the new pipeline in mt#2992). Either field may be supplied
   * independently; an absent field falls back to the target's default. Only
   * `claude.md` and `agents.md` currently enforce a size budget — other
   * targets ignore this option.
   */
  sizeBudget?: Partial<SizeBudget>;
}

export type { SkippedSource };

export interface MinskyCompileResult {
  /** Target identifier */
  target: string;
  /** Absolute paths of files written (or would-be-written in dry-run) */
  filesWritten: string[];
  /** Names of definitions successfully compiled */
  definitionsIncluded: string[];
  /** Names of definitions skipped (e.g. validation failure) */
  definitionsSkipped: string[];
  /**
   * Human-readable reason per skip, in the same order the skips occurred (mt#3119).
   *
   * `definitionsSkipped` carries NAMES, which makes a skip countable but not diagnosable — and
   * the reasons already exist: every skip site builds a message and hands it to `SkipLogFn`.
   * That sink defaults to `log.warn`, which the CLI discards (`resolveDiagnosticSink` returns
   * `"discard"` for a `one-shot-command`, and `src/cli.ts` declares that role), so the reason
   * was written and thrown away on every real invocation.
   *
   * Carried on the RESULT rather than fixed by re-pointing the default sink, deliberately:
   * `log.cli` writes to the command's own stdout, which is correct for the CLI and wrong for a
   * stdio-transport MCP process. Returning the reasons lets each renderer decide, and a caller
   * that forgets to print them still gets `definitionsSkipped`.
   */
  skipReasons?: string[];
  /**
   * The sources that could not be read and were left out, each with why. Only a source that is
   * broken: one that cannot be read, imported or validated, or that is ambiguous. Not a rule
   * that a target did not select (`definitionsSkipped`), and not an agent a harness cannot
   * express. Its output is not written. What becomes of an older output differs by kind: see
   * `LEFT_OUT_CONSEQUENCE`. One unreadable rule keeps every file generated from rules as it was.
   *
   * `skipReasons` holds the same events as printed lines. This list is for a caller that has to
   * act on them: the compile ends without an error, so the exit code does not say it.
   * A run over several targets lists each source once.
   */
  skippedSources?: SkippedSource[];
  /**
   * Monolithic outputs this run REFUSED to write because they are the user's
   * own file, not Minsky's (mt#4986).
   *
   * Distinct from `skipReasons`, which explains why individual RULES were left
   * out of an output that was still written. This says a whole OUTPUT FILE was
   * left alone. The path is deliberately absent from `filesWritten` — reporting
   * a file we declined to write as written is the false-completion class this
   * task exists in.
   *
   * Carried on the result rather than logged, for the same reason `skipReasons`
   * is (see above): the CLI discards `log.warn`, so a reason written to it is
   * written and thrown away on every real invocation — and silence here
   * reproduces the original defect in a quieter form.
   */
  skippedForeignOutputs?: { path: string; reason: string }[];
  /**
   * Per-file outputs that existed WITHOUT a generation banner and were written
   * anyway because the run carried `--overwrite` (mt#5065).
   *
   * The complement of `skippedForeignOutputs`: that field records a refusal,
   * this one records a replacement the operator explicitly asked for. Kept
   * separate from `filesWritten` (where these paths ALSO appear) so a caller
   * can tell "regenerated our own file" from "replaced someone else's on
   * request" — the distinction that was invisible before the guard existed.
   */
  foreignOverwritten?: string[];
  /**
   * Dry-run content.
   * - Single-file targets: the full file content.
   * - Multi-file targets: a concatenated summary (for display only).
   * Use `contentsByPath` for per-file comparison.
   */
  content?: string;
  /**
   * Per-file content map for multi-file targets in dry-run mode.
   * Keys are absolute file paths matching `filesWritten`.
   */
  contentsByPath?: Map<string, string>;
}

/**
 * Injectable fs subset used by staleness checks and target writes.
 *
 * Keeps the real `fs/promises` out of unit-test hot paths — tests
 * inject a fake object satisfying this interface instead.
 *
 * Pattern: `realFs as MinskyCompileFsDeps` at the call site.
 * See src/domain/rules/operations/migration-operations.ts:30 for precedent.
 */
export interface MinskyCompileFsDeps {
  readFile(path: string, encoding: "utf-8"): Promise<string>;
  writeFile(path: string, data: string, encoding: "utf-8"): Promise<void>;
  mkdir(path: string, options: { recursive: boolean }): Promise<string | undefined>;
  readdir(path: string): Promise<string[]>;
  access(path: string): Promise<void>;
  /** Set file permissions (mode). Used by claude-hooks to enforce 0o755. */
  chmod(path: string, mode: number): Promise<void>;
  /**
   * Remove a file. OPTIONAL (mt#2992) — only `claude-rules`'s stale-file
   * removal needs it; kept optional rather than required so the fake-fs
   * fixtures in the other new-pipeline targets' existing tests
   * (claude-skills/claude-agents/cursor-rules-ts/claude-hooks) don't need to
   * grow an unused method just to keep satisfying this interface.
   */
  unlink?(path: string): Promise<void>;
  /** Report a refused recovery or retirement alongside regular output refusals. */
  reportDestinationSkip?(path: string, reason: string): void;
  /** Codex only retires files under real directories, never through symbolic links. */
  lstat?(path: string): Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    dev?: number | bigint;
    ino?: number | bigint;
  }>;
}

/**
 * A compile target transforms TypeScript definition modules into
 * harness-specific output files.
 */
export interface MinskyCompileTarget {
  /** Machine identifier, e.g. "claude-skills" */
  id: string;
  /** Human-readable display name, e.g. "Claude Skills" */
  displayName: string;

  /**
   * When true, the output directory is shared with hand-authored content (e.g.
   * `.claude/skills/` contains both compiled and hand-authored SKILL.md files),
   * so orphan detection during --check is skipped to avoid false positives.
   * Default: false (the target exclusively owns its output directory).
   */
  sharedOutputDirectory?: boolean;

  /**
   * Files on disk that a compile would remove, which `--check` therefore reports as stale. For a
   * target with a shared output directory, where no orphan detection runs. `expected` is what
   * {@link listOutputFiles} returned.
   */
  listLeftoverFiles?(
    expected: readonly string[],
    options: MinskyTargetOptions,
    workspacePath: string,
    fsDeps: MinskyCompileFsDeps
  ): Promise<string[]>;

  /** Returns the default output directory for this target. */
  defaultOutputPath(workspacePath: string): string;

  /**
   * Compile all definitions under workspacePath and write output files.
   * When fsDeps is provided the target uses it instead of real fs (test seam).
   *
   * Targets may also accept `{ dryRun: true }` mixed into options — when
   * dryRun is true they must NOT write files and MUST populate `content`
   * and/or `contentsByPath` on the result for staleness comparison.
   */
  compile(
    options: MinskyTargetOptions,
    workspacePath: string,
    fsDeps?: MinskyCompileFsDeps
  ): Promise<MinskyCompileResult>;

  /**
   * Return the list of all output file paths this target would produce.
   * Used for staleness detection in --check mode.
   */
  listOutputFiles(
    options: MinskyTargetOptions,
    workspacePath: string,
    fsDeps?: MinskyCompileFsDeps
  ): Promise<string[]>;
}
