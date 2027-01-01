#!/usr/bin/env bun
// MUST be the first import. A direct `import "reflect-metadata"` here does NOT survive bundling —
// bun lowers the CommonJS import to a declaration emitted after the other imports' initializers, so
// tsyringe's polyfill guard fires first and the bundle dies at startup. The indirection through a
// module is what preserves the order (mt#3680; full mechanism in that file's docblock).
import "./reflect-polyfill";

// mt#1745: cold-start profiling. Loaded FIRST so the module-level timer
// baseline is set as early as possible — every other checkpoint's `t=` is
// relative to this point. No-op when MINSKY_MCP_PROFILE=1 is unset.
import { profileCheckpoint } from "./utils/cold-start-profile";
profileCheckpoint("cli_top");

// mt#2464: declare this process a one-shot command BEFORE setupConfiguration() below, which is
// where the persistence/backend bootstrap emits its first `log.info` lines. Without this the
// domain diagnostic sink treats a scripted `minsky ...` invocation (stderr redirected, so not a
// terminal) the same as a deployed container and writes boot chatter to its stderr — which breaks
// any command that promises clean output. `minsky security check-credentials --quiet` documents
// exactly that and asserts it three ways; its tests are the regression guard for this line.
// The `start` subcommands that are long-running servers declare themselves back.
import { setProcessRole } from "@minsky/shared/logger";
setProcessRole("one-shot-command");

// Over stdio, stdout is the tool server's wire from the first byte, and loading the configuration
// can already log.
import { commandLineServesStdio } from "./cli-discriminators";
import { isStdoutReserved, reserveStdoutForProtocol } from "./mcp/protocol-stdout";
if (commandLineServesStdio(process.argv)) reserveStdoutForProtocol();

// mt#5667: honor a user's private local CLI database selection (or maintenance hold) BEFORE
// configuration loads, so no database socket can be opened on the wrong route. A no-op when no
// selection file exists, and for native services (`mcp start`, `ops start`, `cockpit start`).
import {
  applyLocalCliSelection,
  describeLocalCliSelectionFailure,
} from "@minsky/domain/configuration/local-cli-selection";
try {
  applyLocalCliSelection();
} catch (error) {
  const message = describeLocalCliSelectionFailure(error);
  if (message === null) throw error;
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

// CRITICAL: Import and setup config FIRST before any other imports that might use configuration
// This ensures the custom configuration system is initialized before any code tries to access it
import { setupConfiguration } from "@minsky/domain/config-setup";
import { ConfigValidationError } from "@minsky/domain/configuration/loader";
import packageJson from "../package.json" with { type: "json" };

// Wait for configuration to be initialized before proceeding with other imports.
// Schema-validation failures get a clean one-line user-facing error here at
// the CLI boundary, instead of propagating to the Winston uncaughtException
// handler which would emit a stack trace + process-metadata dump (mt#1801).
try {
  await setupConfiguration();
} catch (error) {
  if (error instanceof ConfigValidationError) {
    // ConfigValidationError.message starts with "Configuration validation failed: ..."
    // — already names the unrecognized key and field path. Emit cleanly +
    // a remediation hint, then exit non-zero. The hint is environment-agnostic
    // (PR #1090 R1 NB#1) — doesn't prescribe a specific config path or install
    // method since both vary by platform and install source.
    //
    // mt#3067: this branch writes and then exits IMMEDIATELY, before the
    // preAction hook that normally installs synchronous writes has had a
    // chance to run — so the same exit-before-drain truncation applies here.
    // Install it inline first.
    // It writes to the file descriptor itself, past a reservation.
    if (!isStdoutReserved()) enableSynchronousStdout();
    process.stderr.write(`Error: ${error.message}\n`);
    process.stderr.write(
      "Hint: remove the unknown key from your Minsky config file, " +
        "or update the Minsky binary if it predates the relevant schema change.\n"
    );
    process.exit(1);
  }
  // Unknown failure: let it propagate to the Winston uncaughtException
  // handler so we get the full diagnostic dump for genuinely unexpected
  // errors.
  throw error;
}
profileCheckpoint("config_setup_complete");

import { Command } from "commander";
import { log } from "@minsky/shared/logger";
import { exit } from "@minsky/shared/process";
import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";
import { redactParserErrors } from "./adapters/shared/bridges/cli/parser-error-redaction";
import { validateError } from "@minsky/domain/schemas/error";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  registerEmbeddingsHealthEventEmitter,
  resolveContainerPersistence,
} from "@minsky/domain/ai/embeddings-health-wiring";
import {
  isMcpStartStdio,
  isCompletionInvocation,
  isCapacityPaceInvocation,
  isCapacityPlansInvocation,
  isCapacityPromotionInvocation,
  isCapacityRecommendInvocation,
  isCapacityWaitInvocation,
  isBehaviorsInvocation,
  isCompileInvocation,
  isPrimeInvocation,
  needsSharedCommands,
  NON_INTERACTIVE_FLAG,
  registrationCommand,
  isCockpitInvocation,
  isLongLivedServerInvocation,
} from "./cli-discriminators";
profileCheckpoint("cli_imports_complete");

/**
 * Root CLI command
 */
export const cli = new Command("minsky")
  .description("Minsky development workflow tool")
  // Version comes from package.json (single source of truth) — the literal was a
  // hardcoded "1.0.0" until mt#3616; mt#233's bump automation writes package.json,
  // so this read makes `minsky --version` track releases with no further wiring.
  .version(packageJson.version)
  .option(NON_INTERACTIVE_FLAG, "Disable interactive prompts, error on missing required parameters")
  .hook("preAction", (thisCommand) => {
    const opts = thisCommand.opts();
    if (opts.nonInteractive) {
      process.env.MINSKY_NON_INTERACTIVE = "1";
    }
  });

/**
 * Create the CLI command structure
 */
export async function createCli(container: AppContainerInterface): Promise<Command> {
  // Compile registers its own command below. Its shared counterpart is hidden from the
  // CLI, so skip the factory and its category customizations along with the registry.
  const requestedCommand = registrationCommand(process.argv.slice(2));
  const sharedCli = needsSharedCommands(requestedCommand)
    ? await import("./adapters/cli/cli-command-factory")
    : undefined;

  // Shared command handlers access services via context.container (mt#761).
  sharedCli?.cliFactory.setContainer(container);

  // mt#4218: an embeddings degradation inside a CLI process was recorded
  // nowhere. `minsky tasks index-embeddings` and its siblings run real
  // embedding calls, so `EmbeddingsHealthTracker.recordError` fires here — but
  // only `mcp start` ever registered an emitter, so the event resolved null and
  // was dropped. Registered here, at CLI construction, rather than in the
  // preAction hook below: registration only stores a closure, and
  // `resolveContainerPersistence` returns `undefined` until the container
  // actually has persistence, so registering before init is both safe and what
  // keeps a degradation during init itself recordable.
  registerEmbeddingsHealthEventEmitter(() => resolveContainerPersistence(container));

  sharedCli?.setupCommonCommandCustomizations(cli);

  // mt#3067: make stdout/stderr synchronous for one-shot commands.
  //
  // main() below ends with an explicit exit(0); when stdout is a PIPE, stream
  // writes are async, so that exit discarded whatever was still buffered —
  // every `minsky ... | jq` and every hook that shells out and parses stdout
  // silently received truncated JSON above ~192 KiB. Synchronous writes
  // complete before write() returns, so the exit has nothing left to drop.
  //
  // Long-lived servers are excluded: they never exit-while-buffered, and sync
  // writes would block their event loop.
  cli.hook("preAction", (_thisCommand, actionCommand) => {
    if (isLongLivedServerInvocation(actionCommand)) return;
    enableSynchronousStdout();
  });

  // Initialize the container lazily via preAction hook — only when a command
  // actually executes, not during registration or help display. This defers
  // the DB connection (~1s) past Commander parsing.
  //
  // mt#1751: For `mcp start` stdio mode, skip this eager init entirely. The
  // start-command action will kick off init in the background AFTER server
  // construction, so the MCP `initialize` JSON-RPC handshake can complete
  // while DI is still resolving. Tool handlers await the init promise
  // before dispatching, so the first tool call pays the deferred cost (and
  // subsequent calls find the container ready). This matters because the
  // /mcp reconnect path spawns a fresh process for every reconnect — paying
  // ~1.1s of DB connection cost before the handshake responds is the
  // single biggest contributor to perceived cold-start latency (mt#1745
  // measured it at 72-75% of total).
  //
  // Non-stdio paths (HTTP mode, all other CLI commands) keep the eager
  // preAction init because their startup pattern is different: HTTP mode
  // is long-lived (Profile B per mt#1720), and CLI commands typically need
  // the container resolved before the action body runs.
  cli.hook("preAction", async (_thisCommand, actionCommand) => {
    if (container.has("persistence")) return;

    if (isMcpStartStdio(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_mcp_stdio");
      log.debug("Container init deferred for mcp start stdio (mt#1751)");
      return;
    }

    // mt#1892: shell-completion TAB handler must not touch DB / DI container.
    // Latency budget is 300ms; container init alone is ~1s. Skip outright.
    if (isCompletionInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_completions_complete");
      log.debug("Container init skipped for completions complete (mt#1892)");
      return;
    }

    // This handler reads local snapshots and handles unavailable history itself.
    // An eager pool connection can fail before that fallback is reachable.
    if (isCapacityRecommendInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_capacity_recommend");
      return;
    }
    if (isCapacityPromotionInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_capacity_promotion");
      return;
    }
    if (isCapacityPlansInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_capacity_plans");
      return;
    }
    if (isCapacityPaceInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_capacity_pace");
      return;
    }
    // Many chats run this at once, for hours, and it must not open a database connection.
    if (isCapacityWaitInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_capacity_wait");
      return;
    }

    // Compiling reads and writes files only. The commit hook runs it, and a commit must not wait
    // for the database or be refused because it is unreachable.
    if (isCompileInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_compile");
      return;
    }

    // The behaviors commands read files of the project only, as compile does.
    if (isBehaviorsInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_behaviors");
      return;
    }

    // `minsky prime` runs inside harness SessionStart / PreInvocation hooks and reads workspace
    // files only; skip container initialization so hooks run fast and offline (mt#7171).
    if (isPrimeInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_prime");
      return;
    }

    // mt#2699: the cockpit is a standalone Express server with no tsyringe
    // container (createCockpitCommand discards the parameter; cockpit data
    // paths bootstrap their own lazy PersistenceService singleton). The eager
    // init here (~2.6 s network-bound DB connect) was the dominant share of
    // the cockpit daemon's cold-boot latency — the deeplink white-window gap
    // (mt#2688). Skip outright; nothing on the cockpit path awaits it.
    if (isCockpitInvocation(actionCommand)) {
      profileCheckpoint("preaction_skipped_for_cockpit");
      log.debug("Container init skipped for cockpit commands (mt#2699)");
      return;
    }

    profileCheckpoint("preaction_before_container_init");
    await container.initialize();
    profileCheckpoint("preaction_after_container_init");
    log.debug("Container initialized (lazy, on first command)");
  });

  if (sharedCli) {
    profileCheckpoint("before_shared_commands_load");
    const { registerAllSharedCommands } = await import("./adapters/shared/commands/index");
    profileCheckpoint("shared_commands_module_loaded");
    await registerAllSharedCommands(container);
    profileCheckpoint("shared_commands_registered");
    sharedCli.cliFactory.registerAllCommands(cli);
    profileCheckpoint("cli_factory_registered");
  }

  // Non-shared commands (context, mcp, github, lint, init, setup) pull in expensive
  // dependencies (~700ms total: AI tokenizer, MCP SDK, etc.). Only load when actually
  // invoked or when full help is requested.
  // `needsAll` means "the full command list must be registered before Commander parses".
  // That is true for help (it RENDERS the command list) and for a bare invocation (which
  // prints help). It is NOT true for --version (mt#3090): printing the version string needs
  // zero commands registered, but --version/-V used to be lumped in here with the help flags,
  // so every `minsky --version` eagerly imported all ten non-shared command groups below —
  // MCP SDK, AI tokenizer, and the rest — costing ~455ms to print "1.0.0". Measured
  // ~820ms -> ~365ms by dropping them from this condition.
  //
  // --help itself still pays that ~455ms: it needs the command LIST, and today the only way to get
  // each group's metadata (name/description/options) is to import its implementation, which drags in
  // that group's heavy transitive deps. That metadata is already extracted statically at build time
  // into src/generated/completion-manifest.json — the completion-server reads it in <10ms for
  // exactly this reason (mt#1892). Serving --help from it too is mt#3116.
  const needsAll =
    !requestedCommand ||
    requestedCommand === "--help" ||
    requestedCommand === "-h" ||
    requestedCommand === "help";

  if (needsAll || requestedCommand === "mcp") {
    profileCheckpoint("before_mcp_command_load");
    const { createMCPCommand } = await import("./commands/mcp/index");
    profileCheckpoint("mcp_command_module_loaded");
    cli.addCommand(await createMCPCommand(container));
    profileCheckpoint("mcp_command_added");
  }
  if (needsAll || requestedCommand === "github") {
    const { createGitHubCommand } = await import("./commands/github/index");
    cli.addCommand(createGitHubCommand());
  }
  if (needsAll || requestedCommand === "context") {
    const { createContextCommand } = await import("./commands/context/index");
    cli.addCommand(createContextCommand());
  }
  if (needsAll || requestedCommand === "lint") {
    const { createLintCommand } = await import("./commands/lint/index");
    cli.addCommand(createLintCommand());
  }
  if (needsAll || requestedCommand === "init") {
    const { createInitCommand } = await import("./commands/init/index");
    cli.addCommand(createInitCommand());
  }
  if (needsAll || requestedCommand === "setup") {
    const { createSetupCommand } = await import("./commands/setup/index");
    cli.addCommand(createSetupCommand());
  }
  if (needsAll || requestedCommand === "compile") {
    const { createCompileCommand } = await import("./commands/compile/index");
    cli.addCommand(createCompileCommand());
  }
  if (needsAll || requestedCommand === "cockpit") {
    const { createCockpitCommand } = await import("./commands/cockpit/index");
    cli.addCommand(createCockpitCommand(container));
  }
  if (needsAll || requestedCommand === "completions" || requestedCommand === "completion-server") {
    const { createCompletionsCommand, createCompletionServerCommand } = await import(
      "./commands/completions/index"
    );
    cli.addCommand(createCompletionsCommand());
    // Hidden top-level command invoked by the user's shell on TAB.
    // `tabtab` generates shell scripts that call `minsky completion-server`,
    // not `minsky completions complete`, so this MUST be top-level.
    cli.addCommand(createCompletionServerCommand(), { hidden: true });
  }
  if (needsAll || requestedCommand === "ops") {
    const { createOpsCommand } = await import("./commands/ops/index");
    cli.addCommand(createOpsCommand(container));
  }
  if (needsAll || requestedCommand === "behaviors") {
    const { createBehaviorsCommand } = await import("./commands/behaviors/index");
    cli.addCommand(createBehaviorsCommand());
  }
  if (needsAll || requestedCommand === "prime") {
    const { createPrimeCommand } = await import("./commands/prime/index");
    cli.addCommand(createPrimeCommand());
  }

  // Set error handler: after every command is attached, so it reaches them all.
  redactParserErrors(cli);

  // This allows this file to be imported without immediately running the CLI
  return cli;
}

/**
 * Main entry point when run from command line
 * This is only executed when this file is run directly
 */
async function main(): Promise<void> {
  // Create the DI container with real service factories (deferred initialization)
  const { createCliContainer } = await import("./composition/cli");
  const container = await createCliContainer();

  // Create CLI — container is initialized lazily via preAction hook
  const cliInstance = await createCli(container);
  await cliInstance.parseAsync();

  // Clean up container resources on exit (closes DB connections, etc.)
  await container.close();

  // Still need explicit exit until all resource leaks are fixed
  // The improvements to workspace manager help, but there are other sources.
  // A command that ended normally may still have set an exit code of its own: `capacity wait`
  // tells its ends apart by it.
  exit(typeof process.exitCode === "number" ? process.exitCode : 0);
}

// Run the CLI.
//
// MINSKY_SKIP_CLI_AUTORUN gate (mt#1892): build scripts that need to import
// `createCli` (e.g., scripts/build-completion-manifest.ts) set this env var
// so importing this module does NOT auto-run the CLI. Without the gate, the
// import alone would trigger parseAsync() and exit the build script. The
// env var is registered in HOOK_ONLY_ENV_VARS per the custom ESLint rule
// (mt#1788) so the config-loader skips it.
if (!process.env.MINSKY_SKIP_CLI_AUTORUN) {
  main().catch((err) => {
    // mt#3067: another write-then-exit path. If the failure happened before
    // (or instead of) the preAction hook, writes here are still async.
    if (!isStdoutReserved()) enableSynchronousStdout();
    const validatedError = validateError(err);
    log.systemDebug(`Error caught in main: ${err}`);
    log.systemDebug(`Error stack: ${validatedError.stack || "No stack available"}`);
    log.error(`Unhandled error in CLI: ${validatedError.message}`);
    if (validatedError.stack) log.debug(validatedError.stack);
    exit(1);
  });
}

export default cli;
