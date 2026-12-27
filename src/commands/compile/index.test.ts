/**
 * The typed `compile` command where the packages are not installed (mt#6358).
 */
import { describe, expect, test } from "bun:test";
import type { runMinskyCompile } from "@minsky/domain/compile/compile";
import { PACKAGES_NOT_INSTALLED } from "@minsky/domain/compile/run-checkout-compile";
import { createCompileCommand } from "./index";

/** The command with fakes: what it was told to say, and how often it started the compile. */
function command(notInstalled: boolean) {
  const seen = { compiles: 0, refusals: [] as string[] };
  const made = createCompileCommand({
    notInstalled: () => notInstalled,
    compile: (async () => {
      seen.compiles += 1;
      return { target: "made-up", filesWritten: [] };
    }) as unknown as typeof runMinskyCompile,
    // The real one prints and exits 1. A test process must not exit, so this one throws.
    refuse: (message) => {
      seen.refusals.push(message);
      throw new Error("refused");
    },
  });
  return { seen, run: () => made.parseAsync([], { from: "user" }) };
}

describe("minsky compile where the packages are not installed", () => {
  test("refuses with the install message and compiles nothing", async () => {
    const { seen, run } = command(true);

    await expect(run()).rejects.toThrow("refused");

    expect(seen.refusals).toEqual([PACKAGES_NOT_INSTALLED]);
    expect(seen.compiles).toBe(0);
  });

  test("compiles where they are installed", async () => {
    const { seen, run } = command(false);

    await run();

    expect(seen).toEqual({ compiles: 1, refusals: [] });
  });
});
