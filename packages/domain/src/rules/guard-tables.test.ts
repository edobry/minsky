/**
 * Two places a check can be registered without being a command of its own in a
 * client's settings: the table of a guard dispatcher, and the pre-commit
 * pipeline. Every file here is made up and held in memory.
 */
import { describe, expect, test } from "bun:test";
import type { EnforcementMechanism } from "./enforcement-types";
import { dispatcherTable, pipelineSteps, type ReadProjectFile } from "./guard-tables";
import { checkStatus, hookRegistration, isPipelineStep } from "./rule-bundles";

const HOOKS_DIR = ".claude/hooks";
const DISPATCHER = `${HOOKS_DIR}/dispatch-pretooluse.ts`;
const TABLE = `${HOOKS_DIR}/registry.ts`;
const FAMILY = `${HOOKS_DIR}/registry-sample-guards.ts`;
const PIPELINE = "src/hooks/pre-commit.ts";
const PRE_TOOL_USE = "PreToolUse";
const IN_FAMILY = "sample-family-guard";
const INLINE = "sample-inline-guard";
const NOT_SPREAD = "sample-guard-outside-the-table";
const ABSENT = "sample-guard-nobody-wrote";
const STEP = "sample-step-check";

const registration = (name: string, event: string): string =>
  [
    "  {",
    `    name: "${name}",`,
    "    effects: [enforcementEffect()],",
    `    event: "${event}",`,
    '    matcher: "Bash",',
    "    canary: {",
    '      input: { tool_name: "Bash" },',
    "    },",
    "  },",
  ].join("\n");

const TABLE_TEXT = [
  'import { SAMPLE_GUARDS, OTHER_GUARDS } from "./registry-sample-guards";',
  "",
  "export const GUARD_REGISTRY: GuardRegistration[] = [",
  "  // PreToolUse families.",
  "  ...SAMPLE_GUARDS,",
  "  // ...OTHER_GUARDS, is not spread: this line is a comment.",
  registration(INLINE, "Stop"),
  "];",
  "",
].join("\n");

const FAMILY_TEXT = [
  "export const SAMPLE_GUARDS: readonly GuardRegistration[] = [",
  registration(IN_FAMILY, PRE_TOOL_USE),
  "];",
  "",
  "export const OTHER_GUARDS: readonly GuardRegistration[] = [",
  registration(NOT_SPREAD, PRE_TOOL_USE),
  "];",
  "",
].join("\n");

const PIPELINE_TEXT = [
  "export class PreCommitHook {",
  "  async run() {",
  '    const first = await this.instrumented("sample-first-check", () => this.first());',
  "    const second = await this.instrumented(",
  `      "${STEP}",`,
  "      () => runSampleStep(this.projectRoot)",
  "    );",
  "  }",
  "}",
  "",
].join("\n");

const reader =
  (files: Record<string, string>): ReadProjectFile =>
  (path) =>
    files[path] ?? null;

const project = (over: Record<string, string | null> = {}): ReadProjectFile => {
  const files: Record<string, string> = {
    [TABLE]: TABLE_TEXT,
    [FAMILY]: FAMILY_TEXT,
    [PIPELINE]: PIPELINE_TEXT,
  };
  for (const [path, text] of Object.entries(over)) {
    if (text === null) delete files[path];
    else files[path] = text;
  }
  return reader(files);
};

/** Settings that run the dispatcher on one event. */
const settingsOn = (event: string, script = "dispatch-pretooluse.ts"): unknown[] => [
  { hooks: { [event]: [{ hooks: [{ command: `$DIR/.claude/hooks/${script}` }] }] } },
];

const guard = (name: string): EnforcementMechanism => ({
  type: "claude-code-hook",
  name: `PreToolUse[Bash]: ${name} (a guard of dispatch-pretooluse.ts)`,
  description: "Refuses a sample command.",
  configPath: DISPATCHER,
  dispatcherGuard: name,
  portability: "harness-trapped",
});

const step = (name: string): EnforcementMechanism => ({
  type: "git-hook",
  name: `pre-commit: ${name}`,
  description: "Refuses a sample commit.",
  configPath: PIPELINE,
  pipelineStep: name,
  portability: "portable",
});

describe("a dispatcher's table, read from the file beside its script", () => {
  test("names the guards written in it and those of each family it spreads", () => {
    expect(dispatcherTable(project(), HOOKS_DIR)).toEqual([
      { name: IN_FAMILY, event: PRE_TOOL_USE },
      { name: INLINE, event: "Stop" },
    ]);
  });

  test("leaves out a guard that is written down but not spread into the table", () => {
    const names = dispatcherTable(project(), HOOKS_DIR)?.map((entry) => entry.name);
    expect(names).not.toContain(NOT_SPREAD);
  });

  test("finds the event wherever it stands in the registration", () => {
    const eventFirst = [
      "export const GUARD_REGISTRY: GuardRegistration[] = [",
      "  {",
      '    event: "PreToolUse",',
      '    matcher: "Bash",',
      `    name: "${INLINE}",`,
      "  },",
      "];",
    ].join("\n");
    expect(dispatcherTable(project({ [TABLE]: eventFirst }), HOOKS_DIR)).toEqual([
      { name: INLINE, event: PRE_TOOL_USE },
    ]);
  });

  test("is null where there is no table file, and empty where the file holds no table", () => {
    expect(dispatcherTable(project({ [TABLE]: null }), HOOKS_DIR)).toBeNull();
    expect(dispatcherTable(project({ [TABLE]: "export const OTHER = [];\n" }), HOOKS_DIR)).toEqual(
      []
    );
  });

  test("reads the table of the folder it is given", () => {
    const codex = reader({ ".codex/hooks/registry.ts": TABLE_TEXT });
    expect(dispatcherTable(codex, ".codex/hooks")).toEqual([{ name: INLINE, event: "Stop" }]);
  });
});

describe("a guard that runs through a dispatcher", () => {
  test("is registered when the dispatcher is a command and its table names the guard", () => {
    expect(hookRegistration(guard(IN_FAMILY), settingsOn(PRE_TOOL_USE), project())).toBe(
      "registered"
    );
  });

  test("is not registered when the table does not name it", () => {
    const settings = settingsOn(PRE_TOOL_USE);
    expect(hookRegistration(guard(ABSENT), settings, project())).toBe("not registered");
    expect(hookRegistration(guard(NOT_SPREAD), settings, project())).toBe("not registered");
  });

  test("says the table was not found when its file is not there", () => {
    // Updating test expectation (mt#6337): this was "not registered". The table is a generated
    // file, and a checkout that has not been compiled has none, so its absence is no longer
    // read as "the table leaves this guard out".
    const settings = settingsOn(PRE_TOOL_USE);
    expect(hookRegistration(guard(IN_FAMILY), settings, project({ [TABLE]: null }))).toBe(
      "table not found"
    );
  });

  test("is not registered when the table names it for another event", () => {
    // The table holds this guard on Stop; the list records it for PreToolUse.
    expect(hookRegistration(guard(INLINE), settingsOn(PRE_TOOL_USE), project())).toBe(
      "not registered"
    );
  });

  test("is not registered when the dispatcher is not a command in the settings", () => {
    expect(hookRegistration(guard(IN_FAMILY), [{}], project())).toBe("not registered");
    expect(hookRegistration(guard(IN_FAMILY), settingsOn("Stop"), project())).toBe(
      "not registered"
    );
    expect(
      hookRegistration(guard(IN_FAMILY), settingsOn(PRE_TOOL_USE, "other.ts"), project())
    ).toBe("not registered");
  });

  test("is not read, never not registered, when no reader for the table is given", () => {
    expect(hookRegistration(guard(IN_FAMILY), settingsOn(PRE_TOOL_USE))).toBe("not read");
    expect(hookRegistration(guard(ABSENT), settingsOn(PRE_TOOL_USE))).toBe("not read");
  });

  test("reads the table of another client's hook folder when told to", () => {
    const codex = reader({ ".codex/hooks/registry.ts": TABLE_TEXT, [FAMILY]: FAMILY_TEXT });
    const settings = settingsOn(PRE_TOOL_USE);
    // The family file lies in the other folder, so this table holds only the inline guard.
    expect(hookRegistration(guard(IN_FAMILY), settings, codex, ".codex/hooks")).toBe(
      "not registered"
    );
  });
});

describe("the status of a guard that runs through a dispatcher", () => {
  const settings = { claudeSettings: settingsOn(PRE_TOOL_USE) };

  test("is active when registered, and partial when the list names a gap", () => {
    const readFile = project();
    expect(checkStatus(guard(IN_FAMILY), "claude", { ...settings, readFile }).state).toBe("active");
    const withGap = { ...guard(IN_FAMILY), notCovered: "sees only one tool" };
    expect(checkStatus(withGap, "claude", { ...settings, readFile })).toMatchObject({
      state: "partial",
      misses: ["sees only one tool"],
    });
  });

  test("is not installed when the table does not name the guard", () => {
    const readFile = project();
    expect(checkStatus(guard(ABSENT), "claude", { ...settings, readFile }).state).toBe(
      "not installed"
    );
  });

  test("is not checked when the table is not read: a working guard is never called missing", () => {
    expect(checkStatus(guard(IN_FAMILY), "claude", settings).state).toBe("not checked");
  });

  test("is not installed when the dispatcher itself is not registered", () => {
    expect(checkStatus(guard(IN_FAMILY), "claude", { claudeSettings: [{}] }).state).toBe(
      "not installed"
    );
  });
});

describe("a step of the pre-commit pipeline", () => {
  test("is read from the names the pipeline file gives its steps", () => {
    expect(pipelineSteps(project(), PIPELINE)).toEqual(["sample-first-check", STEP]);
    expect(pipelineSteps(project({ [PIPELINE]: null }), PIPELINE)).toBeNull();
  });

  test("is registered when the pipeline names it, and not when it does not", () => {
    expect(isPipelineStep(step(STEP), project())).toBe(true);
    expect(isPipelineStep(step("sample-step-nobody-wrote"), project())).toBe(false);
    expect(isPipelineStep(step(STEP), project({ [PIPELINE]: null }))).toBe(false);
  });

  test("is not registered for a git hook entry that names no step", () => {
    const whole: EnforcementMechanism = {
      type: "git-hook",
      name: "pre-commit: every step",
      description: "Runs the whole pipeline.",
      configPath: PIPELINE,
      portability: "portable",
    };
    expect(isPipelineStep(whole, project())).toBe(false);
  });

  test("stays not checked in the status that config doctor uses", () => {
    const status = checkStatus(step(STEP), "claude", { claudeSettings: [], readFile: project() });
    expect(status.state).toBe("not checked");
  });
});
