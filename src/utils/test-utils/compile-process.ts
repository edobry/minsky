import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runProcess,
  type RunProcess,
} from "../../../packages/domain/src/compile/run-checkout-compile";
import { TRANSPILER_CACHE_VARIABLE } from "./private-home";

/**
 * Call once per describe that repeatedly runs the real compiler. Only its synchronous
 * children share transpiled code. Each exits before cleanup, so a late writer cannot
 * recreate the folder. Keep it outside the checkouts that the tests copy or compare.
 */
export function fixtureCompiler(): RunProcess {
  let cache: string | undefined;
  afterAll(() => {
    if (cache) rmSync(cache, { recursive: true, force: true });
  });

  return (command, args, options) => {
    cache ??= mkdtempSync(join(tmpdir(), "minsky-compile-cache-"));
    return runProcess(command, args, {
      ...options,
      env: { ...options.env, [TRANSPILER_CACHE_VARIABLE]: cache },
    });
  };
}
