/**
 * How the quick check starts programs. It runs the code of a branch, so these programs see what the
 * check before a merge lets its programs see, and nothing else of this user: no secret, no address
 * of a database or a service, and an empty home folder.
 *
 * That is no sandbox. A program can still read files of this user by their full path.
 */
import { checkEnvironment } from "@minsky/domain/session/merge-turn/combination-check";
import type { Exec } from "../merge-combination/install";

/** The variables for every program of a check. `own` is where the harmless ones are taken from. */
export function cleanEnvironment(
  home: string,
  own: Record<string, string | undefined> = process.env
): Record<string, string> {
  const nothing = { home, resultFile: "", mergeBase: "" };
  const shared = checkEnvironment(nothing, { baseSha: "", headSha: "" } as never, own);
  const kept = Object.entries(shared).filter(([name]) => !name.startsWith("MERGE_CHECK_"));
  return {
    ...Object.fromEntries(kept),
    AGENT: "1",
    HUSKY: "0",
    NO_COLOR: "1",
    // The settings of this machine name a keychain, and git then waits for a person.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export interface Programs {
  /** As {@link Exec}, with more variables for this one kind of program. */
  with(extra: Record<string, string>): Exec;
  exec: Exec;
  /** Ends everything that is still running. What it started ends with exit code 143. */
  stopAll(): void;
  /** How many programs run right now, and the most that ran at once. */
  running(): number;
  mostAtOnce(): number;
}

/**
 * @param prefix In front of every command: `nice`, so that the check gives way to other work.
 * @param limitMs No program may take longer. One that does is ended, which gives no result.
 */
export function startPrograms(
  env: Record<string, string>,
  prefix: readonly string[] = [],
  limitMs = 15 * 60_000
): Programs {
  const children = new Set<{ kill(signal?: number | NodeJS.Signals): void }>();
  let most = 0;
  const start =
    (extra: Record<string, string>): Exec =>
    async (command, cwd) => {
      const child = Bun.spawn([...prefix, ...command], {
        cwd,
        env: { ...env, ...extra },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: limitMs,
      });
      children.add(child);
      most = Math.max(most, children.size);
      try {
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode: await child.exited, stdout, stderr };
      } finally {
        children.delete(child);
      }
    };
  return {
    with: start,
    exec: start({}),
    stopAll: () => {
      for (const child of children) child.kill("SIGTERM");
    },
    running: () => children.size,
    mostAtOnce: () => most,
  };
}
