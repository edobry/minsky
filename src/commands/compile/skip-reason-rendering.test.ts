/**
 * mt#3119 AT3: "Unit test fails if the emission is routed back through a mode-gated channel."
 * Retargeted by mt#5323: the run-level notice loops now live once, in `render-run-notices.ts`,
 * and both compile renderers delegate to it.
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
   \"log.cli\", which is vacuous; only the committed files can drift back to a gated channel.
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

describe("compile skip-reason rendering (mt#3119, mt#5323)", () => {
  test("render-run-notices renders skipReasons", () => {
    const source = readFileSync(HELPER, "utf8");
    expect(source).toContain("skipReasons");
  });

  test("render-run-notices defaults its sink to the UNGATED log.cli, and its loops emit through the sink", () => {
    const source = readFileSync(HELPER, "utf8") as string;

    // The sink is injectable (so the unit test needs no logger patching); the guarantee is
    // that its DEFAULT is log.cli and that the skipReasons loop writes through it.
    expect(source).toContain("emit: (line: string) => void = (line) => log.cli(line)");

    const loopStart = source.indexOf("for (const reason of");
    expect(loopStart).toBeGreaterThan(-1);
    const loopBody = source.slice(loopStart, loopStart + 100);
    expect(loopBody).toContain("emit(");
    for (const gated of GATED_SINKS) {
      expect(loopBody).not.toContain(gated);
    }
  });

  test("render-run-notices uses no mode-gated channel anywhere in the file", () => {
    // Code only: the header comment names the gated channels to explain the rule.
    const code = (readFileSync(HELPER, "utf8") as string).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const gated of GATED_SINKS) {
      expect(code).not.toContain(gated);
    }
  });

  for (const rendererPath of RENDERERS) {
    const name = rendererPath.split("/").slice(-3).join("/");

    test(`${name} delegates run-level notices to renderCompileRunNotices`, () => {
      const source = readFileSync(rendererPath, "utf8") as string;
      expect(source).toContain("renderCompileRunNotices(result)");
    });
  }
});
