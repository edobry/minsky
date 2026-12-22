/**
 * Which environment variables would lead a test to this machine's configuration, database,
 * transcripts or provider keys. `tests/setup.ts` removes them from every test run.
 *
 * That file loads before any test, so this one must not import `child_process`, not even
 * indirectly: `evals/feasibility/vercel/keychain-stub.ts` patches that module, and a patch does not
 * reach an import that was made before it.
 */
import { environmentMappings } from "@minsky/domain/configuration/sources/environment";

type Variables = Record<string, string | undefined>;

/** The `MINSKY_*` variables that steer a test run. Every other one is a setting of the machine. */
const TEST_RUN_CONTROL = /^MINSKY_(TEST_|LOG_|STATE_DIR$|PREPUSH_FULL_SUITE$)/;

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
