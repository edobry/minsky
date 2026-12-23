/**
 * How the install command reaches this Mac. Reading and changing are apart, so that a
 * preview can be given a Mac on which nothing can be changed.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const READ_TIMEOUT_MS = 60_000;
const ACT_TIMEOUT_MS = 3_600_000;
const PRIVATE_FILE = 0o600;
const PRIVATE_FOLDER = 0o700;

export interface Mac {
  /** Runs a command that changes nothing. Undefined if it fails. */
  read(argv: string[], input?: string): string | undefined;
  file(path: string): string | undefined;
  /** Runs a command that changes something. Throws if it fails. */
  act(argv: string[], input?: string): string;
  /** Writes a file only this user can read, in folders only this user can open. */
  write(path: string, text: string): void;
  erase(path: string): void;
}

function run(argv: string[], timeout: number, input?: string) {
  const { MINIKUBE_HOME, KUBECONFIG, ...env } = process.env;
  return Bun.spawnSync(argv, {
    env,
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    timeout,
  });
}

const refuse = (): never => {
  throw Error("A preview tried to change something.");
};

export function thisMac(execute: boolean): Mac {
  const look: Pick<Mac, "read" | "file"> = {
    read: (argv, input) => {
      const done = run(argv, READ_TIMEOUT_MS, input);
      return done.exitCode === 0 ? done.stdout.toString().trim() : undefined;
    },
    file: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
  };
  if (!execute) return { ...look, act: refuse, write: refuse, erase: refuse };
  return {
    ...look,
    act: (argv, input) => {
      const done = run(argv, ACT_TIMEOUT_MS, input);
      if (done.exitCode !== 0) {
        // Commands get secrets through standard input only, so their errors hold none.
        const reason = done.stderr.toString().trim().split("\n").slice(-12).join("\n");
        throw Error(`${argv.find((part) => !/[=/]/.test(part)) ?? argv[0]} failed: ${reason}`);
      }
      return done.stdout.toString();
    },
    write: (path, text) => {
      mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_FOLDER });
      // A reader sees the old file or the whole new one.
      const next = `${path}.${process.pid}`;
      writeFileSync(next, text, { mode: PRIVATE_FILE });
      chmodSync(next, PRIVATE_FILE);
      renameSync(next, path);
    },
    erase: (path) => rmSync(path, { recursive: true, force: true }),
  };
}
