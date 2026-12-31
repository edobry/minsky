import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

const CACHED_CONFIG = "eslint-rules/cached-config.js";

/** A nested package still uses the checkout's lint runtime. Never cross a Git boundary. */
export function lintProjectRoot(
  cwd: string,
  exists: (path: string) => boolean = existsSync,
  realpath: (path: string) => string = realpathSync
): string {
  // Follow directory links just as the child process does when it enters cwd.
  let dir = realpath(cwd);
  for (;;) {
    if (
      ["minsky.json", ".minsky/config.json", "config/minsky.json", ".git"].some((name) =>
        exists(resolve(dir, name))
      )
    )
      return dir;
    const parent = dirname(dir);
    if (parent === dir) return cwd;
    dir = parent;
  }
}

function usesWorkers(args: readonly string[]): boolean {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break;
    if (arg !== "--concurrency" && !arg.startsWith("--concurrency=")) continue;
    const count = arg === "--concurrency" ? args[index + 1] : arg.slice("--concurrency=".length);
    if (count !== "off" && count !== "1") return true;
  }
  return false;
}

export function eslintCommand(
  cwd: string,
  invocation: { scriptArgs: readonly string[] } | { jsonCommand: string },
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync
): string[] {
  const script = "scriptArgs" in invocation;
  const args = script ? invocation.scriptArgs : ["--format", "json"];
  // bunx honors ESLint's Node shebang by default. Validation can target other projects,
  // so only take the explicit Bun launcher from their config, never shell commands or flags.
  const useBun =
    !env.CI &&
    (script
      ? !usesWorkers(args)
      : typeof invocation.jsonCommand === "string" &&
        /^bunx --bun eslint(?: |$)/.test(invocation.jsonCommand));
  return [
    "bunx",
    ...(script ? ["--no-install"] : []),
    ...(useBun ? ["--bun"] : []),
    "eslint",
    ...eslintArgs(cwd, args, env, exists),
  ];
}

/**
 * Share one policy between the root scripts and validation. The ESLint process loads
 * the target checkout's own config and cache code. Older or partial workspaces keep
 * normal config discovery. Only opt in for the read-only invocations we run.
 */
export function eslintArgs(
  cwd: string,
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync
): string[] {
  const original = [".", ...args];
  // The CI workflow supplies its own cache key, location, and worker count.
  if (env.CI) return original;
  if (args.some((arg) => /^--cache(?:$|=true$)/.test(arg))) {
    throw new Error("ESLint --cache can miss cross-file changes. Omit it or use --no-cache.");
  }
  if (env.ESLINT_USE_FLAT_CONFIG === "false") return original;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max-warnings=0") continue;
    if (args[i] === "--format" && args[i + 1] === "json") {
      i++;
      continue;
    }
    return original;
  }
  const has = (name: string) => exists(resolve(cwd, name));
  if (
    !has("eslint.config.js") ||
    !has(CACHED_CONFIG) ||
    !has("eslint-rules/lint-inputs.js") ||
    !has("eslint-rules/lint-cache.js") ||
    !has("node_modules/typescript/package.json") ||
    !has("node_modules/.bin/eslint") ||
    has("eslint.config.mjs") ||
    has("eslint.config.cjs")
  ) {
    return original;
  }
  return [...original, "--config", CACHED_CONFIG];
}
