/**
 * Run-level notice rendering shared by both compile command renderers
 * (`compile-commands.ts` for the MCP/shared registry, `src/commands/compile/index.ts`
 * for the direct Commander.js command).
 *
 * The default sink is `log.cli`, never a mode-gated channel: `log.warn` and friends are
 * discarded by a one-shot command, so a notice routed there never reaches the terminal. The
 * source-shape test `src/commands/compile/skip-reason-rendering.test.ts` (mt#3119) guards that.
 *
 * These notices are properties of the RUN, not of any one target, so they are rendered before
 * the per-target lines. On a single-target invocation `result.targets` is undefined and the
 * per-target loop never executes; a foreign output gated out of the probe has no per-target
 * line at all. Rendering per target would repeat each notice once per target, or not at all.
 * The per-target loops stay in each renderer — they have drifted and are not shared.
 */

import { log } from "@minsky/shared/logger";
import type { MinskyCompileServiceResult } from "@minsky/domain/compile/compile-service";

export type CompileRunNotices = Pick<
  MinskyCompileServiceResult,
  "skippedForeignOutputs" | "foreignOverwritten" | "skipReasons"
>;

/** `emit` is injectable so the rendered lines can be asserted without patching the logger. */
export function renderCompileRunNotices(
  result: CompileRunNotices,
  emit: (line: string) => void = (line) => log.cli(line)
): void {
  // mt#4986 SC2: a monolithic output left alone because it is the user's own file.
  for (const skipped of result.skippedForeignOutputs ?? []) {
    emit(`[compile] ${skipped.reason}`);
  }
  // mt#5065: a replacement the operator asked for with --overwrite is still a destruction of
  // someone's file, so it is named, not silent.
  for (const replaced of result.foreignOverwritten ?? []) {
    emit(`[compile] Overwrote ${replaced} — it carried no generation banner (--overwrite).`);
  }
  // mt#573 SC5: the run-level selection report — one project config, resolved once.
  for (const reason of result.skipReasons ?? []) {
    emit(`[compile] ${reason}`);
  }
}
