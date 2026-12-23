/**
 * `minsky init` top-level CLI command.
 *
 * Delegates execution to the shared `init` command definition in the registry,
 * keeping logic DRY while presenting `init` as a top-level CLI command rather
 * than a subcommand nested under an INIT category wrapper.
 */
import { Command } from "commander";
import { sharedCommandRegistry } from "../../adapters/shared/command-registry";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { RULE_FORMAT_DESCRIPTION } from "../../utils/option-descriptions";
import { getAvailableBackendsString } from "@minsky/domain/tasks/taskConstants";

export function createInitCommand(): Command {
  const cmd = new Command("init");
  cmd.description("Initialize a project for Minsky");

  // Mirror all options from the shared command definition (init.ts)
  cmd.option("--repo <path>", "Repository path to initialize");
  // Derived, not hand-written (mt#4673). This line used to carry its own copy of
  // the "(available: github, minsky)" string, so it stayed wrong even where the
  // shared parameter description was corrected — the second copy is exactly what
  // makes a fix verified against `getAvailableBackends()` alone look complete
  // while `init --help`, the surface the defect was reported on, still lied.
  cmd.option("--backend <string>", `Backend type (available: ${getAvailableBackendsString()})`);
  cmd.option("--overwrite", "Overwrite existing resources", false);
  cmd.option("--workspace-path <path>", "Workspace path");
  cmd.option("--github-owner <string>", "GitHub repository owner");
  cmd.option("--github-repo <string>", "GitHub repository name");
  cmd.option("--rule-format <string>", RULE_FORMAT_DESCRIPTION);
  cmd.option("--mcp <string>", "Enable/disable MCP configuration");
  cmd.option("--mcp-transport <string>", "MCP transport type (stdio, sse, httpStream)");
  cmd.option("--mcp-port <string>", "Port for MCP network transports");
  cmd.option("--mcp-host <string>", "Host for MCP network transports");
  // mt#5153: the explicit harness answer; same flag as `setup` and `mcp register`.
  cmd.option(
    "--client <string>",
    "MCP client / agent harness to set this project up for (cursor, claude-code, ...). " +
      "Optional: detected from the environment or the MCP caller when possible; init refuses " +
      "and names this flag when it cannot tell"
  );
  // mt#4872 SC4. These MUST be mirrored here as well as in the shared
  // definition: the INIT category is hidden from CLI auto-generation
  // (`init-customizations.ts`) because this file registers `init` as a
  // top-level command, so a parameter added only to the shared registry
  // reaches the MCP surface and never appears on the CLI at all. Same
  // parallel-implementation shape as `compileCheckTargets` in mt#4866 — caught
  // here by regenerating the completion manifest and finding the flags absent.
  //
  // GUARDED: `src/adapters/shared/commands/init.test.ts` → "every shared init
  // parameter has a matching CLI flag" fails if you add a parameter to the
  // shared definition without mirroring it here. Add both, or that test tells
  // you which one you missed.

  cmd.option(
    "--enable <ids>",
    "Rule ids to enable, comma-separated (non-interactive selection; see `minsky rules list`)"
  );
  cmd.option(
    "--disable <ids>",
    "Rule ids to decline, comma-separated (non-interactive selection; base rules cannot be declined)"
  );

  cmd.action(async (options) => {
    try {
      const commandDef = sharedCommandRegistry.getCommand("init");
      if (!commandDef) {
        console.error("Shared command 'init' not found in registry");
        process.exit(1);
      }

      const result = await commandDef.execute(
        {
          repo: options.repo,
          backend: options.backend,
          overwrite: options.overwrite ?? false,
          workspacePath: options.workspacePath,
          githubOwner: options.githubOwner,
          githubRepo: options.githubRepo,
          ruleFormat: options.ruleFormat,
          mcp: options.mcp,
          mcpTransport: options.mcpTransport,
          mcpPort: options.mcpPort,
          mcpHost: options.mcpHost,
          enable: options.enable,
          disable: options.disable,
          client: options.client,
        },
        { interface: "cli" }
      );

      const typed = result as { success: boolean; message?: string };
      if (typed.message) console.log(typed.message);
      if (!typed.success) process.exit(1);
    } catch (error: unknown) {
      console.error(`Error: ${getLoggableErrorSummary(error)}`);
      process.exit(1);
    }
  });

  return cmd;
}
