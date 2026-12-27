/**
 * Starts Minsky processes that cannot see this machine's configuration, for scripts and tests.
 *
 * A Minsky server that finds a database connects to it and, once ready, copies this machine's
 * transcripts into it. Two things that look like protection are not: `DATABASE_URL: ""`, because
 * Minsky never reads that variable, and removing the known database variables, because the
 * configuration file and the home folder name one too. So a process started here gets a short list
 * of variables and nothing else, a new home folder, and that folder as its working folder: in the
 * checkout a `.env` or a `.minsky/config.local.yaml` could still configure it.
 *
 * Tests use `isolatedMinsky` from `isolated-environment.ts`, which cleans up by itself.
 */
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type StdioOptions,
} from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateHomeEnvironment } from "./private-home";

type Variables = Record<string, string | undefined>;

/** All that a started Minsky process takes from outside. None of them can configure a service. */
const INHERITED = ["PATH", "TMPDIR", "TZ", "NODE_ENV", "MINSKY_LOG_LEVEL", "MINSKY_LOG_MODE"];

/**
 * The environment of a Minsky process whose home folder is `home`.
 *
 * `outer` is where the variables in the list above come from. `own` adds variables, replaces them,
 * or removes one that it sets to `undefined`. The one it cannot remove is the setting for Bun's
 * transpiler cache, which `privateHomeEnvironment` adds: see there for why.
 */
export function minskyEnvironment(
  home: string,
  outer: Variables,
  own: Variables = {}
): Record<string, string> {
  const env: Variables = {
    ...Object.fromEntries(INHERITED.map((name) => [name, outer[name]])),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    MINSKY_STATE_DIR: join(home, ".local", "state", "minsky"),
    ...own,
  };
  // A caller may give one process another home inside its folder, so the home is read back.
  return privateHomeEnvironment(env.HOME ?? home, env);
}

/** Nothing listens on port 1, so a process that believes this decoy fails at once. */
const DECOY_DATABASE = "postgresql://decoy@127.0.0.1:1/decoy";

/** Write a user configuration that names a decoy database into the config folder `folder`. */
export function writeDecoyConfig(folder: string, database: string = DECOY_DATABASE): void {
  mkdirSync(join(folder, "minsky"), { recursive: true });
  writeFileSync(
    join(folder, "minsky", "config.yaml"),
    `persistence:\n  backend: postgres\n  postgres:\n    connectionString: ${database}\n`
  );
}

/**
 * Prepare the private folder of one user of this file, `root`. In it, `home` is the home and
 * working folder of every process it starts, and holds no configuration.
 *
 * `outer` is what a process would inherit without the list above, with a decoy in each place outside
 * the checkout where a database can be configured. If the isolation ever breaks, a process finds a
 * decoy and not this machine's real settings.
 */
function isolate() {
  const root = mkdtempSync(join(tmpdir(), "minsky-process-"));
  const home = join(root, "home");
  mkdirSync(home);
  const decoyHome = join(root, "decoy-home");
  const decoyConfigHome = join(decoyHome, ".config");
  writeDecoyConfig(decoyConfigHome);
  const outer: Variables = {
    ...process.env,
    HOME: decoyHome,
    XDG_CONFIG_HOME: decoyConfigHome,
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_URL: DECOY_DATABASE,
    MINSKY_POSTGRES_URL: DECOY_DATABASE,
  };
  return { root, home, outer };
}

/** This checkout's command line, for a process that `start` and `run` cannot start. */
export const MINSKY_CLI = join(import.meta.dir, "..", "..", "cli.ts");

/** A port on 127.0.0.1 that nothing uses right now. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export interface StartOptions {
  /** Variables the process gets on top, for example an explicit throwaway database. */
  env?: Variables;
  stdio?: StdioOptions;
  /** What to run in place of this checkout's `src/cli.ts`, for example a built bundle. */
  entry?: string;
}

interface IsolatedChild {
  on(event: "exit", listener: () => void): void;
  kill(signal: "SIGKILL"): boolean;
}

/** The owner removes each child from the live set on exit. */
export async function stopIsolatedChildren(
  live: ReadonlySet<IsolatedChild>,
  removeFolder: () => void
): Promise<void> {
  for (const child of [...live]) {
    // Another child can exit while we await an earlier one. Its exit will not fire again.
    if (!live.has(child)) continue;
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }
  removeFolder();
}

/**
 * A private home folder and the Minsky processes that run in it. Call `stop` when done: it ends
 * what still runs and removes the folder.
 */
export function createIsolatedServices() {
  /** Made for the first process, so that a run which starts none leaves no folder. */
  let folder: ReturnType<typeof isolate> | undefined;
  const live = new Set<ChildProcess>();

  const removeFolder = (): void => {
    if (folder) rmSync(folder.root, { recursive: true, force: true });
    folder = undefined;
  };

  /**
   * Where a process runs and what it sees, for one that `start` and `run` cannot start. Spread it
   * into the options of the call that does.
   */
  const place = (own?: Variables) => {
    folder ??= isolate();
    return { cwd: folder.home, env: minskyEnvironment(folder.home, folder.outer, own) };
  };

  return {
    /** The processes from `start` that have not exited yet. */
    live: live as ReadonlySet<ChildProcess>,

    place,

    /** Remove the folder at once, for a script that ends with `process.exit`. */
    removeFolder,

    /**
     * Make the working folder an empty Minsky project in a git repository, and return its path.
     * Commands that work on a repository refuse to run anywhere else.
     */
    makeProject(): string {
      const { cwd, env } = place();
      execFileSync("git", ["init", "--quiet"], { cwd, env, timeout: 30_000 });
      mkdirSync(join(cwd, ".minsky"));
      for (const file of ["config.yaml", "config.local.yaml"]) {
        writeFileSync(join(cwd, ".minsky", file), "version: 1\n");
      }
      return cwd;
    },

    /** The state folder of these processes, where the server keeps its logs and records. */
    stateDir: () => place().env.MINSKY_STATE_DIR as string,

    /** Start `minsky <args>` and leave it running. */
    start(args: string[], options: StartOptions = {}) {
      const { env, stdio = ["pipe", "pipe", "pipe"], entry = MINSKY_CLI } = options;
      const child = spawn("bun", [entry, ...args], { ...place(env), stdio });
      live.add(child);
      child.on("exit", () => live.delete(child));
      return child;
    },

    /** Run `minsky <args>` to its end. Throws if it does not start, or not end in time. */
    run(args: string[], options: { env?: Variables; input?: string; timeout?: number } = {}) {
      const { env, input, timeout = 15_000 } = options;
      const result = spawnSync("bun", [MINSKY_CLI, ...args], {
        ...place(env),
        input,
        timeout,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      return {
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        status: result.status ?? -1,
      };
    },

    /** End every process that is still running, and remove the folder. */
    stop(): Promise<void> {
      return stopIsolatedChildren(live, removeFolder);
    },
  };
}
