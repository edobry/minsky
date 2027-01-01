/**
 * claude-hooks compile auto-regeneration (mt#2977).
 *
 * Extracted from `pre-commit.ts` (which is over the max-lines ceiling) as a
 * sibling module — the same split the Dockerfile workspace-COPY regen uses
 * (`workspace-copy-detector.ts`). `pre-commit.ts`'s
 * `runClaudeHooksCompileRegen` is a thin wrapper that injects its
 * `this`-bound git runner + logger.
 *
 * Behavior: when a commit stages `.minsky/hooks/` sources, regenerate
 * `.claude/hooks/*` and re-stage the changed files — the same auto-fix-and-restage
 * shape as the completion-manifest (Step 1b) and Dockerfile workspace-COPY
 * (Step 3c) steps — instead of the block-on-drift shape `runCompileCheck` uses
 * for the sibling targets. Editing a hook source no longer requires a manual
 * `compile --target claude-hooks` + re-commit.
 */
import { existsSync } from "fs";
import { join } from "path";
import type { HookResult } from "./pre-commit";
import { codexHookTrustNotice } from "./codex-hook-trust-notice";

/**
 * True iff any staged file lives under the claude-hooks source tree
 * (`.minsky/hooks/`). This is the gate for the regen (mt#2977 SC#2/AT#2): a
 * commit that doesn't touch hook SOURCES pays no compile cost. A hand-edited
 * `.claude/hooks/` output with an untouched source is caught by the RETAINED
 * block-on-drift check in `runCompileCheck` (Step 9b), not by this gate (PR
 * #2223 review) — this gate stays source-only so an output-only stage does not
 * trigger a compile. Pure + exported for unit testing.
 */
export function claudeHooksCompileAffected(stagedFiles: string[]): boolean {
  return stagedFiles.some((f) => f.startsWith(".minsky/hooks/"));
}

const CODEX_HOOK_LIST = ".codex/hooks.json";
const CODEX_HOOK_LIST_OUTPUTS = [CODEX_HOOK_LIST, ".codex/hooks.withheld.md"];

/** What the Codex hook list is made from, besides the scripts it names. */
const CODEX_HOOK_LIST_SOURCES = [
  ".claude/settings.json",
  "packages/domain/src/compile/targets/codex-hook-contract.ts",
  "packages/domain/src/compile/targets/codex-hook-policy.ts",
  "packages/domain/src/compile/targets/codex-hook-manifest.ts",
];

const CURSOR_HOOK_LIST_SOURCES = [
  ".claude/settings.json",
  "packages/domain/src/compile/grok-hook-adapter.ts",
  "packages/domain/src/compile/grok-hook-adapter.txt",
  "packages/domain/src/compile/targets/cursor-hook-manifest.ts",
  "packages/domain/src/compile/targets/cursor-hooks.ts",
];

/**
 * Log which Codex entries this commit switches off. Advisory: a git or parse
 * failure is logged and never fails the commit.
 */
async function logCodexTrustNotice({ runGit, logLine }: ClaudeHooksRegenDeps): Promise<void> {
  try {
    const committed = await runGit(["show", `HEAD:${CODEX_HOOK_LIST}`]).catch(
      () => null // intentional-swallow: the list is not in HEAD yet, so every entry is new
    );
    const notice = codexHookTrustNotice(committed, await runGit(["show", `:${CODEX_HOOK_LIST}`]));
    if (notice) logLine(notice);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logLine(`ℹ️ Could not tell which Codex hook entries changed: ${errMsg}`);
  }
}

/**
 * Build the failure result for a claude-hooks compile-regeneration error
 * (mt#2977). Mirrors `classifyDockerfileWorkspaceCopyRegenError`: the regen
 * always runs `compile --target claude-hooks` (never `--check`), so ANY thrown
 * error means the compile command itself failed — re-running the commit will
 * not help until the compile error is fixed (this is NOT ordinary staleness).
 * Pure + exported for unit testing.
 */
export function classifyCompileHooksRegenError(error: unknown): {
  logLines: string[];
  message: string;
} {
  const execError = error as { stdout?: string; stderr?: string };
  // `||` after the first `.trim()`: an EMPTY-string stderr must fall through to
  // stdout (mirrors the sibling classifiers in pre-commit.ts).
  const detail = (execError.stderr ?? "").trim() || (execError.stdout ?? "").trim();
  const errorDetail = detail || (error instanceof Error ? error.message : String(error));
  const logLines = [
    "❌ claude-hooks compile regeneration failed:",
    ...errorDetail.split("\n").map((line) => `   ${line}`),
    "💡 Fix the compile error above and retry the commit. This is a compile failure, " +
      "not staleness — re-running the commit will NOT help until the compile error is fixed.",
  ];
  return {
    logLines,
    message: `claude-hooks compile regeneration failed: ${errorDetail.split("\n")[0]}`,
  };
}

/** Injected dependencies (the `this`-bound git runner + logger from PreCommitHook). */
export interface ClaudeHooksRegenDeps {
  projectRoot: string;
  /** Run `git <args>` and return stdout (PreCommitHook.runGitArgv). */
  runGit: (args: string[]) => Promise<string>;
  /** Emit a CLI log line (log.cli). */
  logLine: (line: string) => void;
  /** Run a shell command (execAsync) — injected so the orchestration is unit-testable. */
  exec: (command: string, options: { cwd: string; timeout: number }) => Promise<unknown>;
  /** Whether a path exists. */
  exists?: (path: string) => boolean;
}

/**
 * The absolute paths a `compile --target <t>` run reports in its stdout JSON
 * (`{ "filesWritten": [...] }`), or null when stdout carries no such object.
 * Pure + exported for unit testing.
 */
export function parseCompileFilesWritten(stdout: unknown): string[] | null {
  if (typeof stdout !== "string") return null;
  // The report is preceded on stdout by any skip warnings the compile logged,
  // and a warning can itself contain a brace — so start at the first LINE that
  // opens with one, which is where the pretty-printed report begins.
  const start = stdout.search(/^\{/m);
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    // intentional-swallow: an unparseable report is returned as null, and the
    // caller fails the step loudly rather than guessing what was written.
    return null;
  }
  const written = (parsed as { filesWritten?: unknown }).filesWritten;
  if (!Array.isArray(written)) return null;
  return written.filter((p): p is string => typeof p === "string");
}

/**
 * True when the repo-relative `path` is one of the compile's written files.
 * Matched by path SUFFIX rather than by resolving against the project root, so
 * a symlinked or `/private`-prefixed temp root cannot make a real output look
 * foreign.
 */
function isCompileOutput(path: string, written: readonly string[]): boolean {
  return written.some((w) => w === path || w.endsWith(`/${path}`));
}

function nonEmptyLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Regenerate + re-stage `.claude/hooks/*` when this commit stages hooks
 * sources/outputs. Returns a `HookResult` (success unless a git/compile step
 * fails loudly). Injectable deps make the orchestration unit-testable without
 * spawning real git/compile.
 */
export async function regenerateStagedClaudeHooks(deps: ClaudeHooksRegenDeps): Promise<HookResult> {
  const { projectRoot, runGit, logLine } = deps;

  let stagedFiles: string[];
  try {
    stagedFiles = nonEmptyLines(
      await runGit(["diff", "--cached", "--name-only", "--diff-filter=ACM"])
    );
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logLine(`❌ Could not read staged files for claude-hooks regen: ${errMsg}`);
    return {
      success: false,
      message: `Could not read staged files for claude-hooks regen: ${errMsg}`,
      exitCode: 1,
    };
  }

  const scriptsAffected = claudeHooksCompileAffected(stagedFiles);
  const listAffected = stagedFiles.some((f) => CODEX_HOOK_LIST_SOURCES.includes(f));
  const cursorListAffected = stagedFiles.some((f) => CURSOR_HOOK_LIST_SOURCES.includes(f));
  const exists = deps.exists ?? existsSync;
  const cursorAdopted =
    exists(join(projectRoot, ".cursor", "hooks.json")) ||
    exists(join(projectRoot, ".cursor", "hooks", "grok-hook-adapter.ts"));

  // mt#3854: `.codex/hooks/**` is a compile output of the SAME sources, so it
  // must be regenerated and re-staged in the same step — otherwise a hooks
  // commit lands with `.claude/hooks` fresh and `.codex/hooks` one commit
  // behind, which is the drift this whole task exists to end, reintroduced at
  // one-commit granularity instead of nine months'.
  //
  // Gated on `.codex/` existing, matching `minskyCompileTargetsFromPresence`:
  // a clone that never adopted Codex neither pays the compile cost nor gets a
  // harness config it did not ask for.
  const hookTargets = scriptsAffected ? ["claude-hooks"] : [];
  if ((scriptsAffected || cursorListAffected) && cursorAdopted) {
    hookTargets.push("cursor-hooks");
  }
  if (
    (scriptsAffected || listAffected) &&
    (deps.exists ?? existsSync)(join(projectRoot, ".codex"))
  ) {
    hookTargets.push("codex-hooks");
  }
  if (hookTargets.length === 0) {
    return {
      success: true,
      message: "No claude-hooks sources staged — skipping regen",
      exitCode: 0,
    };
  }

  // Every path the compile reports writing. Only these are restaged: a file the
  // compiler did not write — a scratch file left under `.codex/hooks/`, say —
  // must never be swept into an unrelated hook-source commit.
  const written: string[] = [];
  try {
    for (const target of hookTargets) {
      const result = await deps.exec(`bun run src/cli.ts compile --target ${target}`, {
        cwd: projectRoot,
        timeout: 30000,
      });
      const files = parseCompileFilesWritten((result as { stdout?: unknown } | undefined)?.stdout);
      if (files === null) {
        const message = `compile --target ${target} reported no filesWritten list, so its outputs cannot be told apart from other files in the directory`;
        logLine(`❌ ${message}. Nothing was restaged.`);
        return { success: false, message, exitCode: 1 };
      }
      written.push(...files);
    }
  } catch (error) {
    const result = classifyCompileHooksRegenError(error);
    for (const line of result.logLines) logLine(line);
    return { success: false, message: result.message, exitCode: 1 };
  }

  let changedFiles: string[];
  let notWritten: string[];
  try {
    // `git status --porcelain` (NOT `git diff --name-only`) so a BRAND-NEW
    // generated hook output — untracked, and therefore invisible to
    // `git diff` — is also detected and staged (PR #2223 R2, the add-a-hook
    // case / SC#1). Keep entries with an unstaged worktree change (the Y
    // column) or an untracked status (`??`); an already-staged-clean file
    // (`M `) needs no further action.
    const porcelain = await runGit([
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      // Both output trees (mt#3854). A pathspec listing only `.claude/hooks/`
      // would regenerate `.codex/hooks/` above and then leave it unstaged —
      // worse than not regenerating it, because the commit would then carry a
      // dirty worktree the operator did not make.
      ...hookTargets.flatMap((t) =>
        t === "codex-hooks"
          ? [".codex/hooks/", ...CODEX_HOOK_LIST_OUTPUTS]
          : t === "cursor-hooks"
            ? [".cursor/hooks.json", ".cursor/hooks/", ".cursor/hooks.withheld.md"]
            : [".claude/hooks/"]
      ),
    ]);
    const dirty = porcelain
      .split("\n")
      .filter((l) => l.length > 0)
      .filter((l) => l.startsWith("??") || (l.length > 1 && l[1] !== " "))
      .map((l) => l.slice(3).trim())
      .filter((l) => l.length > 0);
    changedFiles = dirty.filter((p) => isCompileOutput(p, written));
    notWritten = dirty.filter((p) => !isCompileOutput(p, written));
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logLine(`❌ Could not inspect regenerated claude-hooks output: ${errMsg}`);
    return {
      success: false,
      message: `Could not inspect regenerated claude-hooks output: ${errMsg}`,
      exitCode: 1,
    };
  }

  if (notWritten.length > 0) {
    logLine(
      `ℹ️ Left unstaged (in a hook output directory, but not written by the compile): ${notWritten.join(", ")}`
    );
  }

  if (changedFiles.length === 0) {
    // The list may have been regenerated and staged by hand, so the notice is still due.
    if (hookTargets.includes("codex-hooks")) await logCodexTrustNotice(deps);
    return { success: true, message: "claude-hooks output up-to-date", exitCode: 0 };
  }

  try {
    await runGit(["add", "--", ...changedFiles]);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logLine(`❌ Could not stage regenerated claude-hooks output: ${errMsg}`);
    return {
      success: false,
      message: `Could not stage regenerated claude-hooks output: ${errMsg}`,
      exitCode: 1,
    };
  }

  logLine(
    `✅ claude-hooks output regenerated and staged (was out of date): ${changedFiles.join(", ")}`
  );
  if (hookTargets.includes("codex-hooks")) await logCodexTrustNotice(deps);
  return { success: true, message: "claude-hooks output regenerated and staged", exitCode: 0 };
}
