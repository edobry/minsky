/**
 * For a script or check tool that reads a file the compile writes from `.minsky/`: see that the
 * file is there, else compile the checkout, else fail with a message that names it and the
 * command. A script must not report a result it worked out from a file that is not there.
 *
 * Built on `compileOutputs`, so the compile's report of left-out sources is read as every other
 * caller reads it: exit 0 alone does not mean the outputs were written.
 *
 * A caller names files, never a folder. A generated folder can hold files that no compile writes
 * (the skills folder holds vendored skills, the agents folder may hold hand-written ones), so a
 * folder with content does not show that anything was generated. A caller that reads everything a
 * compile target writes gets the list from the target, with `targetOutputs`.
 *
 * What it cannot see: a file an earlier compile wrote from a source that has changed since, or a
 * file the caller reads but did not name. An empty file counts as absent.
 */
import { statSync } from "fs";
import { relative, resolve } from "path";
import type { MinskyCompileTarget } from "../../packages/domain/src/compile/types";
import {
  MANUAL_COMPILE_COMMAND,
  SESSION_COMPILE_LIMIT_MS,
  compileOutputs,
  describeSkippedSource,
  type CompileResult,
} from "../../packages/domain/src/compile/run-checkout-compile";

export type CompileRun = (root: string, limitMs: number) => CompileResult;

/** The files `target` writes for the sources `root` holds, as paths relative to `root`. */
export async function targetOutputs(
  root: string,
  target: Pick<MinskyCompileTarget, "listOutputFiles">
): Promise<string[]> {
  if (!target.listOutputFiles) throw new Error("This compile target does not list its outputs");
  return (await target.listOutputFiles({}, root)).map((path) => relative(root, path));
}

/** A file with bytes in it. A folder is not one, whatever it holds. */
function hasContent(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.size > 0;
}

/** Those of the files (relative to `root`, or absolute) that are absent or empty. */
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
