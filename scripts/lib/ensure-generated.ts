/**
 * For a script or check tool that reads a file the compile writes from `.minsky/`: see that the
 * file is there, else compile the checkout, else fail with a message that names it and the
 * command. A script must not report a result it worked out from a file that is not there.
 *
 * Built on `compileOutputs`, so the compile's report of left-out sources is read as every other
 * caller reads it: exit 0 alone does not mean the outputs were written.
 *
 * What it cannot see: a folder that an earlier compile left part-way, with the named files in it.
 * Nothing on disk says so, which is why a caller names the files it reads where it knows them, and
 * why an empty file and a folder with no file count as absent.
 */
import { readdirSync, statSync } from "fs";
import { join, resolve } from "path";
import {
  MANUAL_COMPILE_COMMAND,
  SESSION_COMPILE_LIMIT_MS,
  compileOutputs,
  describeSkippedSource,
  type CompileResult,
} from "../../packages/domain/src/compile/run-checkout-compile";

export type CompileRun = (root: string, limitMs: number) => CompileResult;

/** A file with bytes in it, or a folder with such a file anywhere below it. */
function hasContent(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) return stat.size > 0;
  return readdirSync(path).some((entry) => hasContent(join(path, entry)));
}

/** Those of `paths` (relative to `root`, or absolute) that are absent or empty. */
export function missingGenerated(root: string, paths: readonly string[]): string[] {
  return paths.filter((path) => !hasContent(resolve(root, path)));
}

/** The message of a script that does not compile by itself, or whose compile did not help. */
export function generatedMissingMessage(missing: readonly string[], detail = ""): string {
  return (
    `Generated files are absent or empty: ${missing.join(", ")}. ` +
    `Generate them in the checkout with: ${MANUAL_COMPILE_COMMAND}` +
    `${detail ? `\n${detail}` : ""}`
  );
}

/** Throws the message above when one of `paths` is absent or empty. Compiles nothing. */
export function requireGenerated(root: string, paths: readonly string[]): void {
  const missing = missingGenerated(root, paths);
  if (missing.length > 0) throw new Error(generatedMissingMessage(missing));
}

/**
 * Compiles `root` when one of `paths` is absent or empty, and throws when the compile fails,
 * leaves a source out, or still does not write them. With all of them there it does nothing.
 *
 * Only for Minsky's own checkout, the one a script of this repository lives in.
 */
export function ensureGenerated(
  root: string,
  paths: readonly string[],
  compile: CompileRun = compileOutputs
): void {
  const missing = missingGenerated(root, paths);
  if (missing.length === 0) return;

  const result = compile(root, SESSION_COMPILE_LIMIT_MS);
  if (!result.ok) {
    throw new Error(generatedMissingMessage(missing, `The compile failed: ${result.detail}`));
  }
  if (result.skipped && result.skipped.length > 0) {
    const leftOut = result.skipped.map((source) => `- ${describeSkippedSource(source)}`);
    throw new Error(
      generatedMissingMessage(
        missing,
        `The compile left out sources it could not read:\n${leftOut.join("\n")}`
      )
    );
  }
  const stillMissing = missingGenerated(root, paths);
  if (stillMissing.length > 0) {
    throw new Error(
      generatedMissingMessage(stillMissing, "The compile ran and did not write them.")
    );
  }
}
