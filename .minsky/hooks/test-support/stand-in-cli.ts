/**
 * A stand-in for the installed `minsky` command, for tests that run a hook as its own process.
 *
 * A hook that refuses a call starts `minsky events emit hook.fired` and does not wait for it
 * (`emitHookFiredOnDeny` in `../types.ts`). With the installed CLI on `PATH`, that process is
 * still starting when the test removes the hook's state folder. Bun then writes its transpiler
 * cache under `HOME`, which is that folder, and so makes it again: about 10 MB per refusal, left
 * in the temp folder for good. The stand-in only notes how it was called.
 *
 * `emitHookFiredOnDeny` puts `/opt/homebrew/bin` and `/usr/local/bin` before the `PATH` it was
 * given, so a CLI installed in one of those is still found first. The cache setting in the hook's
 * environment is what covers that case: the stand-in notes it, so that a test can require it.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the stand-in noted about one call. */
export interface StandInCall {
  /** `HOME` of the calling process. */
  home: string;
  /** Its `BUN_RUNTIME_TRANSPILER_CACHE_PATH`, or `unset`. */
  cacheSetting: string;
  /** Its arguments, joined with spaces. */
  args: string;
}

export interface StandInCli {
  /** `PATH` for the hook: the stand-in's folder, then `outer`. */
  path(outer?: string): string;
  /**
   * The call that a process with this `HOME` made. The hook does not wait for its call, so this
   * waits for the note, and looks a limited number of times: a call that never comes returns
   * `undefined` and leaves no loop behind.
   */
  callFrom(home: string): Promise<StandInCall | undefined>;
  /** Remove the stand-in's folder. */
  remove(): void;
}

const LOOKS = 500;
const BETWEEN_LOOKS_MS = 20;

export function makeStandInCli(): StandInCli {
  const dir = mkdtempSync(join(tmpdir(), "hook-test-cli-"));
  const notes = join(dir, "calls");
  // One `printf` per call, so that the notes of two calls never mix.
  const note = `printf '%s\\t%s\\t%s\\n' "$HOME" "\${BUN_RUNTIME_TRANSPILER_CACHE_PATH-unset}" "$*"`;
  writeFileSync(join(dir, "minsky"), `#!/bin/sh\n${note} >> '${notes}'\n`, { mode: 0o755 });

  const noted = (home: string): StandInCall | undefined => {
    if (!existsSync(notes)) return undefined;
    for (const line of readFileSync(notes, "utf8").split("\n")) {
      const [from, cacheSetting, args] = line.split("\t");
      if (from === home && cacheSetting !== undefined && args !== undefined) {
        return { home: from, cacheSetting, args };
      }
    }
    return undefined;
  };

  return {
    path: (outer = process.env.PATH ?? "") => `${dir}:${outer}`,
    async callFrom(home) {
      for (let looks = 0; looks < LOOKS && !noted(home); looks++) await Bun.sleep(BETWEEN_LOOKS_MS);
      return noted(home);
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
