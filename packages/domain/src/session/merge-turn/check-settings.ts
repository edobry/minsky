/**
 * Which command checks a combination, and whether it runs at all.
 *
 * Neither part comes from the configuration this process loaded at its start. The project's part is
 * read from the commit that is merged into, so a branch cannot weaken the check it has to pass, and
 * a server that merges for several repositories uses the right one for each. The user's file is read
 * again for every merge, so switching the check off works at once, without a restart.
 */
import { deepMergeConfigs } from "../../configuration/deep-merge";
import { parseYamlText } from "../../configuration/parse-config-text";
import { mergeConfigSchema } from "../../configuration/schemas/merge";
import { getUserConfiguration } from "../../configuration/sources/user";

export const PROJECT_CONFIG = ".minsky/config.yaml";

const DEFAULT_TIMEOUT_SECONDS = 240;

export type CheckSettings =
  | { command: string; timeoutMs: number }
  | { off: "switched-off" | "no-command" };

export type ReadUserConfig = () => Record<string, unknown>;

export const readUserConfig: ReadUserConfig = () => getUserConfiguration().config;

function mergeSection(config: unknown): Record<string, unknown> {
  const section = (config as { merge?: unknown } | null | undefined)?.merge;
  return section && typeof section === "object" ? { merge: section } : {};
}

/** Whether the user's file switches the check off, whatever the project says. */
export function isSwitchedOff(userConfig: Record<string, unknown>): boolean {
  const { merge } = userConfig as { merge?: { combinationCheck?: { enabled?: unknown } } };
  return merge?.combinationCheck?.enabled === false;
}

/** @throws when the text is no YAML, or the settings in it are not valid. */
export function resolveCheckSettings(
  projectConfigText: string | undefined,
  userConfig: Record<string, unknown>
): CheckSettings {
  const project = projectConfigText === undefined ? {} : parseYamlText(projectConfigText);
  const { merge } = deepMergeConfigs(mergeSection(project), mergeSection(userConfig)) as {
    merge?: unknown;
  };
  const check = mergeConfigSchema.parse(merge)?.combinationCheck;
  if (check?.enabled === false) return { off: "switched-off" };
  if (check?.command === undefined) return { off: "no-command" };
  return {
    command: check.command,
    timeoutMs: (check.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
  };
}
