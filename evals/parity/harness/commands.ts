/** Runs a command over a described tree, for tests of what the ported commands do. */
import { withTree } from "./tree";
import type { PyValue } from "../py/values";

export interface Ran {
  code: number;
  /** What the command printed, errors included, in one text. */
  out: string;
}

const TIMEOUT_MS = 60_000;

function run(argv: readonly string[], cwd: string, env: Record<string, string>): Ran {
  const script = 'exec "$@" 2>&1';
  const done = Bun.spawnSync({
    cmd: ["sh", "-c", script, "sh", ...argv],
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env },
    timeout: TIMEOUT_MS,
  });
  return { code: done.exitCode, out: done.stdout.toString() };
}

/**
 * Builds the tree in a temporary folder and hands `use` a function that runs commands there.
 * `env` is all the environment a command gets beside PATH and HOME, which is the folder.
 */
export function inTree<T>(
  tree: PyValue,
  env: Record<string, string>,
  use: (command: (argv: readonly string[]) => Ran) => T
): T {
  return withTree(tree, (folder) => use((argv) => run(argv, folder, env)));
}
