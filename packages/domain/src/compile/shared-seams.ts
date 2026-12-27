/**
 * Injectable seams and small source-reading helpers shared by the compile
 * targets and `rule-sources.ts`.
 *
 * Each target takes its dynamic-import function and skip-warning sink as
 * parameters so tests can substitute them; the types and the production skip
 * sink live here so every target agrees on one definition.
 *
 * The production `import(path)` default is deliberately NOT shared: a
 * variable-path `import()` resolves a relative specifier against the file that
 * contains the expression, so each target keeps its own copy beside the path it
 * builds rather than inheriting a different base directory from this module.
 */

import { log } from "../utils/logger";
import type { MinskyCompileFsDeps } from "./types";

/** Injectable dynamic import — overridden in tests. */
export type DynamicImportFn = (path: string) => Promise<unknown>;

/**
 * Injectable skip-warning sink — overridden in tests. The production default
 * logs via the shared logger; a skipped definition (broken import, invalid
 * definition, ambiguous source) is NOT swallowed silently (mt#2182). Injected
 * rather than spying on `log` to sidestep cross-package module-identity issues
 * with the singleton logger.
 */
export type SkipLogFn = (message: string, brokenSource?: string) => void;

export const defaultSkipLog: SkipLogFn = (message: string) => log.warn(message);

/**
 * Normalize a markdown frontmatter value that may be authored as a scalar string
 * (`tags: alpha`) into a single-element array (`["alpha"]`), so authors don't hit
 * a schema-validation skip for the common singleton case. Non-string values
 * (already-arrays, etc.) pass through unchanged for the schema to validate.
 */
export function normalizeToStringArray(value: unknown): unknown {
  return typeof value === "string" ? [value] : value;
}

/** True iff the path exists (fs.access does not throw). */
export async function fileExists(fs: MinskyCompileFsDeps, path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}
