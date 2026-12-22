/**
 * What tests, and the processes they start, may see of the machine they run on.
 *
 * `tests/setup.ts` removes every variable that `isMachineSetting` names and gives the run a private
 * home folder. That covers the test process and everything it starts.
 *
 * A test file that starts Minsky itself also uses `isolatedMinsky`. It passes on a short list of
 * variables and nothing else, and it runs the process outside the checkout, where a `.env` or a
 * `.minsky/config.local.yaml` could still configure it.
 */
import { spawn, spawnSync, type StdioOptions } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import { environmentMappings } from "@minsky/domain/configuration/sources/environment";

/** The `MINSKY_*` variables that steer a test run. Every other one is a setting of the machine. */
const TEST_RUN_CONTROL = /^MINSKY_(TEST_|LOG_|STATE_DIR$|PREPUSH_FULL_SUITE$)/;

/** Variables that hold a credential, whichever program they belong to. */
const CREDENTIAL =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SIGNING_KEY|SERVICE_ROLE_KEY)(_|$)/;

/** Read by Postgres clients. Minsky's own configuration never reads them. */
const POSTGRES_CLIENT = /^(DATABASE_URL|PG[A-Z]+)$/;

/** Folders outside the home folder that hold real transcripts. */
const TRANSCRIPT_FOLDER = /^(CLAUDE_CONFIG_DIR|CLAUDE_PROJECTS_DIR|CODEX_HOME)$/;

/**
 * True for a variable that would lead a test to this machine's configuration, database, transcripts
 * or provider keys.
 *
 * A test that needs a database says so with a variable of its own, for example
 * `INTEGRATION_POSTGRES_URL` or `TEST_DATABASE_URL`. Those are not matched.
 */
export function isMachineSetting(name: string): boolean {
  const configPath: string | undefined = (environmentMappings as Record<string, string>)[name];
  if (configPath !== undefined) return !configPath.startsWith("logger.");
  if (name.startsWith("MINSKY_")) return !TEST_RUN_CONTROL.test(name);
  return CREDENTIAL.test(name) || POSTGRES_CLIENT.test(name) || TRANSCRIPT_FOLDER.test(name);
}

type Variables = Record<string, string | undefined>;

/** All that a started Minsky process takes from outside. None of them can configure a service. */
const INHERITED = ["PATH", "TMPDIR", "TZ", "NODE_ENV", "MINSKY_LOG_LEVEL", "MINSKY_LOG_MODE"];

/**
 * The environment of a Minsky process whose home folder is `home`.
 *
 * `outer` is where the variables in the list above come from. `own` adds variables, replaces them,
 * or removes one that it sets to `undefined`.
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
    // Off: in a new home every process would fill an empty cache, which costs more CPU time than
    // the few starts of one run win back.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...own,
  };
  const isSet = (entry: [string, string | undefined]): entry is [string, string] =>
    entry[1] !== undefined;
  return Object.fromEntries(Object.entries(env).filter(isSet));
}

/** Nothing listens on port 1, so a process that believes this decoy fails at once. */
const DECOY_DATABASE = "postgresql://decoy@127.0.0.1:1/decoy";

/** Write a user configuration that names the decoy database into the config folder `folder`. */
export function writeDecoyConfig(folder: string): void {
  mkdirSync(join(folder, "minsky"), { recursive: true });
  writeFileSync(
    join(folder, "minsky", "config.yaml"),
    `persistence:\n  backend: postgres\n  postgres:\n    connectionString: ${DECOY_DATABASE}\n`
  );
}

/**
 * Prepare the private folder of one test file, `root`. In it, `home` is the home and working folder
 * of every Minsky process the file starts, and holds no configuration.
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

const MINSKY_CLI = join(import.meta.dir, "..", "..", "cli.ts");

/**
 * Start Minsky processes that cannot see this machine's configuration. Call this once, at the top
 * level of a test file: it registers an `afterAll` that kills what is still running and removes the
 * folder.
 *
 * A server that finds a database connects to it and, once ready, copies this machine's transcripts
 * into it. Two things that look like protection are not: `DATABASE_URL: ""`, because Minsky never
 * reads that variable, and an empty HOME alone, because the pre-commit hook runs tests with the
 * environment of the Minsky server itself.
 */
export function isolatedMinsky() {
  /** Made for the first process, so that a run which starts none leaves no folder. */
  let folder: ReturnType<typeof isolate> | undefined;
  const live = new Set<ReturnType<typeof spawn>>();

  const place = (own?: Variables) => {
    folder ??= isolate();
    return { cwd: folder.home, env: minskyEnvironment(folder.home, folder.outer, own) };
  };

  // `live` is normally empty by now. A test that failed before it could stop its process leaves one
  // behind, which would keep running and could hold a port.
  afterAll(async () => {
    for (const child of [...live]) {
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    }
    if (folder) rmSync(folder.root, { recursive: true, force: true });
  });

  return {
    /** The processes from `start` that have not exited yet. */
    live: live as ReadonlySet<ReturnType<typeof spawn>>,

    /** Start `minsky <args>` and leave it running. */
    start(args: string[], options: { env?: Variables; stdio?: StdioOptions } = {}) {
      const { env, stdio = ["pipe", "pipe", "pipe"] } = options;
      const child = spawn("bun", [MINSKY_CLI, ...args], { ...place(env), stdio });
      live.add(child);
      child.on("exit", () => live.delete(child));
      return child;
    },

    /** Run `minsky <args>` to its end. `status` is -1 if it did not end by itself. */
    run(args: string[], options: { env?: Variables; input?: string; timeout?: number } = {}) {
      const { env, input, timeout = 15_000 } = options;
      const result = spawnSync("bun", [MINSKY_CLI, ...args], {
        ...place(env),
        input,
        timeout,
        encoding: "utf8",
      });
      return {
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        status: result.status ?? -1,
      };
    },
  };
}
