/**
 * `config doctor` in a project whose generated folders are not there (mt#6337): the guard table
 * beside a registered dispatcher, and the compiled outputs of the recorded harness. Neither may
 * read as "all fine" in silence. Every path and file here is made up.
 */
import { describe, test, expect } from "bun:test";
import * as path from "path";
import { PROJECT_CHECKS, runProjectDoctorChecks, type ProjectDoctorDeps } from "./project-checks";
import { getChecksForRule, getEnforcedRules } from "../rules/enforcement-mapping";
import { DISPATCHER_TABLE_FILE, DISPATCHER_TABLE_NAME } from "../rules/guard-tables";

const WS = "/ws/made-up";
const RULE_DIR = path.join(WS, ".minsky", "rules");
const SKILL_DIR = path.join(WS, ".minsky", "skills");
const SETTINGS = path.join(WS, ".claude", "settings.json");
const COMPILE = "minsky compile";
/** What the row says of a hook that is not registered. */
const NOT_REGISTERED = "nothing here does this";

/** A rule with a guard that runs through a dispatcher, and the hooks behind the rule. */
const RULE = getEnforcedRules().find((rule) =>
  getChecksForRule(rule).some((c) => c.type === "claude-code-hook" && c.dispatcherGuard)
);
if (!RULE) throw new Error("the rule-to-check list has no guard that runs through a dispatcher");
const HOOKS = getChecksForRule(RULE).flatMap((c) => (c.type === "claude-code-hook" ? [c] : []));
const eventsOf = (name: string): string[] => (name.split(/[[:]/)[0] ?? "").split("/");
const TABLE = path.posix.join(
  path.posix.dirname(HOOKS.find((c) => c.dispatcherGuard)?.configPath ?? ""),
  DISPATCHER_TABLE_FILE
);

/** Settings that register every hook behind the rule on its events. */
function settings(): string {
  const hooks: Record<string, unknown[]> = {};
  for (const hook of HOOKS) {
    for (const event of eventsOf(hook.name)) {
      (hooks[event] ??= []).push({
        hooks: [{ type: "command", command: `$DIR/${hook.configPath}` }],
      });
    }
  }
  return JSON.stringify({ hooks });
}

/** A table that names every dispatched guard behind the rule, as the formatter writes it. */
function table(): string {
  const entries = HOOKS.filter((c) => c.dispatcherGuard).flatMap((c) =>
    eventsOf(c.name).map(
      (event) => `  {\n    name: "${c.dispatcherGuard}",\n    event: "${event}",\n  },`
    )
  );
  return `export const ${DISPATCHER_TABLE_NAME} = [\n${entries.join("\n")}\n];\n`;
}

async function doctor(files: Record<string, string>, folders: string[] = [RULE_DIR]) {
  const deps: ProjectDoctorDeps = {
    resolveCallerHarness: () => "claude-code",
    readOriginUrl: () => null,
    compileCheck: async () => ({
      targets: [{ target: "claude-rules", stale: false }],
      gatedOut: [],
    }),
    appCoverage: async () => [],
    tokenRepoAccess: async (repo) => ({ state: "push" as const, repo }),
    hookInstallDir: "/state/made-up/hooks",
    ruleCorpus: async () => [],
    listDir: () => [`${RULE}.mdc`],
    pathExists: (p) => folders.includes(p) || p in files,
    readTextFile: (p) => {
      const found = files[p];
      if (found === undefined) throw Object.assign(new Error("none"), { code: "ENOENT" });
      return found;
    },
  };
  const rows = await runProjectDoctorChecks(
    { workspacePath: WS, config: { workspace: { harness: "claude-code", harnessSource: "flag" } } },
    deps
  );
  const row = (check: string) => {
    const found = rows.find((r) => r.check === check);
    if (!found) throw new Error(`no row ${check}`);
    return found;
  };
  return { rules: row(PROJECT_CHECKS.ruleChecks), compiled: row(PROJECT_CHECKS.compiled) };
}

const projectFiles = (): Record<string, string> => ({
  [path.join(RULE_DIR, `${RULE}.mdc`)]: "---\ndescription: d\n---\n# Rule\n",
  [SETTINGS]: settings(),
});

describe("rule checks: the guard table beside a registered dispatcher", () => {
  test("no table file: a warning that names the table, the rule and the command", async () => {
    const { rules } = await doctor(projectFiles());
    expect(rules.status).toBe("warning");
    expect(rules.message).toContain(TABLE);
    expect(rules.message).toContain("missing or could not be read");
    expect(rules.message).toContain(RULE);
    expect(rules.message).toContain(COMPILE);
    expect(rules.suggestion).toBe(COMPILE);
    // Not the wrong answer the missing file used to give: "the hook is not registered".
    expect(rules.message).not.toContain(NOT_REGISTERED);
    expect(rules.message).not.toContain("Lint, git or CI checks");
  });

  test("a table that cannot be read is reported the same way", async () => {
    const files = projectFiles();
    const deps = await doctor(files, [RULE_DIR, path.join(WS, ...TABLE.split("/"))]);
    expect(deps.rules.status).toBe("warning");
    expect(deps.rules.message).toContain(TABLE);
  });

  test("the table is there and names the guard: passes as before", async () => {
    const { rules } = await doctor({
      ...projectFiles(),
      [path.join(WS, ...TABLE.split("/"))]: table(),
    });
    expect(rules.status).toBe("pass");
    expect(rules.message).not.toContain("missing or could not be read");
    expect(rules.message).not.toContain(NOT_REGISTERED);
    expect(rules.suggestion).toBeUndefined();
  });

  test("the table is there and leaves the guard out: still written guidance only, in a pass", async () => {
    const { rules } = await doctor({
      ...projectFiles(),
      [path.join(WS, ...TABLE.split("/"))]: `export const ${DISPATCHER_TABLE_NAME} = [\n];\n`,
    });
    expect(rules.status).toBe("pass");
    expect(rules.message).toContain(NOT_REGISTERED);
  });
});

describe("compiled outputs: no output folder of the recorded harness", () => {
  const IN_SYNC = 'Compiled outputs for harness "claude-code" are in sync (claude-rules).';

  test("sources there, outputs absent, no harness mismatch: says so with the command", async () => {
    const { compiled } = await doctor(projectFiles());
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(".claude/rules, .claude/skills absent");
    expect(compiled.message).toContain(".minsky/rules is there");
    expect(compiled.message).toContain(COMPILE);
    expect(compiled.suggestion).toContain(COMPILE);
  });

  test("both source folders are named when both are there", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, SKILL_DIR]);
    expect(compiled.message).toContain(".minsky/rules and .minsky/skills are there");
  });

  test("an output folder is there: passes with the message it had", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, path.join(WS, ".claude/rules")]);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toBe(IN_SYNC);
  });

  test("no sources to compile: nothing is missing, so it passes", async () => {
    const { compiled } = await doctor({ [SETTINGS]: settings() }, []);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toBe(IN_SYNC);
  });
});
