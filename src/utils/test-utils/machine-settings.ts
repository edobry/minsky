/**
 * Which environment variables would lead a test to this machine's configuration, database,
 * transcripts or provider keys. `tests/setup.ts` removes them from every test run, along with
 * everything that a `.env` file defines.
 *
 * That file loads before any test, so this one must not import `child_process`, not even
 * indirectly: `evals/feasibility/vercel/keychain-stub.ts` patches that module, and a patch does not
 * reach an import that was made before it.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { environmentMappings } from "@minsky/domain/configuration/sources/environment";

type Variables = Record<string, string | undefined>;

/**
 * The `MINSKY_*` variables that steer a test run. Every other one is a setting of the machine.
 * `MINSKY_ALLOW_TEST_DB` names no database: it only stops `src/cockpit/db-providers.ts` from
 * refusing the one that the run configures itself.
 */
const TEST_RUN_CONTROL = /^MINSKY_(TEST_|LOG_|STATE_DIR$|PREPUSH_FULL_SUITE$|ALLOW_TEST_DB$)/;

/** Variables that hold a credential, whichever program they belong to. */
const CREDENTIAL =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SIGNING_KEY|SERVICE_ROLE_KEY)(_|$)/;

/** Folders outside the home folder that hold real transcripts. */
const TRANSCRIPT_FOLDER = /^(CLAUDE_CONFIG_DIR|CLAUDE_PROJECTS_DIR|CODEX_HOME)$/;

/** Read by Postgres clients, for what a connection string leaves out. */
const POSTGRES_CLIENT = /^PG[A-Z]+$/;

/** A run that may use a database names it in one of these. They are never removed. */
const TEST_DATABASES = [
  "INTEGRATION_POSTGRES_URL",
  "SUPABASE_INTEGRATION_BRANCH_URL",
  "TEST_DATABASE_URL",
];

function isMachineSetting(name: string): boolean {
  const configPath: string | undefined = (environmentMappings as Record<string, string>)[name];
  if (configPath !== undefined) return !configPath.startsWith("logger.");
  if (name.startsWith("MINSKY_")) return !TEST_RUN_CONTROL.test(name);
  return name === "DATABASE_URL" || CREDENTIAL.test(name) || TRANSCRIPT_FOLDER.test(name);
}

/**
 * The names in `env` to remove. The Postgres client variables stay if the run names a test
 * database, because then they belong to it, such as its password in `PGPASSWORD`.
 */
export function machineSettings(env: Variables): string[] {
  const hasTestDatabase = TEST_DATABASES.some((name) => env[name]);
  return Object.keys(env).filter((name) =>
    POSTGRES_CLIENT.test(name) ? !hasTestDatabase : isMachineSetting(name)
  );
}

/**
 * The files that Bun loads by itself, for every `NODE_ENV`: a script that starts a run may have
 * loaded others than the run itself, and passes their values on.
 */
const DOTENV_FILES = ["", ".development", ".production", ".test"].flatMap((mode) => [
  `.env${mode}`,
  `.env${mode}.local`,
]);

/** At the start of a line: `NAME=`, `NAME =`, `NAME:` or `export NAME=`. */
const DOTENV_NAME = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]/gm;

/** A run always has these from elsewhere, and a value in the environment wins over a file. */
const NEVER_FROM_A_FILE = ["PATH", "NODE_ENV"];

/**
 * The names of all variables that the `.env` files in `folder` define. It may return too many, such
 * as a line inside a longer value, but never too few.
 */
export function dotenvVariables(folder: string): string[] {
  const names = DOTENV_FILES.map((name) => join(folder, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === false)
    .flatMap((path) => [...readFileSync(path, "utf8").matchAll(DOTENV_NAME)])
    .map(([, name]) => name as string);
  return [...new Set(names)].filter((name) => !NEVER_FROM_A_FILE.includes(name));
}
