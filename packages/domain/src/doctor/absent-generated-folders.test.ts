/**
 * `config doctor` in a project whose generated folders are not there (mt#6337): the guard table
 * beside a registered dispatcher, and the compiled outputs of the recorded harness. Neither may
 * read as "all fine" in silence. Every path and file here is made up.
 */
import { describe, test, expect } from "bun:test";
import * as path from "path";
import {
  PROJECT_CHECKS,
  runProjectDoctorChecks,
  type CompileCheckSummary,
  type ProjectDoctorDeps,
} from "./project-checks";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { getChecksForRule, getEnforcedRules } from "../rules/enforcement-mapping";
import { DISPATCHER_TABLE_FILE, DISPATCHER_TABLE_NAME } from "../rules/guard-tables";

const WS = "/ws/made-up";
const RULE_DIR = path.join(WS, ".minsky", "rules");
const SKILL_DIR = path.join(WS, ".minsky", "skills");
const SETTINGS = path.join(WS, ".claude", "settings.json");
const COMPILE = "minsky compile";
/** What the row says of a hook that is not registered. */
const NOT_REGISTERED = "nothing here does this";
/** What the row says when every hook was compared and none is missing. */
const ALL_CLEAR = "No missing Claude Code hook";
/** What the row says of a guard table it could not read whole. */
const NOT_READ_WHOLE = "could not be read whole";
const CLAUDE_RULES_DIR = path.join(WS, ".claude/rules");
const CLAUDE_SKILLS_DIR = path.join(WS, ".claude/skills");

/** A rule with a guard that runs through a dispatcher, and the hooks behind the rule. */
const foundRule = getEnforcedRules().find((rule) =>
  getChecksForRule(rule).some((c) => c.type === "claude-code-hook" && c.dispatcherGuard)
);
if (!foundRule)
  throw new Error("the rule-to-check list has no guard that runs through a dispatcher");
const RULE = foundRule;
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

/** What the project records and what the compile runs there; the defaults are a Claude Code project. */
interface Project {
  /** The recorded harness; null for a project that records none, with a caller that names none. */
  harness?: "claude-code" | "codex" | null;
  targets?: string[];
  stale?: string[];
  gatedOut?: CompileCheckSummary["gatedOut"];
}

async function doctor(
  files: Record<string, string | Error>,
  folders: string[] = [RULE_DIR],
  { harness = "claude-code", targets = ["claude-rules"], stale = [], gatedOut = [] }: Project = {}
) {
  const deps: ProjectDoctorDeps = {
    // A standalone CLI still needs the recorded project's Codex output.
    resolveCallerHarness: () => (harness === "claude-code" ? harness : "standalone"),
    readOriginUrl: () => null,
    compileCheck: async (workspacePath) => {
      if (workspacePath !== WS) throw new Error("Unexpected workspace");
      return {
        targets: targets.map((target) => ({ target, stale: stale.includes(target) })),
        gatedOut,
      };
    },
    appCoverage: async () => [],
    tokenRepoAccess: async (repo) => ({ state: "push" as const, repo }),
    hookInstallDir: "/state/made-up/hooks",
    ruleCorpus: async () => [],
    listDir: () => (path.join(RULE_DIR, RULE, "rule.ts") in files ? [RULE] : [`${RULE}.mdc`]),
    pathExists: (p) => folders.includes(p) || p in files,
    readTextFile: (p) => {
      const found = files[p];
      if (found instanceof Error) throw found;
      if (found === undefined) throw Object.assign(new Error("none"), { code: "ENOENT" });
      return found;
    },
  };
  const rows = await runProjectDoctorChecks(
    {
      workspacePath: WS,
      config: harness === null ? {} : { workspace: { harness, harnessSource: "flag" } },
    },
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
    expect(rules.message).toContain(NOT_READ_WHOLE);
    expect(rules.message).toContain(RULE);
    expect(rules.message).toContain(COMPILE);
    expect(rules.suggestion).toBe(COMPILE);
    // Not the wrong answer the missing file used to give: "the hook is not registered".
    expect(rules.message).not.toContain(NOT_REGISTERED);
    expect(rules.message).not.toContain("Lint, git or CI checks");
    // Nor the all-clear: with the table unread, "no hook is missing" is not known.
    expect(rules.message).not.toContain(ALL_CLEAR);
  });

  test("a list the table spreads in comes from a file that is not there: the same warning, naming that file", async () => {
    const family = path.posix.join(path.posix.dirname(TABLE), "made-up-guards.ts");
    const { rules } = await doctor({
      ...projectFiles(),
      [path.join(WS, ...TABLE.split("/"))]:
        `import { MADE_UP_GUARDS } from "./made-up-guards";\n` +
        `export const ${DISPATCHER_TABLE_NAME} = [\n  ...MADE_UP_GUARDS,\n];\n`,
    });
    expect(rules.status).toBe("warning");
    expect(rules.message).toContain(family);
    expect(rules.message).toContain(NOT_READ_WHOLE);
    expect(rules.message).not.toContain(NOT_REGISTERED);
    expect(rules.message).not.toContain(ALL_CLEAR);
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
    expect(rules.message).not.toContain(NOT_READ_WHOLE);
    expect(rules.message).not.toContain(NOT_REGISTERED);
    expect(rules.message).toContain(ALL_CLEAR);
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

describe("compiled outputs for a project that records Codex", () => {
  const OUTPUT = "AGENTS.md";
  const TARGET = "agents.md";
  const SKILLS = "codex-skills";
  const CURSOR = "cursor-rules-ts";
  const AGENTS = path.join(WS, OUTPUT);
  const CONFIG = path.join(WS, ".minsky/config.yaml");
  const GENERATED = `${MONOLITHIC_GENERATED_BANNER}\n# Project instructions\n`;
  const FOREIGN = [{ target: TARGET, kind: "foreign" }];
  const PROJECT = { harness: "codex" as const, targets: [TARGET] };
  const UNCHECKED = { ...PROJECT, targets: [] };
  const RULES_AND_SKILLS = [
    RULE_DIR,
    SKILL_DIR,
    path.join(WS, ".cursor/rules"),
    path.join(WS, ".agents/skills"),
  ];
  const managedFiles = () => ({ ...projectFiles(), [AGENTS]: GENERATED });

  test("recognizes a TypeScript-only rule without executing it for a skills-only project", async () => {
    const { compiled } = await doctor(
      {
        [path.join(RULE_DIR, RULE, "rule.ts")]: 'throw new Error("must not run")',
        [CONFIG]: "compile:\n  targets: [codex-skills]\n",
      },
      RULES_AND_SKILLS,
      { harness: PROJECT.harness, targets: [SKILLS] }
    );
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("missing");
    expect(compiled.message).toContain("excludes");
  });

  test("skills and Cursor rules cannot stand in for the missing Codex rules", async () => {
    const { compiled } = await doctor(projectFiles(), RULES_AND_SKILLS, {
      harness: PROJECT.harness,
      targets: [SKILLS, CURSOR],
      gatedOut: [{ target: TARGET, kind: "harness" }],
    });
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("missing");
    expect(compiled.suggestion).toContain(`${COMPILE} --target ${TARGET}`);
  });

  test("no selected targets cannot imply that the project's rules are in sync", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR], UNCHECKED);
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("missing");
    expect(compiled.message).not.toContain("in sync");
  });

  test.each([false, true])("a missing file is reported even with stale=%s", async (stale) => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR], {
      ...PROJECT,
      stale: stale ? [TARGET] : [],
    });
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(`${OUTPUT} is missing`);
    expect(compiled.suggestion).toContain(COMPILE);
  });

  test("the compiler cannot manage an existing project file without its banner", async () => {
    const { compiled } = await doctor(
      { ...projectFiles(), [AGENTS]: "# Our instructions" },
      [RULE_DIR],
      { ...UNCHECKED, gatedOut: FOREIGN }
    );
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("project-owned");
    expect(compiled.suggestion).toContain("Keep");
    expect(compiled.suggestion).not.toMatch(/--overwrite|--force|remove|delete/i);
  });

  test("a failed ownership read does not call the file absent or project-owned", async () => {
    const { compiled } = await doctor(
      { ...projectFiles(), [AGENTS]: new Error("read refused") },
      [RULE_DIR],
      { ...UNCHECKED, gatedOut: FOREIGN }
    );
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("could not be read");
    expect(compiled.message).not.toMatch(/project-owned|missing/);
    expect(compiled.suggestion).not.toContain(COMPILE);
  });

  test.each(["missing", "managed", "project-owned"])(
    "an explicit exclusion explains the choice without bypassing it (%s)",
    async (owner) => {
      const files = projectFiles();
      files[CONFIG] = `compile:\n  targets: [${SKILLS}, ${CURSOR}]\n`;
      if (owner !== "missing") files[AGENTS] = owner === "managed" ? GENERATED : "# Our rules";

      const { compiled } = await doctor(files, RULES_AND_SKILLS, {
        harness: PROJECT.harness,
        targets: [SKILLS, CURSOR],
      });
      expect(compiled.status).toBe("warning");
      expect(compiled.message).toContain("compile.targets");
      expect(compiled.message).toContain(OUTPUT);
      expect(compiled.message).toContain("excludes");
      expect(compiled.message).toContain(owner === "managed" ? "not checked" : owner);
      expect(compiled.suggestion).not.toContain("--target");
    }
  );

  test("an unreadable target list cannot authorize an explicit compile", async () => {
    const files = { ...projectFiles(), [CONFIG]: new Error("read refused") };
    const { compiled } = await doctor(files, [RULE_DIR], UNCHECKED);
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.suggestion).not.toContain("--target");
  });

  test("a stale managed file and any other stale targets remain errors", async () => {
    const targets = [TARGET, SKILLS];
    const { compiled } = await doctor(managedFiles(), RULES_AND_SKILLS, {
      ...PROJECT,
      targets,
      stale: targets,
    });
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(`${OUTPUT} is stale`);
    expect(compiled.message).toContain(SKILLS);
    expect(compiled.suggestion).toContain(COMPILE);
  });

  test("a managed file unselected by compile has not been checked for freshness", async () => {
    const { compiled } = await doctor(managedFiles(), [RULE_DIR], UNCHECKED);
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(OUTPUT);
    expect(compiled.message).toContain("not checked");
    expect(compiled.message).not.toContain("in sync");
  });

  test("a protected project file does not downgrade errors in other selected targets", async () => {
    const { compiled } = await doctor(
      { ...projectFiles(), [AGENTS]: "# Project instructions" },
      RULES_AND_SKILLS,
      { harness: PROJECT.harness, targets: [SKILLS], stale: [SKILLS], gatedOut: FOREIGN }
    );
    expect(compiled.status).toBe("error");
    expect(compiled.message).toContain(SKILLS);
    expect(compiled.message).toContain("project-owned");
    expect(compiled.suggestion).not.toMatch(/--overwrite|--force/);
  });

  test("a managed file checked as current passes", async () => {
    const { compiled } = await doctor(managedFiles(), [RULE_DIR], PROJECT);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toContain(TARGET);
  });

  test("a skills-only project with no rule sources needs no rule output", async () => {
    const { compiled } = await doctor({}, [SKILL_DIR], { ...PROJECT, targets: [SKILLS] });
    expect(compiled.status).toBe("pass");
  });
});

describe("compiled outputs: a folder the compile writes is absent", () => {
  const IN_SYNC = 'Compiled outputs for harness "claude-code" are in sync (claude-rules).';
  const RULES_ABSENT = ".claude/rules (target claude-rules, from .minsky/rules)";
  const SKILLS_ABSENT = ".claude/skills (target claude-skills, from .minsky/skills)";
  const BOTH = ["claude-rules", "claude-skills"];

  test("rule sources there, the rules folder absent: says so with the command", async () => {
    const { compiled } = await doctor(projectFiles());
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(RULES_ABSENT);
    expect(compiled.message).toContain(COMPILE);
    expect(compiled.suggestion).toContain(COMPILE);
  });

  test("no harness recorded and none named by the caller: the same warning", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR], { harness: null });
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(RULES_ABSENT);
    expect(compiled.suggestion).toContain(COMPILE);
  });

  test("each absent folder is named, with the target that writes it", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, SKILL_DIR], { targets: BOTH });
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(RULES_ABSENT);
    expect(compiled.message).toContain(SKILLS_ABSENT);
  });

  test("one folder there and one absent: the absent one alone is named", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, SKILL_DIR, CLAUDE_RULES_DIR], {
      targets: BOTH,
    });
    expect(compiled.status).toBe("warning");
    expect(compiled.message).toContain(SKILLS_ABSENT);
    expect(compiled.message).not.toContain(RULES_ABSENT);
  });

  test("a folder whose target the compile does not run here is not expected", async () => {
    // Skill sources and no claude-skills target: the compile would not write .claude/skills.
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, SKILL_DIR, CLAUDE_RULES_DIR]);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toBe(IN_SYNC);
  });

  test("no skill sources: the skills folder is not expected, though its target runs", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, CLAUDE_RULES_DIR], {
      targets: BOTH,
    });
    expect(compiled.status).toBe("pass");
  });

  test("every expected folder is there: passes with the message it had", async () => {
    const { compiled } = await doctor(projectFiles(), [RULE_DIR, CLAUDE_RULES_DIR]);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toBe(IN_SYNC);
    expect(compiled.message).not.toContain(CLAUDE_SKILLS_DIR);
  });

  test("no sources to compile: nothing is missing, so it passes", async () => {
    const { compiled } = await doctor({ [SETTINGS]: settings() }, []);
    expect(compiled.status).toBe("pass");
    expect(compiled.message).toBe(IN_SYNC);
  });
});
