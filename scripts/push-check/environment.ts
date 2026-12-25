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
  /**
   * As {@link Exec}, with more variables for this one kind of program.
   *
   * @param onErrors Gets what a program writes to its error output while it runs, piece by piece.
   *   The result at the end has all of it, as without.
   */
  with(extra: Record<string, string>, onErrors?: (text: string) => void): Exec;
  exec: Exec;
  /**
   * From now on at most this many programs run at once, whoever starts them: the checks, a failing
   * test that runs again, the look at the base. The others wait for their turn.
   */
  atMost(programs: number): void;
  /**
   * Ends everything that is still running, and starts nothing after it: a program that is asked
   * for then is refused with {@link STOPPED}.
   */
  stopAll(): void;
  /** How many programs run right now, and the most that ran at once. */
  running(): number;
  mostAtOnce(): number;
}

export const STOPPED = "stopped before it was done";

type Result = Awaited<ReturnType<Exec>>;

/** One program that was started. */
export interface Started {
  stop(): void;
  result: Promise<Result>;
}

export type Spawn = (
  command: string[],
  cwd: string,
  env: Record<string, string>,
  onErrors?: (text: string) => void
) => Started;

/** Reads a stream to its end, and hands every piece on as it arrives. */
async function readAndTell(
  stream: ReadableStream<Uint8Array>,
  tell: (text: string) => void
): Promise<string> {
  const decoder = new TextDecoder();
  let all = "";
  for await (const piece of stream) {
    const text = decoder.decode(piece, { stream: true });
    all += text;
    tell(text);
  }
  return all + decoder.decode();
}

/** @param limitMs No program may take longer. One that does is ended, which gives no result. */
export function spawnWithLimit(limitMs: number): Spawn {
  return (command, cwd, env, onErrors) => {
    const child = Bun.spawn(command, {
      ...{ cwd, env, timeout: limitMs },
      ...({ stdin: "ignore", stdout: "pipe", stderr: "pipe" } as const),
    });
    const texts = Promise.all([
      new Response(child.stdout).text(),
      onErrors === undefined
        ? new Response(child.stderr).text()
        : readAndTell(child.stderr, onErrors),
    ]);
    return {
      stop: () => child.kill("SIGTERM"),
      result: texts.then(async ([stdout, stderr]) => ({
        exitCode: await child.exited,
        stdout,
        stderr,
      })),
    };
  };
}

/**
 * @param prefix In front of every command: `nice`, so that the check gives way to other work.
 * @param spawn Starts one program. Another one only in a test.
 */
export function startPrograms(
  env: Record<string, string>,
  prefix: readonly string[] = [],
  spawn: Spawn = spawnWithLimit(15 * 60_000)
): Programs {
  const running = new Set<Started>();
  const inLine: (() => void)[] = [];
  let most = 0;
  let allowed = Number.POSITIVE_INFINITY;
  let stopped = false;
  /** Lets those in line look again whether there is room. */
  const admit = (): void => {
    for (const next of inLine.splice(0)) next();
  };
  const start =
    (extra: Record<string, string>, onErrors?: (text: string) => void): Exec =>
    async (command, cwd) => {
      while (!stopped && running.size >= allowed) {
        await new Promise<void>((resolve) => inLine.push(resolve));
      }
      if (stopped) throw new Error(STOPPED);
      const program = spawn([...prefix, ...command], cwd, { ...env, ...extra }, onErrors);
      running.add(program);
      most = Math.max(most, running.size);
      try {
        return await program.result;
      } finally {
        running.delete(program);
        admit();
      }
    };
  return {
    with: start,
    exec: start({}),
    atMost: (programs) => {
      allowed = Math.max(1, programs);
      admit();
    },
    stopAll: () => {
      stopped = true;
      for (const program of running) program.stop();
      admit();
    },
    running: () => running.size,
    mostAtOnce: () => most,
  };
}
