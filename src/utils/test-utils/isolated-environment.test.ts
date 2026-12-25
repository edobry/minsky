/**
 * A test run must not reach the configuration, database, transcripts or provider keys of the
 * machine it runs on.
 *
 * Nothing here looks at the real ones. A decoy sits in every place where Minsky, Bun or a Postgres
 * client looks for a setting, also in the untracked files of a checkout, `.minsky/config.local.yaml`
 * and `.env`. A separate `bun test` then reports what it, and each process it starts, can see: with
 * the `tests/setup.ts` preload nothing, and without it the decoys.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real `bun test` process and
   its children find on disk and in their environment; a fake fs cannot show that */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentMappings } from "@minsky/domain/configuration/sources/environment";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS } from "../../../scripts/spawn-with-watchdog";
import { minskyEnvironment, writeDecoyConfig } from "./isolated-environment";
import { dotenvVariables, machineSettings } from "./machine-settings";

const REPO = join(import.meta.dir, "..", "..", "..");
const DECOY = "decoy";

/** Every variable that Minsky maps to its configuration, apart from the ones for logging. */
const CONFIG_VARIABLES = Object.entries(environmentMappings)
  .filter(([, path]) => !path.startsWith("logger."))
  .map(([name]) => name);

/** Settings that reach a test by another way than Minsky's own mapping. */
const OTHER_VARIABLES = [
  "MINSKY_NOT_MAPPED_ANYWHERE",
  "DATABASE_URL",
  "PGHOST",
  "PGPASSWORD",
  "AWS_SECRET_ACCESS_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "RAILWAY_API_TOKEN",
  "VOYAGE_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
];

const VARIABLES = [...CONFIG_VARIABLES, ...OTHER_VARIABLES];

/**
 * Set only in a `.env` file in the working folder, which every Bun process loads by itself. The last
 * two would survive a run that removes `machineSettings` alone.
 */
const DOTENV_VARIABLES = ["MINSKY_FROM_DOTENV_FILE", "TEST_DATABASE_URL", "NOT_KNOWN_TO_ANYONE"];

/** What the caller sets to allow a test a real local database. A run must pass it on. */
const TEST_DATABASE_CONSENT = "MINSKY_ALLOW_TEST_DB";

const importOf = (path: string) => JSON.stringify(join(REPO, "packages/domain/src", path));

/** What the process that runs this can see. `projectFiles` is what Minsky read from the checkout. */
const LOOK = `
import ${JSON.stringify(Bun.resolveSync("reflect-metadata", REPO))};
import { homedir } from "node:os";
import { ConfigurationLoader } from ${importOf("configuration/loader.ts")};
export async function look() {
  const { config, sources } = await new ConfigurationLoader({ skipValidation: true }).load();
  const projectFiles = sources.find(({ source }) => source.name === "project")?.config;
  return { env: { ...process.env }, home: homedir(), config, projectFiles };
}
`;

const CHILD = `
import { look } from "./look";
console.log(JSON.stringify(await look()));
`;

/** Each way of starting a process that tests and the code under test use. */
const STARTS: Record<string, string> = {
  "Bun.spawn": `await new Response(Bun.spawn(command).stdout).text()`,
  "Bun.spawn with an options object": `await new Response(Bun.spawn({ cmd: command }).stdout).text()`,
  "Bun.spawnSync": `Bun.spawnSync(command).stdout.toString()`,
  "Bun.spawn with process.env": `await new Response(Bun.spawn(command, { env: { ...process.env } }).stdout).text()`,
  "Bun.$": `await Bun.$\`bun ./child.ts\`.text()`,
  "child_process.spawnSync": `spawnSync("bun", ["./child.ts"]).stdout.toString()`,
  "child_process.execSync": `execSync("bun ./child.ts").toString()`,
  "child_process.execFile": `(await promisify(execFile)("bun", ["./child.ts"])).stdout`,
};
const TEST_PROCESS = "the test process";

/** Starts where the test chooses the variables itself, and passes on only where the home is. */
const OWN = `{ env: { PATH: process.env.PATH, HOME: homedir(), XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } }`;
const STARTS_WITH_OWN_ENVIRONMENT: Record<string, string> = {
  "Bun.spawn with its own environment": `await new Response(Bun.spawn(command, ${OWN}).stdout).text()`,
  "Bun.spawnSync with its own environment": `Bun.spawnSync(command, ${OWN}).stdout.toString()`,
  "child_process.spawnSync with its own environment": `spawnSync("bun", ["./child.ts"], ${OWN}).stdout.toString()`,
  "child_process.execFile with its own environment": `(await promisify(execFile)("bun", ["./child.ts"], ${OWN})).stdout`,
};
const ALL_STARTS = { ...STARTS, ...STARTS_WITH_OWN_ENVIRONMENT };

const report = (name: string, start: string) =>
  `seen[${JSON.stringify(name)}] = lastLine(${start});`;

/**
 * The starts that a test can wait for run side by side, so that the case takes as long as the
 * slowest of them and not their sum. The synchronous ones block, and run one after another.
 */
const reports = () => {
  const starts = Object.entries(ALL_STARTS);
  const waited = starts.filter(([, start]) => start.includes("await "));
  const blocking = starts.filter(([, start]) => !start.includes("await "));
  return [
    "  await Promise.all([",
    ...waited.map(([name, start]) => `    (async () => { ${report(name, start)} })(),`),
    "  ]);",
    ...blocking.map(([name, start]) => `  ${report(name, start)}`),
  ].join("\n");
};

/**
 * Two parts of Minsky read the files by themselves. The task backend loads `.env` once more when it
 * is imported, whatever Bun was told, and the compiler looks up `harness` in the local file.
 */
const CASE = `
import { look } from "./look";
import ${importOf("tasks/githubBackendConfig.ts")};
import { readRecordedHarness } from ${importOf("compile/compile.ts")};
import * as files from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { execFile, execSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
// A process that finds a decoy may also write log lines.
const lastLine = (output: string) => JSON.parse(output.trim().split("\\n").at(-1) ?? "");
test("report", async () => {
  const command = ["bun", "./child.ts"];
  const seen: Record<string, unknown> = {};
  const harness = await readRecordedHarness(process.cwd(), files as never);
  seen[${JSON.stringify(TEST_PROCESS)}] = { ...(await look()), harness };
${reports()}
  writeFileSync("./seen.json", JSON.stringify(seen));
  expect(Object.keys(seen).length).toBe(${Object.keys(ALL_STARTS).length + 1});
});
`;

interface Sight {
  env: Record<string, string>;
  home: string;
  config: unknown;
  projectFiles: unknown;
  harness?: string;
}

const root = mkdtempSync(join(tmpdir(), "test-isolation-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run the case above where every setting is a decoy, and return what each process could see. */
async function look(folder: string, preload: string[]): Promise<Record<string, Sight>> {
  const cwd = join(root, folder);
  const tmp = join(cwd, "tmp");
  const home = join(cwd, `${DECOY}-home`);
  const configHome = join(cwd, `${DECOY}-config`);
  mkdirSync(tmp, { recursive: true });
  writeDecoyConfig(join(home, ".config"));
  writeDecoyConfig(configHome);
  // A `package.json` makes this folder the project that Minsky looks for its files in.
  writeFileSync(join(cwd, "package.json"), "{}");
  mkdirSync(join(cwd, ".minsky"));
  writeFileSync(join(cwd, ".minsky", "config.yaml"), "tasks:\n  backend: committed\n");
  writeFileSync(join(cwd, ".minsky", "config.local.yaml"), `workspace:\n  harness: ${DECOY}\n`);
  writeFileSync(join(cwd, ".env"), DOTENV_VARIABLES.map((name) => `${name}=${DECOY}\n`).join(""));
  writeFileSync(join(cwd, "look.ts"), LOOK);
  writeFileSync(join(cwd, "child.ts"), CHILD);
  writeFileSync(join(cwd, "case.test.ts"), CASE);

  // Without a limit of its own the nested run would have Bun's default of 5 seconds, which no
  // runner here uses and which a slow machine passes.
  const limit = `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`;
  const run = Bun.spawn(["bun", "test", limit, ...preload, "./case.test.ts"], {
    cwd,
    env: {
      ...Object.fromEntries(VARIABLES.map((name) => [name, DECOY])),
      [TEST_DATABASE_CONSENT]: "1",
      PATH: process.env.PATH,
      TMPDIR: tmp,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      // This process runs with the preload, so what keeps the two files out must not be passed on.
      BUN_OPTIONS: undefined,
      MINSKY_TEST_IGNORE_LOCAL_FILES_IN: undefined,
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const output = await new Response(run.stderr).text();
  expect(await run.exited, output).toBe(0);
  return Bun.file(join(cwd, "seen.json")).json();
}

/** Where in `sight` a decoy turned up, such as `HOME` or `config`. */
function decoysIn(sight: Sight): string[] {
  const { env, ...rest } = sight;
  return [...Object.entries(env), ...Object.entries(rest)]
    .filter(([, value]) => JSON.stringify(value).includes(DECOY))
    .map(([name]) => name)
    .sort();
}

const PLACES = [TEST_PROCESS, ...Object.keys(ALL_STARTS)];

describe("tests/setup.ts keeps this machine's settings out of a test run", () => {
  test("no process sees one, and each gets the private home of the run", async () => {
    const seen = await look("isolated", ["--preload", join(REPO, "tests", "setup.ts")]);

    const found = Object.fromEntries(
      PLACES.map((place) => [place, decoysIn(seen[place] as Sight)])
    );
    expect(found).toEqual(Object.fromEntries(PLACES.map((place) => [place, []])));

    const { home } = seen[TEST_PROCESS] as Sight;
    expect(home).toStartWith(root);
    for (const place of PLACES) {
      const { env } = seen[place] as Sight;
      expect([place, env.HOME, env.XDG_CONFIG_HOME]).toEqual([place, home, join(home, ".config")]);
    }

    // The caller's consent arrives. What it allows is still not one of the decoys above.
    for (const place of [TEST_PROCESS, ...Object.keys(STARTS)]) {
      const { env } = seen[place] as Sight;
      expect([place, env[TEST_DATABASE_CONSENT]]).toEqual([place, "1"]);
    }

    // The committed file next to the local one is still read.
    for (const place of PLACES) {
      const { projectFiles } = seen[place] as Sight;
      expect([place, projectFiles]).toEqual([place, { tasks: { backend: "committed" } }]);
    }
  });

  test("each of them would without the preload", async () => {
    const seen = await look("exposed", []);

    const files = ["config", "home", "projectFiles", ...DOTENV_VARIABLES];
    for (const place of PLACES) {
      const variables = place in STARTS_WITH_OWN_ENVIRONMENT ? [] : VARIABLES;
      const found = decoysIn(seen[place] as Sight);
      expect([place, found]).toEqual([place, expect.arrayContaining([...files, ...variables])]);
    }
    expect(decoysIn(seen[TEST_PROCESS] as Sight)).toContain("harness");
  });
});

describe("dotenvVariables", () => {
  const folder = join(root, "dotenv");
  const empty = join(root, "no-dotenv");
  const contents: Record<string, string> = {
    ".env": `# COMMENTED=1
PLAIN=1
  INDENTED = 1
export EXPORTED=1
WITH_COLON: 1
QUOTED="two
INSIDE_A_VALUE=lines"
EMPTY=
PATH=/nowhere
NODE_ENV=production
`,
    ".env.local": "LOCAL=1\r\nWINDOWS_LINES=1\r\n",
    ".env.test.local": "TEST_LOCAL=1",
    ".env.development": "DEVELOPMENT=1",
    ".env.example": "EXAMPLE=1",
  };

  beforeAll(() => {
    mkdirSync(folder);
    mkdirSync(join(empty, ".env"), { recursive: true });
    for (const [name, text] of Object.entries(contents)) writeFileSync(join(folder, name), text);
  });

  test("names what the files define, for every NODE_ENV, except what a run cannot lose", () => {
    expect(dotenvVariables(folder).sort()).toEqual([
      "DEVELOPMENT",
      "EMPTY",
      "EXPORTED",
      "INDENTED",
      "INSIDE_A_VALUE",
      "LOCAL",
      "PLAIN",
      "QUOTED",
      "TEST_LOCAL",
      "WINDOWS_LINES",
      "WITH_COLON",
    ]);
  });

  /** The variables that a new Bun process has in `cwd`. */
  const variablesIn = (cwd: string, mode: string): string[] => {
    const { stdout } = Bun.spawnSync(
      ["bun", "-e", "console.log(JSON.stringify(Object.keys(process.env)))"],
      { cwd, env: { PATH: process.env.PATH, NODE_ENV: mode, BUN_OPTIONS: undefined } }
    );
    return JSON.parse(stdout.toString());
  };

  test.each([
    ["test", ["TEST_LOCAL"]],
    ["development", ["DEVELOPMENT", "LOCAL", "WINDOWS_LINES"]],
  ])("misses nothing that Bun loads when NODE_ENV is %s", (mode, ofThisMode) => {
    const without = variablesIn(empty, mode);
    const loaded = variablesIn(folder, mode).filter((name) => !without.includes(name));

    const always = ["EMPTY", "EXPORTED", "INDENTED", "PLAIN", "QUOTED", "WITH_COLON"];
    expect(loaded.sort()).toEqual([...always, ...ofThisMode].sort());
    expect(dotenvVariables(folder)).toEqual(expect.arrayContaining(loaded));
  });

  test("ignores a folder that has the name of such a file", () => {
    expect(dotenvVariables(empty)).toEqual([]);
  });
});

describe("machineSettings", () => {
  test("leaves the variables that steer a test run", () => {
    const env = {
      PATH: "/bin",
      CI: "true",
      MINSKY_TEST_CLOCK_SHIFT_DAYS: "30",
      MINSKY_STATE_DIR: "/state",
      MINSKY_LOG_MODE: "STRUCTURED",
      MINSKY_ALLOW_TEST_DB: "1",
      RUN_INTEGRATION_TESTS: "1",
    };
    expect(machineSettings(env)).toEqual([]);
  });

  test.each(["TEST_DATABASE_URL", "INTEGRATION_POSTGRES_URL", "SUPABASE_INTEGRATION_BRANCH_URL"])(
    "leaves %s and the Postgres client variables that belong to it",
    (name) => {
      const client = { PGPASSWORD: "test", PGHOST: "127.0.0.1" };
      expect(machineSettings({ ...client, [name]: "postgres://test@127.0.0.1/test" })).toEqual([]);
      expect(machineSettings(client)).toEqual(["PGPASSWORD", "PGHOST"]);
    }
  );

  test("consent to a test database keeps none of the machine's own database settings", () => {
    const env = { MINSKY_ALLOW_TEST_DB: "1", MINSKY_POSTGRES_URL: "x", DATABASE_URL: "x" };
    expect(machineSettings(env)).toEqual(["MINSKY_POSTGRES_URL", "DATABASE_URL"]);
  });

  test("removes the configured database also from a run that names a test database", () => {
    const env = { TEST_DATABASE_URL: "x", MINSKY_POSTGRES_URL: "x", DATABASE_URL: "x" };
    expect(machineSettings(env)).toEqual(["MINSKY_POSTGRES_URL", "DATABASE_URL"]);
  });
});

const CACHE = "BUN_RUNTIME_TRANSPILER_CACHE_PATH";

describe("minskyEnvironment", () => {
  const home = "/private/home-of-one-test";

  test("takes nothing but the listed variables from outside", () => {
    const names = ["PATH", "NODE_ENV", "BUN_OPTIONS", "SOME_NEW_SETTING", ...CONFIG_VARIABLES];
    const outer = Object.fromEntries(names.map((name) => [name, `outer ${name}`]));

    const env = minskyEnvironment(home, outer);

    const passedOn = Object.values(env).filter((value) => value.startsWith("outer "));
    expect(passedOn).toEqual(["outer PATH", "outer NODE_ENV"]);
  });

  test("keeps the home, configuration and state inside the given folder", () => {
    const env = minskyEnvironment(home, { HOME: "/elsewhere", XDG_CONFIG_HOME: "/elsewhere" });

    const { HOME, XDG_CONFIG_HOME, XDG_STATE_HOME, MINSKY_STATE_DIR } = env;
    for (const folder of [HOME, XDG_CONFIG_HOME, XDG_STATE_HOME, MINSKY_STATE_DIR]) {
      expect(folder).toStartWith(home);
    }
  });

  test("lets the test add, replace or remove a variable", () => {
    const outer = { MINSKY_LOG_MODE: "STRUCTURED" };
    const own = { ADDED: "1", MINSKY_STATE_DIR: "/chosen", MINSKY_LOG_MODE: undefined };

    const env = minskyEnvironment(home, outer, own);

    expect(env).toMatchObject({ ADDED: "1", MINSKY_STATE_DIR: "/chosen" });
    expect(env).not.toHaveProperty("MINSKY_LOG_MODE");
  });

  test("keeps Bun's transpiler cache off, also when the test tries to remove the setting", () => {
    const moved = minskyEnvironment(home, {}, { HOME: `${home}/pod`, [CACHE]: undefined });
    expect(moved).toMatchObject({ HOME: `${home}/pod`, [CACHE]: "0" });
    expect(minskyEnvironment(home, {}, { [CACHE]: "/a/folder" })[CACHE]).toBe("/a/folder");
  });
});
