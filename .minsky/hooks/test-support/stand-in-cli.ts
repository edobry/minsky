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
 * given. A CLI installed in one of those is started in place of the stand-in, which then notes
 * nothing: `callFrom` says so at once. What still keeps that CLI from leaving a folder is the
 * cache setting in the hook's environment (`privateHomeEnvironment`), which it inherits.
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
   * waits for the note, and looks a limited number of times: a call that never comes throws and
   * leaves no loop behind.
   */
  callFrom(home: string): Promise<StandInCall>;
  /** Remove the stand-in's folder. */
  remove(): void;
}

const LOOKS = 500;
const BETWEEN_LOOKS_MS = 20;

/** Where `emitHookFiredOnDeny` looks before the `PATH` that the hook was given. */
const SEARCHED_BEFORE_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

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
      const installed = SEARCHED_BEFORE_PATH.map((folder) => join(folder, "minsky")).find((file) =>
        existsSync(file)
      );
      if (installed) {
        throw new Error(
          `A hook looks in ${SEARCHED_BEFORE_PATH.join(" and ")} before the PATH it was given, ` +
            `so on this machine it starts ${installed} and never the stand-in. This test cannot ` +
            "show what the hook's call looks like here."
        );
      }
      for (let looks = 0; looks < LOOKS && !noted(home); looks++) await Bun.sleep(BETWEEN_LOOKS_MS);
      const call = noted(home);
      if (!call) {
        throw new Error(
          `No call from a process with HOME=${home} reached the stand-in in ` +
            `${(LOOKS * BETWEEN_LOOKS_MS) / 1000} s. Either the hook started no CLI, or it ` +
            "found another one before the stand-in's folder."
        );
      }
      return call;
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
