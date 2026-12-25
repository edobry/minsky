/**
 * `config doctor`: which installed rules have no automatic check in this project.
 *
 * Reads the project's rules, its rule selection and its Claude Code settings.
 * It loads no ESLint configuration (that would run the project's code), so lint,
 * git and CI checks are named as not inspected. Missing checks are reported in a
 * `pass`: the user cannot install them today, and a warning nobody can clear
 * gets ignored. A guard table that is missing or unreadable is different: nothing
 * was compared and one command produces the table, so that is a `warning`.
 *
 * The same row says when installed rules are an older shipped version (mt#5874).
 * That one is a `warning`: one command clears it.
 */

import * as path from "path";
import { discoverRuleSources } from "../compile/rule-sources";
import { parseJsonText } from "../configuration/parse-config-text";
import type { MinskyCompileFsDeps } from "../compile/types";
import { getErrorMessage } from "../errors/index";
import { findOutdatedRules } from "../init/shipped-rule-versions";
import { selectScaffoldableRules } from "../rules/corpus";
import { getChecksForRule, getEnforcedRules } from "../rules/enforcement-mapping";
import {
  GENERATE_COMMAND,
  GENERATE_COMMAND_HINT,
  checkStatus,
  hasSettingsShape,
} from "../rules/rule-bundles";
import { readRuleSelectionConfig } from "../rules/selection-resolution";
import { RULE_SOURCE_DIR } from "../rules/types";
import { PROJECT_LOCAL_SETTINGS_FILENAME } from "../setup/hook-provisioning";
import {
  PROJECT_CHECKS,
  type Deps,
  type ProjectDoctorDiagnostic,
  type ProjectDoctorInput,
} from "./types";

/** The injected reads as the file system compile takes. Nothing here writes. */
function readOnlyFs(deps: Deps): MinskyCompileFsDeps {
  const noWrite = async (): Promise<never> => {
    throw new Error("config doctor does not write");
  };
  return {
    readFile: async (p) => deps.readTextFile(p),
    readdir: async (p) => deps.listDir(p),
    access: async (p) => {
      if (!deps.pathExists(p)) throw new Error(`${p} does not exist`);
    },
    writeFile: noWrite,
    mkdir: noWrite,
    chmod: noWrite,
  };
}

/** The rules compile would install here that have at least one check on the list. */
async function rulesWithChecks(workspacePath: string, deps: Deps): Promise<string[]> {
  const listed = new Set(getEnforcedRules());
  const sources = await discoverRuleSources(workspacePath, readOnlyFs(deps));
  return sources.map((source) => source.name).filter((name) => listed.has(name));
}

/** `init --overwrite` as this project would run it. */
function updateCommand(input: ProjectDoctorInput): string {
  const backend = input.config.tasks?.backend;
  return `minsky init --overwrite${backend ? ` --backend ${backend}` : ""}`;
}

/**
 * Add the outdated-rule count to the row. Edited rules are not mentioned, and
 * neither is a rule the project turned off, because `init` would not replace it.
 */
async function addOutdatedRules(
  row: ProjectDoctorDiagnostic,
  input: ProjectDoctorInput,
  deps: Deps
): Promise<ProjectDoctorDiagnostic> {
  const readFile = async (p: unknown) => deps.readTextFile(String(p));
  let outdated: string[];
  try {
    const selection = await readRuleSelectionConfig(input.workspacePath, { readFile });
    outdated = await findOutdatedRules(
      path.join(input.workspacePath, ...RULE_SOURCE_DIR.split("/")),
      selectScaffoldableRules(await deps.ruleCorpus(), selection),
      { readFile, exists: async (p) => deps.pathExists(String(p)) },
      deps.ruleVersions
    );
  } catch (error) {
    return {
      ...row,
      status: "warning",
      message: `${row.message} Installed rules were not compared with the shipped versions: ${getErrorMessage(error)}.`,
    };
  }
  if (outdated.length === 0) return row;

  const command = updateCommand(input);
  const subject = outdated.length === 1 ? "installed rule is" : "installed rules are";
  return {
    ...row,
    status: "warning",
    message:
      `${outdated.length} ${subject} an older version that Minsky shipped ` +
      `(${outdated.join(", ")}). Update with \`${command}\`. ${row.message}`,
    suggestion: command,
  };
}

export async function ruleChecksCheck(
  input: ProjectDoctorInput,
  deps: Deps
): Promise<ProjectDoctorDiagnostic> {
  return addOutdatedRules(await missingChecksRow(input, deps), input, deps);
}

/** The row's first half: installed rules whose automatic check is not in place. */
async function missingChecksRow(
  input: ProjectDoctorInput,
  deps: Deps
): Promise<ProjectDoctorDiagnostic> {
  const base = { check: PROJECT_CHECKS.ruleChecks, scope: "project" as const };

  const claudeSettings: unknown[] = [];
  for (const name of ["settings.json", PROJECT_LOCAL_SETTINGS_FILENAME]) {
    const file = path.join(input.workspacePath, ".claude", name);
    if (!deps.pathExists(file)) continue;
    try {
      const settings: unknown = parseJsonText(deps.readTextFile(file));
      if (!hasSettingsShape(settings)) {
        throw new Error("its hooks are not in the shape Claude Code reads");
      }
      claudeSettings.push(settings);
    } catch (error) {
      return {
        ...base,
        status: "warning",
        message: `Rule checks were not compared: ${file} could not be read (${getErrorMessage(error)}).`,
      };
    }
  }

  let rules: string[];
  try {
    rules = await rulesWithChecks(input.workspacePath, deps);
  } catch (error) {
    return {
      ...base,
      status: "warning",
      message: `The project's rules could not be read: ${getErrorMessage(error)}`,
    };
  }
  if (rules.length === 0) {
    return {
      ...base,
      status: "pass",
      message: "No installed rule here is one Minsky has an automatic check for.",
    };
  }

  // For a guard that runs through a guard dispatcher: the dispatcher's table lies
  // beside its script, and only that table says whether the guard is in it. A table
  // that is missing or cannot be read is not compared, and the row says so.
  const readFile = (relative: string): string | null => {
    const file = path.join(input.workspacePath, ...relative.split("/"));
    try {
      return deps.pathExists(file) ? deps.readTextFile(file) : null;
    } catch {
      // intentional-swallow: an unreadable table is reported as "missing or could not be read"
      return null;
    }
  };

  const harness = input.config.workspace?.harness;
  const client = !harness || harness === "claude-code" ? "claude" : "other";
  const missing: string[] = [];
  const partial = new Map<string, string[]>();
  let unchecked = 0;
  const unreadTables = new Map<string, string[]>();
  for (const rule of rules) {
    const results = getChecksForRule(rule).map((check) => ({
      check,
      ...checkStatus(check, client, { claudeSettings, readFile }),
    }));
    const absent = results.filter((r) => r.state === "not installed");
    if (absent.length > 0) {
      const what = [...new Set(absent.map((r) => r.check.enforces ?? r.check.description))];
      missing.push(`${rule} (nothing here does this: ${what.join("; ")})`);
    }
    for (const gap of new Set(results.flatMap((r) => (r.state === "partial" ? r.misses : [])))) {
      partial.set(gap, [...(partial.get(gap) ?? []), rule]);
    }
    for (const table of new Set(results.flatMap((r) => (r.unreadTable ? [r.unreadTable] : [])))) {
      unreadTables.set(table, [...(unreadTables.get(table) ?? []), rule]);
    }
    if (results.some((r) => r.state === "not checked" && !r.unreadTable)) unchecked += 1;
  }

  const parts: string[] = [];
  if (missing.length > 0) {
    const why =
      client === "claude"
        ? "the Claude Code hook behind it is not registered in this project's settings"
        : `the check behind it is a Claude Code hook and this project uses "${harness}"`;
    parts.push(`Written guidance only here, because ${why}: ${missing.join(", ")}.`);
  } else if (unreadTables.size === 0) {
    // Only when every hook was compared: with a table unread, "none missing" is not known.
    parts.push("No missing Claude Code hook for the installed rules.");
  }
  if (partial.size > 0) {
    const gaps = [...partial].map(([gap, affected]) => `${gap} (${affected.join(", ")})`);
    parts.push(`Only partly checked: ${gaps.join("; ")}.`);
  }
  if (unchecked > 0) {
    const noun = unchecked === 1 ? "rule was" : "rules were";
    parts.push(`Lint, git or CI checks behind ${unchecked} ${noun} not inspected.`);
  }
  parts.push(
    "A registered hook was matched by event only, not which tools it matches or whether it has run."
  );
  if (unreadTables.size > 0) {
    const tables = [...unreadTables].map(
      ([table, affected]) => `${table} (${affected.join(", ")})`
    );
    return {
      ...base,
      status: "warning",
      message:
        `Not compared, because the generated table of guards could not be read whole ` +
        `(missing or unreadable): ` +
        `${tables.join("; ")}. Whether the guards behind these rules run is unknown until ` +
        `${GENERATE_COMMAND_HINT} has produced it. ${parts.join(" ")}`,
      suggestion: GENERATE_COMMAND,
    };
  }
  return { ...base, status: "pass", message: parts.join(" ") };
}
