/**
 * `minsky behaviors`: list the behavior files of a project, and say for each
 * whether its guidance, its check and its tests are found.
 *
 * A Commander command added in src/cli.ts. It is not a shared command: it has no
 * id in the shared command registry, so it is not served as an MCP tool. It reads
 * files only, and src/cli.ts starts it without the container
 * (`isBehaviorsInvocation`).
 */

import { resolve } from "path";
import { Command } from "commander";
import { log } from "@minsky/shared/logger";
import { exit } from "@minsky/shared/process";
import { projectFiles } from "./project-files";
import { behaviorsReport, type ReportKind } from "./report";

interface BehaviorsOptions {
  json?: boolean;
  repo?: string;
}

function run(kind: ReportKind, options: BehaviorsOptions): void {
  const root = resolve(options.repo ?? process.cwd());
  const report = behaviorsReport(kind, root, projectFiles(root), options.json === true);
  if (report.isError) log.cliError(report.text);
  else log.cli(report.text);
  if (report.exitCode !== 0) exit(report.exitCode);
}

export function createBehaviorsCommand(): Command {
  const behaviors = new Command("behaviors").description(
    "Behavior files: what an agent should do, with the rule, check and tests behind it"
  );

  behaviors
    .command("list")
    .description("List each behavior file with the rule, check and tests it points to")
    .option("--json", "Print JSON")
    .option("--repo <path>", "Project folder (default: the current folder)")
    .action((options: BehaviorsOptions) => run("list", options));

  behaviors
    .command("status")
    .description(
      "Say per behavior whether its guidance, check and tests are found, and whether " +
        "the generated hook lists name its hook"
    )
    .option("--json", "Print JSON")
    .option("--repo <path>", "Project folder (default: the current folder)")
    .action((options: BehaviorsOptions) => run("status", options));

  return behaviors;
}
