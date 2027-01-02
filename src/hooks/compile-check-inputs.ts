/**
 * The files whose change can change what the compile writes.
 *
 * This module imports nothing. `compile-after-move.ts` loads it from a git hook before the
 * dependencies are installed, so an import from a package here would stop that hook.
 */

/**
 * What `compile --check` compares (the sources and the outputs), the code that compiles, and the
 * files that decide how that code is loaded. An entry ending in `/` stands for everything below.
 *
 * The outputs are listed because a hand-edited output is out of date too.
 */
export const COMPILE_CHECK_INPUTS = [
  ".minsky/",
  ".claude/",
  ".cursor/",
  ".codex/",
  ".agents/skills/",
  "CLAUDE.md",
  "AGENTS.md",
  "packages/",
  "src/commands/compile/",
  "src/adapters/shared/commands/compile/",
  "package.json",
  "bun.lock",
  "tsconfig.json",
];

export function isCompileCheckInput(path: string): boolean {
  return COMPILE_CHECK_INPUTS.some((input) =>
    input.endsWith("/") ? path.startsWith(input) : path === input
  );
}
