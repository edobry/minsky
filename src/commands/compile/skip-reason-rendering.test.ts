/**
 * mt#3119 AT3: "Unit test fails if the emission is routed back through a mode-gated channel."
 * Retargeted by mt#5323: the run-level notice TEXT is now built once, by
 * `formatCompileRunNotices` in `render-run-notices.ts`, and each compile renderer prints the
 * returned lines itself. The channel choice therefore still lives in each renderer, and that is
 * what this test checks.
 *
 * This asserts the SHAPE of the source rather than runtime output, deliberately.
 * The alternative — driving the command and capturing logger output — requires patching the
 * `log` module import, which `testing-standards.mdc §Testable Design` names as design feedback
 * rather than a test technique.
 *
 * What makes a source-shape check the right instrument HERE: the defect being guarded is
 * precisely a choice of channel identifier at a known site. `log.warn` and `log.cli` are
 * indistinguishable at runtime under the test harness (mt#2975 silences winston's Console, so a
 * captured-output test would pass on BOTH the fixed and the broken version — the same class of
 * can't-fail probe this whole task is about). The source text is the one place the difference is
 * actually observable.
 */
/* eslint-disable custom/no-real-fs-in-tests -- reading the REAL renderer sources is the whole
   check. An in-memory fixture would assert that a string this test itself wrote contains
   "log.cli", which is vacuous; only the committed files can drift back to a gated channel.
   Same rationale and same shape as tests/domain/plan-task-gate-letters.test.ts. */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HELPER = join(
  import.meta.dir,
  "../../adapters/shared/commands/compile/render-run-notices.ts"
);
const RENDERERS = [
  join(import.meta.dir, "index.ts"),
  join(import.meta.dir, "../../adapters/shared/commands/compile/compile-commands.ts"),
];

/** The mode-gated sinks — any of these swallows output for a one-shot CLI command. */
const GATED_SINKS = ["log.warn", "log.debug", "log.info"];

const PRINT_LOOP = "for (const line of formatCompileRunNotices(result))";

describe("compile skip-reason rendering (mt#3119, mt#5323)", () => {
  test("formatCompileRunNotices covers skipReasons", () => {
    const source = readFileSync(HELPER, "utf8");
    expect(source).toContain("result.skipReasons");
  });

  for (const rendererPath of RENDERERS) {
    const name = rendererPath.split("/").slice(-3).join("/");

    test(`${name} prints the run-level notices through an UNGATED channel`, () => {
      const source = readFileSync(rendererPath, "utf8") as string;

      // Isolate the loop that prints the helper's lines. Cheap and sufficient — it is a
      // three-line loop, and widening the window would only weaken the assertion.
      const loopStart = source.indexOf(PRINT_LOOP);
      expect(loopStart).toBeGreaterThan(-1);
      const loopBody = source.slice(loopStart, loopStart + PRINT_LOOP.length + 40);

      expect(loopBody).toContain("log.cli(line)");
      for (const gated of GATED_SINKS) {
        expect(loopBody).not.toContain(gated);
      }
    });
  }
});
