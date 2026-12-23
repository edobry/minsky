/**
 * `minsky behaviors`: list the behavior files of a project, and say for each
 * whether its guidance, its check and its tests are found.
 *
 * A Commander command added in src/cli.ts. It is not a shared command: it has no
 * id in the shared command registry, so it is not served as an MCP tool.
 */

import { Command } from "commander";
import { log } from "@minsky/shared/logger";
import { exit } from "@minsky/shared/process";
import {
  allPartsFound,
  loadBehaviors,
  resolveBehavior,
  type Behavior,
  type BehaviorFiles,
} from "@minsky/domain/rules/behaviors";
import { getErrorMessage } from "@minsky/domain/schemas/error";
import { projectFiles } from "./project-files";
import { renderList, renderStatus } from "./render";

interface BehaviorsOptions {
  json?: boolean;
  repo?: string;
}

interface Loaded {
  files: BehaviorFiles;
  behaviors: Behavior[];
}

/** Reads the behavior files, or prints why one cannot be loaded and returns null. */
function load(options: BehaviorsOptions): Loaded | null {
  const files = projectFiles(options.repo ?? process.cwd());
  try {
    return { files, behaviors: loadBehaviors(files) };
  } catch (error) {
    // The loader's message names the file and what is wrong with it.
    log.cliError(`Cannot load the behavior files. ${getErrorMessage(error)}`);
    return null;
  }
}

const asJson = (value: unknown): string => JSON.stringify(value, null, 2);

export function createBehaviorsCommand(): Command {
  const behaviors = new Command("behaviors").description(
    "Behavior files: what an agent should do, with the rule, check and tests behind it"
  );

  behaviors
    .command("list")
    .description("List each behavior file with the rule, check and tests it points to")
    .option("--json", "Print JSON")
    .option("--repo <path>", "Project folder (default: the current folder)")
    .action((options: BehaviorsOptions) => {
      const loaded = load(options);
      if (!loaded) return exit(1);
      log.cli(options.json ? asJson(loaded.behaviors) : renderList(loaded.behaviors));
    });

  behaviors
    .command("status")
    .description(
      "Say per behavior whether its guidance, check and tests are found, and whether " +
        "the generated hook lists name its hook"
    )
    .option("--json", "Print JSON")
    .option("--repo <path>", "Project folder (default: the current folder)")
    .action((options: BehaviorsOptions) => {
      const loaded = load(options);
      if (!loaded) return exit(1);
      const statuses = loaded.behaviors.map((behavior) => resolveBehavior(behavior, loaded.files));
      log.cli(options.json ? asJson(statuses) : renderStatus(statuses));
      if (!statuses.every(allPartsFound)) exit(1);
    });

  return behaviors;
}
