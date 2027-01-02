/**
 * The harness-facing project checks (mt#5154): recorded harness vs caller,
 * compiled outputs for that harness, and the observability hook baseline.
 * Pure over their injected deps; see `project-checks.ts` for the defaults.
 */

import * as path from "path";
import { readDeclaredCompileTargets } from "../compile/declared-targets";
import { ruleTsPath } from "../compile/rule-sources";
import {
  MONOLITHIC_TARGET_OUTPUTS,
  readMonolithicOwnership,
} from "../compile/monolithic-ownership";
import { RULE_SOURCE_DIR } from "../rules/types";
import { getErrorMessage } from "../errors/index";
import { parseJsonText } from "../configuration/parse-config-text";
import type { AgentHarness } from "../runtime/harness-detection";
import {
  BASELINE_INSTALL_FILES,
  PROJECT_LOCAL_SETTINGS_FILENAME,
  buildBaselineRegistration,
  findMissingBaselineRegistration,
} from "../setup/hook-provisioning";
import { GENERATE_COMMAND } from "../rules/rule-bundles";
import {
  PROJECT_CHECKS,
  type CompileCheckSummary,
  type Deps,
  type ProjectDoctorDiagnostic,
  type ProjectDoctorInput,
} from "./types";

/** Where a harness's compiled rule outputs live, relative to the workspace. */
const HARNESS_OUTPUT_DIRS: Record<string, string[]> = {
  "claude-code": [".claude/rules", ".claude/skills"],
  cursor: [".cursor/rules"],
};

/**
 * The folder a compile target writes, and the source folder it writes it from. With a rule file
 * (`suffix`) or a skill in the source folder the compile creates the output folder: `claude-rules` makes its folder on
 * every run, also when no rule is tied to a path; the other two make theirs with the first file.
 * So the folder being absent then is never the state a compile leaves, whichever harness is
 * recorded, and a folder whose target the compile does not run here is not expected at all.
 */
const TARGET_OUTPUT_DIRS: Record<string, { dir: string; source: string; suffix?: string }> = {
  "claude-rules": { dir: ".claude/rules", source: ".minsky/rules", suffix: ".mdc" },
  "claude-skills": { dir: ".claude/skills", source: ".minsky/skills" },
  "cursor-rules-ts": { dir: ".cursor/rules", source: ".minsky/rules", suffix: ".mdc" },
};

export function harnessCheck(
  input: ProjectDoctorInput,
  deps: Deps
): { diagnostic: ProjectDoctorDiagnostic; callerHarness: AgentHarness | undefined } {
  const recorded = input.config.workspace?.harness;
  const source = input.config.workspace?.harnessSource;
  let callerHarness: AgentHarness | undefined;
  try {
    callerHarness = deps.resolveCallerHarness(input.callerAgentId);
  } catch {
    callerHarness = undefined;
  }
  const check = PROJECT_CHECKS.harness;

  if (!recorded) {
    // A WARNING, not an error: an unset `workspace.harness` is the normal state
    // for any project onboarded before mt#5153 added the field — including the
    // Minsky repo itself (mt#5154 AT3). An error here would fail the doctor for
    // every such project. A recorded harness that DISAGREES with the caller is
    // the real fault, and that stays an error below.
    return {
      callerHarness,
      diagnostic: {
        check,
        status: "warning",
        scope: "project",
        message: "No harness is recorded for this project (`workspace.harness` is unset).",
        suggestion: `Run \`minsky setup --client ${callerHarness && callerHarness !== "standalone" ? callerHarness : "<claude-code|cursor|grok>"}\` in the project to record it.`,
      },
    };
  }
  if (!callerHarness || callerHarness === "standalone") {
    return {
      callerHarness,
      diagnostic: {
        check,
        status: "warning",
        scope: "project",
        message: `Recorded harness is "${recorded}"; the caller's harness could not be determined, so it was not compared.`,
      },
    };
  }
  if (callerHarness === recorded) {
    return {
      callerHarness,
      diagnostic: {
        check,
        status: "pass",
        scope: "project",
        message: `Recorded harness "${recorded}" matches the caller's${source ? ` (source: ${source})` : ""}.`,
      },
    };
  }
  const explicit = source === "flag";
  return {
    callerHarness,
    diagnostic: {
      check,
      status: explicit ? "warning" : "error",
      scope: "project",
      message: `Recorded harness is "${recorded}" but this call runs under "${callerHarness}"${
        explicit
          ? " — it was set explicitly (`harnessSource: flag`), so this may be intended."
          : source
            ? ` — it was ${source === "installed" ? "defaulted from the installed clients" : `derived from ${source}`}, not chosen.`
            : " — and no `harnessSource` is recorded (written before mt#5153)."
      }`,
      suggestion: `Run \`minsky setup --client ${callerHarness}\` in the project if ${callerHarness} is the harness you use here.`,
    },
  };
}

/**
 * The output folders the compile would have written here and that are not there: the folder of
 * each target the compile runs in this project whose source folder holds a file. A source folder
 * that cannot be listed says nothing about its outputs.
 */
function absentOutputFolders(
  workspacePath: string,
  summary: CompileCheckSummary,
  deps: Deps
): Array<{ target: string; dir: string; source: string }> {
  const at = (dir: string): string => path.join(workspacePath, dir);
  const holdsSource = (dir: string, suffix = ""): boolean => {
    try {
      return deps.pathExists(at(dir)) && deps.listDir(at(dir)).some((n) => n.endsWith(suffix));
    } catch {
      // intentional-swallow: an unlistable source folder is not evidence of a missing output
      return false;
    }
  };
  return summary.targets.flatMap(({ target }) => {
    const output = TARGET_OUTPUT_DIRS[target];
    if (!output || deps.pathExists(at(output.dir))) return [];
    if (!holdsSource(output.source, output.suffix)) return [];
    return [{ target, dir: output.dir, source: output.source }];
  });
}

const CODEX_TARGET = "agents.md";
const CODEX_OUTPUT = MONOLITHIC_TARGET_OUTPUTS[CODEX_TARGET];

type CodexIssue = Pick<ProjectDoctorDiagnostic, "status" | "message" | "suggestion">;

/**
 * A clean compile only vouches for the selected targets. Codex reads the project's AGENTS.md,
 * so a clean skills or Cursor target cannot establish that the installed rules reached Codex.
 * Use the same ownership and committed-target readers as compile in the named workspace.
 */
async function codexRulesIssue(
  workspacePath: string,
  summary: CompileCheckSummary,
  deps: Deps
): Promise<CodexIssue | undefined> {
  const source = path.join(workspacePath, RULE_SOURCE_DIR);
  const fs = { readFile: async (p: string) => deps.readTextFile(p) };
  const target = summary.targets.find((t) => t.target === CODEX_TARGET);
  try {
    if (!deps.pathExists(source)) return;
    // Match the compiler's two source layouts without importing any project code.
    const hasRules = deps
      .listDir(source)
      .some((name) => name.endsWith(".mdc") || deps.pathExists(ruleTsPath(workspacePath, name)));
    if (!hasRules) return;
    const owner = await readMonolithicOwnership(path.join(workspacePath, CODEX_OUTPUT), fs);
    if (owner === "unreadable") {
      return {
        status: "error",
        message: `${CODEX_OUTPUT} could not be read. Codex rule delivery could not be verified.`,
        suggestion: `Check read access to ${CODEX_OUTPUT} and rerun config doctor.`,
      };
    }
    if (owner === "generated" && target && !target.stale) return;

    // A target omitted from both lists may have been left out by the project itself.
    const gated = summary.gatedOut.some((g) => g.target === CODEX_TARGET);
    const declared =
      target || gated ? undefined : await readDeclaredCompileTargets(workspacePath, fs);
    const exclusion =
      declared && !declared.includes(CODEX_TARGET)
        ? `The project's compile.targets list excludes ${CODEX_TARGET}. `
        : "";
    if (owner === "foreign") {
      return {
        status: "warning",
        message: `${exclusion}${CODEX_OUTPUT} is project-owned. Its Codex rules are unverified.`,
        suggestion: `Keep ${CODEX_OUTPUT} and review it against the rules in ${RULE_SOURCE_DIR}.`,
      };
    }

    const state = owner === "absent" ? "missing" : target ? "stale" : "not checked";
    const command = target ? GENERATE_COMMAND : `${GENERATE_COMMAND} --target ${CODEX_TARGET}`;
    return {
      status: exclusion || state === "not checked" ? "warning" : "error",
      message: `${exclusion}${CODEX_OUTPUT} is ${state}. Codex reads the project's rules here.`,
      suggestion: exclusion
        ? `Review compile.targets if you want Minsky to manage ${CODEX_OUTPUT}.`
        : `Run \`${command}\` in the project.`,
    };
  } catch {
    // intentional-swallow: a parser error can quote private project configuration.
    return {
      status: "error",
      message: `Could not verify the project's Codex rule sources and targets for ${CODEX_OUTPUT}.`,
      suggestion: `Check access to ${RULE_SOURCE_DIR} and the project's compile.targets setting.`,
    };
  }
}

export async function compiledCheck(
  input: ProjectDoctorInput,
  deps: Deps,
  callerHarness: AgentHarness | undefined,
  harnessMismatch: boolean
): Promise<ProjectDoctorDiagnostic> {
  const check = PROJECT_CHECKS.compiled;
  const recorded = input.config.workspace?.harness ?? "(none)";
  let summary: CompileCheckSummary;
  try {
    summary = await deps.compileCheck(input.workspacePath);
  } catch (error) {
    return {
      check,
      status: "error",
      scope: "project",
      message: `\`minsky compile --check\` failed: ${getErrorMessage(error)}`,
      suggestion: "Fix the compile error, then run `minsky compile`.",
    };
  }
  const stale = summary.targets.filter((t) => t.stale).map((t) => t.target);
  const callerOutputsNote = (): string => {
    if (!harnessMismatch || !callerHarness) return "";
    const dirs = HARNESS_OUTPUT_DIRS[callerHarness] ?? [];
    const present = dirs.filter((d) => deps.pathExists(path.join(input.workspacePath, d)));
    return present.length === 0 && dirs.length > 0
      ? ` The caller's harness "${callerHarness}" has no compiled outputs here (${dirs.join(", ")} absent) — nothing it loads is reachable.`
      : "";
  };
  if (recorded === "codex") {
    const issue = await codexRulesIssue(input.workspacePath, summary, deps);
    if (issue) {
      const others = stale.filter((target) => target !== CODEX_TARGET);
      const staleNote = others.length ? ` Also stale or missing: ${others.join(", ")}.` : "";
      const callerNote = callerOutputsNote();
      return {
        ...issue,
        check,
        scope: "project",
        status: stale.length > 0 || callerNote ? "error" : issue.status,
        message: `${issue.message}${staleNote}${callerNote}`,
      };
    }
  }
  if (stale.length > 0) {
    return {
      check,
      status: "error",
      scope: "project",
      message: `Compiled outputs for harness "${recorded}" are stale or missing: ${stale.join(", ")}.${callerOutputsNote()}`,
      suggestion: "Run `minsky compile` in the project.",
    };
  }
  const gated = summary.gatedOut.filter((g) => g.kind === "harness").map((g) => g.target);
  // With no harness mismatch and with no harness recorded too: the compile check can report
  // "in sync" for a checkout that lacks a folder the compile would write, and that is not a
  // state to pass in silence. Decided from the targets the compile runs here, not the harness.
  const absent = absentOutputFolders(input.workspacePath, summary, deps);
  if (!callerOutputsNote() && absent.length > 0) {
    return {
      check,
      status: "warning",
      scope: "project",
      message:
        `The compile check reports no stale target (${summary.targets
          .map((t) => t.target)
          .join(", ")}), yet ${absent.length === 1 ? "a folder" : "folders"} the compile writes ` +
        `${absent.length === 1 ? "is" : "are"} absent: ${absent
          .map((a) => `${a.dir} (target ${a.target}, from ${a.source})`)
          .join("; ")}. What ${absent.length === 1 ? "it carries" : "they carry"} is not ` +
        `reachable until \`${GENERATE_COMMAND}\` has written ${absent.length === 1 ? "it" : "them"}.`,
      suggestion: `Run \`${GENERATE_COMMAND}\` in the project.`,
    };
  }
  return {
    check,
    status: harnessMismatch && callerOutputsNote() ? "error" : "pass",
    scope: "project",
    message: `Compiled outputs for harness "${recorded}" are in sync (${
      summary.targets.map((t) => t.target).join(", ") || "no targets"
    }${gated.length > 0 ? `; harness-gated: ${gated.join(", ")}` : ""}).${callerOutputsNote()}`,
    ...(harnessMismatch && callerOutputsNote()
      ? { suggestion: `Run \`minsky setup --client ${callerHarness}\` then \`minsky compile\`.` }
      : {}),
  };
}

export function hooksCheck(
  input: ProjectDoctorInput,
  deps: Deps,
  harness: string | undefined
): ProjectDoctorDiagnostic {
  const check = PROJECT_CHECKS.hooks;
  const cursorList = path.join(input.workspacePath, ".cursor", "hooks.json");
  const grokNote = deps.pathExists(cursorList)
    ? (() => {
        try {
          const text = deps.readTextFile(cursorList);
          return text.includes("block-git-gh-cli.ts")
            ? " Grok Build Agents Window list `.cursor/hooks.json` names `block-git-gh-cli`."
            : " `.cursor/hooks.json` is present but does not name `block-git-gh-cli`.";
        } catch (error) {
          return ` \`.cursor/hooks.json\` could not be read: ${getErrorMessage(error)}.`;
        }
      })()
    : " Grok Build Agents Window list `.cursor/hooks.json` is absent; run `minsky compile --target cursor-hooks`.";
  if (harness !== "claude-code") {
    const grokHarness = harness === "grok" || harness === "cursor";
    const listOk = deps.pathExists(cursorList) && grokNote.includes("names `block-git-gh-cli`");
    return {
      check,
      status: grokHarness ? "warning" : "pass",
      scope: "project",
      message: grokHarness
        ? listOk
          ? `No Claude hook baseline is provisioned for harness "${harness ?? "(none)"}".${grokNote} Load is unverified until grok inspect lists the native hooks.`
          : `No Claude hook baseline is provisioned for harness "${harness ?? "(none)"}".${grokNote}`
        : `No Claude hook baseline is provisioned for harness "${harness ?? "(none)"}".`,
    };
  }
  const registration = buildBaselineRegistration(deps.hookInstallDir);
  const candidates = [
    path.join(input.workspacePath, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME),
    path.join(input.workspacePath, ".claude", "settings.json"),
  ];
  const settingsPath = candidates.find((p) => deps.pathExists(p));
  let hooks: unknown = undefined;
  if (settingsPath) {
    try {
      hooks = (parseJsonText(deps.readTextFile(settingsPath)) as { hooks?: unknown }).hooks;
    } catch (error) {
      return {
        check,
        status: "error",
        scope: "project",
        message: `${settingsPath} could not be parsed: ${getErrorMessage(error)}`,
      };
    }
  }
  const missingRegistration = findMissingBaselineRegistration(hooks, registration);
  const missingFiles = BASELINE_INSTALL_FILES.filter(
    (f) => !deps.pathExists(path.join(deps.hookInstallDir, f))
  );
  if (missingRegistration.length === 0 && missingFiles.length === 0) {
    return {
      check,
      status: "pass",
      scope: "project",
      message: `Observability baseline is registered in ${settingsPath ?? "the project settings"} and installed at ${deps.hookInstallDir}.${grokNote}`,
    };
  }
  const parts: string[] = [];
  if (!settingsPath)
    parts.push("no `.claude/settings.local.json` or `.claude/settings.json` in the project");
  else if (missingRegistration.length > 0) {
    const events = [...new Set(missingRegistration.map((m) => m.event))];
    parts.push(
      `${missingRegistration.length} baseline registration(s) missing from ${settingsPath} (events: ${events.join(", ")})`
    );
  }
  if (missingFiles.length > 0) {
    parts.push(`not installed at ${deps.hookInstallDir}: ${missingFiles.join(", ")}`);
  }
  return {
    check,
    status: "error",
    scope: "project",
    message: `Observability hooks are incomplete: ${parts.join("; ")}.`,
    suggestion: "Run `minsky setup --client claude-code` in the project to provision them.",
  };
}
