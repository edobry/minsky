/**
 * What each locally run service starts from, and what its code loads in ways that following its
 * imports does not show. `restart-rule.ts` combines this with the imports.
 *
 * `tests/architecture/loaded-files.test.ts` holds these tables against the checkout. It fails when
 * a service comes to load a file by a computed path that is not declared here, when a declaration
 * no longer matches its module, and when `src/cli.ts` imports a command group in a new way.
 */

import type { ComputedLoad, LoadSpec } from "./loaded-files";

const CLI_ENTRY = "src/cli.ts";

/** The services the tray runs from the checkout and whose processes decide themselves to restart. */
export const SELF_RESTARTING_SERVICES = ["minsky-mcp", "minsky-ops", "reviewer"] as const;
export type SelfRestartingService = (typeof SELF_RESTARTING_SERVICES)[number];

export interface ServiceProcess {
  /** The files its processes start from. */
  entries: readonly string[];
  /** For a service started through the CLI: the command group it runs. */
  commandGroup?: string;
  /**
   * Files its processes read when they start and that no import leads to: Bun's own configuration,
   * the lock file, and what the code finds through the working directory.
   */
  alsoLoads: readonly string[];
  /** Files it loads and does not restart for. */
  ignores: readonly string[];
  /**
   * Where a file that is neither code nor known data may still be something the service reads.
   * Such a file restarts it: nothing says that it is not loaded.
   */
  sourceTrees: RegExp;
}

const LOCK_FILE = "bun.lock";
/** Bun looks for it in the directory a process is started in. */
const BUN_CONFIG = "bunfig.toml";
/** Read once at the start, from the root of the directory the process is started in. */
const PROJECT_CONFIG = ".minsky/config.yaml";

/** `src/` and every workspace package's `src/`, without the web frontend, which has its own build. */
const CLI_SOURCE_TREES = /^(?:src\/(?!cockpit\/web\/)|packages\/[^/]+\/src\/)/;

export const SERVICE_PROCESSES: Readonly<Record<SelfRestartingService, ServiceProcess>> = {
  "minsky-mcp": {
    entries: [CLI_ENTRY],
    commandGroup: "mcp",
    // Not the root manifests: a new dependency reaches a process run from source only after an
    // install, which neither the server nor its supervisor does, the root package.json mostly
    // changes for scripts, and a restart interrupts every connected conversation. A source change
    // that needs a new dependency or compiler option restarts the server anyway. The two services
    // below wait for an idle moment first, so they take the restart.
    alsoLoads: [PROJECT_CONFIG, BUN_CONFIG],
    ignores: ["package.json", "tsconfig.json"],
    sourceTrees: CLI_SOURCE_TREES,
  },
  "minsky-ops": {
    entries: [CLI_ENTRY],
    commandGroup: "ops",
    alsoLoads: [LOCK_FILE, PROJECT_CONFIG, BUN_CONFIG],
    ignores: [],
    sourceTrees: CLI_SOURCE_TREES,
  },
  reviewer: {
    // The launcher stays up as the server's parent, so it is as old as the server.
    entries: ["services/reviewer/scripts/local-start.ts", "services/reviewer/src/server.ts"],
    // It runs in its own directory, so the root bunfig.toml and .minsky/config.yaml are not its.
    alsoLoads: [LOCK_FILE, `services/reviewer/${BUN_CONFIG}`],
    ignores: [],
    sourceTrees: /^(?:services\/reviewer\/|packages\/[^/]+\/src\/)/,
  },
};

/**
 * `src/cli.ts` imports a command group (`./commands/<group>/index`) only when that group is the one
 * being run, so a service does not load the others through it.
 */
const COMMAND_GROUP_IMPORT = /^\.\/commands\/([^/]+)\/index$/;

/** The command group a dynamic import in `src/cli.ts` loads, or null for any other import. */
export function commandGroupOf(importer: string, specifier: string): string | null {
  if (importer !== CLI_ENTRY) return null;
  return COMMAND_GROUP_IMPORT.exec(specifier)?.[1] ?? null;
}

const DOMAIN_MIGRATIONS = "packages/domain/src/storage/migrations/pg/";
const NOT_OWN_CODE =
  "imports the definitions of the workspace it is asked to compile, not the service's own code";
const OWN_PLACE_FOR_GIT = "uses its own place only to ask git about the checkout";

/** Keyed by module. Every module a service reaches that loads something by a computed path. */
export const COMPUTED_LOADS: Readonly<Record<string, ComputedLoad>> = {
  "packages/domain/src/ai/tokenizer-service.ts": {
    places: 1,
    why: "imports one encoding of an npm package, which only an install changes",
  },
  "packages/domain/src/compile/loaded-definitions.ts": {
    places: 2,
    why: "only clears the list of modules already loaded, so that a compile reads them again",
  },
  "packages/domain/src/compile/run-checkout-compile.ts": {
    places: 1,
    why: "names the folder the command line runs from, to ask whether it is installed; loads no file",
  },
  "packages/domain/src/compile/targets/agent-target.ts": { places: 1, why: NOT_OWN_CODE },
  "packages/domain/src/compile/targets/claude-skills.ts": { places: 1, why: NOT_OWN_CODE },
  "packages/domain/src/compile/targets/cursor-rules-ts.ts": { places: 1, why: NOT_OWN_CODE },
  "packages/domain/src/compile/targets/rule-loader.ts": { places: 1, why: NOT_OWN_CODE },
  "packages/domain/src/deployment/public-origin.ts": {
    places: 1,
    why: "looks for the directory that holds services/; service-resolver.ts loads from there",
  },
  "packages/domain/src/deployment/service-resolver.ts": {
    places: 1,
    data: ["services/*/deploy.config.ts"],
    why: "imports the deploy.config.ts of a service it is asked about, and keeps it",
  },
  "packages/domain/src/persistence/migration-rule.ts": {
    places: 1,
    why: "the file of an npm package (Postgres' parser), which only an install or a build changes",
  },
  "packages/domain/src/persistence/postgres-migration-operations.ts": {
    places: 2,
    data: [DOMAIN_MIGRATIONS],
    why: "both paths are the migrations directory, from source and from the bundle",
  },
  "packages/domain/src/persistence/providers/postgres-provider.ts": {
    places: 2,
    data: [DOMAIN_MIGRATIONS],
    why: "both paths are the migrations directory, from source and from the bundle",
  },
  "packages/domain/src/rules/corpus.ts": {
    places: 2,
    data: ["packages/domain/src/rules/corpus/"],
    why: "both paths are the rule texts, from source and from the bundle",
  },
  "packages/domain/src/session/clove/local-install.ts": {
    places: 1,
    why: "a child process probes native packages installed in the private worker copy",
  },
  "packages/domain/src/session/clove/local.ts": {
    places: 1,
    why: "checks its own location to reject a worker-supplied tool without loading another file",
  },
  "packages/domain/src/setup/hook-provisioning.ts": {
    places: 2,
    why: "copies the hook files into a project at the moment it is asked to, and keeps nothing",
  },
  "packages/domain/src/skills/corpus.ts": {
    places: 2,
    why:
      "both paths are the compiled skills, from the bundle and from the checkout; they are read " +
      "at the moment a project is set up, and nothing is kept",
  },
  "services/reviewer/scripts/local-start.ts": {
    places: 1,
    data: ["infra/Pulumi.prod.yaml"],
    why: "gives the server its directory, and pulumi the one with the webhook secret, read once",
  },
  "services/reviewer/src/claude-cli-provider.ts": {
    places: 1,
    modules: ["services/reviewer/src/claude-file-tools-mcp.ts"],
    why: "starts this one script as a process for each review; the two have to match",
  },
  "services/reviewer/src/db/migrate.ts": {
    places: 1,
    data: ["services/reviewer/migrations/pg/"],
    why: "the reviewer applies its migrations when it starts",
  },
  "services/reviewer/src/runtime-identity.ts": { places: 1, why: OWN_PLACE_FOR_GIT },
  "services/reviewer/src/server.ts": { places: 1, why: OWN_PLACE_FOR_GIT },
  "services/reviewer/src/staleness-exit.ts": { places: 1, why: OWN_PLACE_FOR_GIT },
  "src/cockpit/codex-drive-launch.ts": {
    places: 1,
    why: "resolves the installed Codex ACP package relative to this module to launch a child process",
  },
  "src/commands/mcp/start-command.ts": { places: 1, why: OWN_PLACE_FOR_GIT },
  "src/commands/ops/conductor.ts": {
    places: 1,
    why: "starts scripts as processes of their own for each run, so they are always current",
  },
  "src/domain/calibration/swept-entries.ts": {
    places: 1,
    modules: ["scripts/lib/calibration-log-declarations.ts"],
    staticImportsOnly: true,
    why: "imports the declared log names; the guards the registry can import are never called here",
  },
};

/** How to walk the imports of `service`. */
export function loadSpecOf(service: SelfRestartingService): LoadSpec {
  const { entries, commandGroup } = SERVICE_PROCESSES[service];
  return {
    entries,
    computedLoads: COMPUTED_LOADS,
    skipDynamicImport: (importer, specifier) => {
      const group = commandGroupOf(importer, specifier);
      return group !== null && commandGroup !== undefined && group !== commandGroup;
    },
  };
}
