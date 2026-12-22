/**
 * A test run must not reach the configuration, database, transcripts or provider keys of the
 * machine it runs on.
 *
 * Nothing here looks at the real ones. A decoy sits in every place where Minsky, Bun or a Postgres
 * client looks for a setting. A separate `bun test` then reports what it, and each process it
 * starts, can see: with the `tests/setup.ts` preload nothing, and without it the decoys.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real `bun test` process and
   its children find on disk and in their environment; a fake fs cannot show that */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentMappings } from "@minsky/domain/configuration/sources/environment";
import { minskyEnvironment, writeDecoyConfig } from "./isolated-environment";
import { machineSettings } from "./machine-settings";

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

/** Set only in a `.env` file in the working folder, which every Bun process loads by itself. */
const DOTENV_VARIABLE = "MINSKY_FROM_DOTENV_FILE";

/** Reports the environment and home folder of a process that a test started. */
const CHILD = `
import { homedir } from "node:os";
console.log(JSON.stringify({ env: process.env, home: homedir() }));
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

const CASE = `
import ${JSON.stringify(Bun.resolveSync("reflect-metadata", REPO))};
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { execFile, execSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { ConfigurationLoader } from ${JSON.stringify(join(REPO, "packages/domain/src/configuration/loader.ts"))};
test("report", async () => {
  const command = ["bun", "./child.ts"];
  const seen: Record<string, unknown> = {};
  const { config } = await new ConfigurationLoader({ skipValidation: true }).load();
  seen[${JSON.stringify(TEST_PROCESS)}] = { env: { ...process.env }, home: homedir(), config };
${Object.entries(STARTS)
  .map(([name, start]) => `  seen[${JSON.stringify(name)}] = JSON.parse(${start});`)
  .join("\n")}
  writeFileSync("./seen.json", JSON.stringify(seen));
  expect(Object.keys(seen).length).toBe(${Object.keys(STARTS).length + 1});
});
`;

interface Sight {
  env: Record<string, string>;
  home: string;
  config?: unknown;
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
  writeFileSync(join(cwd, ".env"), `${DOTENV_VARIABLE}=${DECOY}\n`);
  writeFileSync(join(cwd, "child.ts"), CHILD);
  writeFileSync(join(cwd, "case.test.ts"), CASE);

  const run = Bun.spawn(["bun", "test", ...preload, "./case.test.ts"], {
    cwd,
    env: {
      ...Object.fromEntries(VARIABLES.map((name) => [name, DECOY])),
      PATH: process.env.PATH,
      TMPDIR: tmp,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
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

const PLACES = [TEST_PROCESS, ...Object.keys(STARTS)];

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
  });

  test("each of them would without the preload", async () => {
    const seen = await look("exposed", []);

    for (const place of PLACES) {
      const found = decoysIn(seen[place] as Sight);
      expect(found).toEqual(expect.arrayContaining(["home", DOTENV_VARIABLE, ...VARIABLES]));
    }
    expect(decoysIn(seen[TEST_PROCESS] as Sight)).toContain("config");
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

  test("removes the configured database also from a run that names a test database", () => {
    const env = { TEST_DATABASE_URL: "x", MINSKY_POSTGRES_URL: "x", DATABASE_URL: "x" };
    expect(machineSettings(env)).toEqual(["MINSKY_POSTGRES_URL", "DATABASE_URL"]);
  });
});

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
});
