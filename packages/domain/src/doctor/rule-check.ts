/**
 * `config doctor`: which installed rules have no automatic check in this project.
 *
 * Reads the project's rules, its rule selection and its Claude Code settings.
 * It loads no ESLint configuration (that would run the project's code), so lint,
 * git and CI checks are named as not inspected. Missing checks are reported in a
 * `pass`: the user cannot install them today, and a warning nobody can clear
 * gets ignored.
 */

import * as path from "path";
import { discoverRuleSources } from "../compile/rule-sources";
import type { MinskyCompileFsDeps } from "../compile/types";
import { getErrorMessage } from "../errors/index";
import { getChecksForRule, getEnforcedRules } from "../rules/enforcement-mapping";
import { checkStatus, hasSettingsShape } from "../rules/rule-bundles";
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

export async function ruleChecksCheck(
  input: ProjectDoctorInput,
  deps: Deps
): Promise<ProjectDoctorDiagnostic> {
  const base = { check: PROJECT_CHECKS.ruleChecks, scope: "project" as const };

  const claudeSettings: unknown[] = [];
  for (const name of ["settings.json", PROJECT_LOCAL_SETTINGS_FILENAME]) {
    const file = path.join(input.workspacePath, ".claude", name);
    if (!deps.pathExists(file)) continue;
    try {
      const settings: unknown = JSON.parse(deps.readTextFile(file));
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

  const harness = input.config.workspace?.harness;
  const client = !harness || harness === "claude-code" ? "claude" : "other";
  const missing: string[] = [];
  const partial = new Map<string, string[]>();
  let unchecked = 0;
  for (const rule of rules) {
    const results = getChecksForRule(rule).map((check) => ({
      check,
      ...checkStatus(check, client, { claudeSettings }),
    }));
    const absent = results.filter((r) => r.state === "not installed");
    if (absent.length > 0) {
      const what = [...new Set(absent.map((r) => r.check.enforces ?? r.check.description))];
      missing.push(`${rule} (nothing here does this: ${what.join("; ")})`);
    }
    for (const gap of new Set(results.flatMap((r) => (r.state === "partial" ? r.misses : [])))) {
      partial.set(gap, [...(partial.get(gap) ?? []), rule]);
    }
    if (results.some((r) => r.state === "not checked")) unchecked += 1;
  }

  const parts: string[] = [];
  if (missing.length > 0) {
    const why =
      client === "claude"
        ? "the Claude Code hook behind it is not registered in this project's settings"
        : `the check behind it is a Claude Code hook and this project uses "${harness}"`;
    parts.push(`Written guidance only here, because ${why}: ${missing.join(", ")}.`);
  } else {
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
  return { ...base, status: "pass", message: parts.join(" ") };
}
