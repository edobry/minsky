import { existsSync } from "node:fs";
import { resolve } from "node:path";

const CACHED_CONFIG = "eslint-rules/cached-config.js";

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
