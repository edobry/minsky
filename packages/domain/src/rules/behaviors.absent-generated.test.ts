/**
 * A behavior whose pointer names a generated file that is not there (mt#6337): the status names
 * the command that produces the file. Files are held in memory and made up.
 */
import { describe, test, expect } from "bun:test";
import {
  couldNotLook,
  howToGet,
  resolveBehavior,
  type Behavior,
  type BehaviorFiles,
} from "./behaviors";
import type { EnforcementMechanism } from "./enforcement-types";
import { DISPATCHER_TABLE_FILE, DISPATCHER_TABLE_NAME } from "./guard-tables";

const LOCATION = ".minsky/behaviors/made-up/BEHAVIOR.md";
const SKILL_FILE = ".claude/skills/made-up/SKILL.md";
const TEST_FILE = ".minsky/hooks/made-up.test.ts";
const COMPILE = "minsky compile";

const files = (held: Record<string, string>): BehaviorFiles => ({
  listFolders: () => [],
  read: (path) => held[path] ?? null,
});

const behavior = {
  name: "made-up",
  location: LOCATION,
  guidance: [{ kind: "skill", name: "made-up", file: SKILL_FILE }],
  checks: [],
  tests: [TEST_FILE],
} as unknown as Behavior;

describe("a pointer to a file that is not there", () => {
  test("a generated file: the detail names the command, then the repair", () => {
    const status = resolveBehavior(behavior, files({}));
    const skill = status.guidance[0];
    expect(skill?.found).toBe(false);
    expect(skill?.detail).toContain(`${SKILL_FILE} is not there.`);
    expect(skill?.detail).toContain("generated file");
    expect(skill?.detail).toContain(COMPILE);
    expect(skill?.detail).toContain(`Edit ${LOCATION}`);
  });

  test("a file written by hand: the detail it had, without a command", () => {
    const status = resolveBehavior(behavior, files({}));
    expect(status.tests[0]?.detail).toBe(
      `${TEST_FILE} is not there. Edit ${LOCATION} if the file has moved or the rule was reworded.`
    );
  });

  test("the file is there: found, as before", () => {
    const status = resolveBehavior(behavior, files({ [SKILL_FILE]: "text", [TEST_FILE]: "text" }));
    expect(status.guidance[0]).toEqual({
      label: "skill made-up",
      file: SKILL_FILE,
      found: true,
      detail: "The file is there.",
    });
    expect(status.tests[0]?.found).toBe(true);
  });
});

describe("a guard whose dispatcher table is not there", () => {
  const GUARD = "made-up-guard";
  const DISPATCHER = ".claude/hooks/made-up-dispatcher.ts";
  const TABLE = `.claude/hooks/${DISPATCHER_TABLE_FILE}`;
  const FAMILY = ".claude/hooks/made-up-family.ts";
  const TABLE_NOT_FOUND = "table not found";
  const dispatched: EnforcementMechanism = {
    type: "claude-code-hook",
    name: "PreToolUse[Edit]: made-up-dispatcher.ts",
    description: "Refuses a made-up edit.",
    configPath: DISPATCHER,
    dispatcherGuard: GUARD,
    portability: "harness-trapped",
  };
  const guarded = {
    ...behavior,
    checks: [{ kind: "dispatched-guard", entry: "made-up", file: DISPATCHER, run: "On an edit." }],
  } as unknown as Behavior;
  const settings = JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `$DIR/${DISPATCHER}` }] }] },
  });
  const entry = `  {\n    name: "${GUARD}",\n    event: "PreToolUse",\n  },`;
  const held = (more: Record<string, string>) =>
    files({ [DISPATCHER]: "text", ".claude/settings.json": settings, ...more });
  const resolve = (more: Record<string, string>) =>
    resolveBehavior(guarded, held(more), () => dispatched);

  test("no table file: the state says so and names the file and the command", () => {
    const status = resolve({});
    const check = status.checks[0];
    expect(check?.claude).toBe(TABLE_NOT_FOUND);
    expect(check?.notLooked).toContain(TABLE);
    expect(check?.notLooked).toContain(COMPILE);
    expect(couldNotLook(status)).toBe(true);
  });

  test("a list the table spreads in comes from a missing file: the same, naming that file", () => {
    const status = resolve({
      [TABLE]:
        `import { MADE_UP } from "./made-up-family";\n` +
        `export const ${DISPATCHER_TABLE_NAME} = [\n  ...MADE_UP,\n];\n`,
    });
    expect(status.checks[0]?.claude).toBe(TABLE_NOT_FOUND);
    expect(status.checks[0]?.notLooked).toContain(FAMILY);
    expect(couldNotLook(status)).toBe(true);
  });

  test("the table names the guard: registered, and nothing was left unlooked", () => {
    const status = resolve({
      [TABLE]: `export const ${DISPATCHER_TABLE_NAME} = [\n${entry}\n];\n`,
    });
    expect(status.checks[0]?.claude).toBe("registered");
    expect(status.checks[0]?.notLooked).toBeUndefined();
    expect(couldNotLook(status)).toBe(false);
  });

  test("the table is there and leaves the guard out: not registered, which is an answer", () => {
    const status = resolve({ [TABLE]: `export const ${DISPATCHER_TABLE_NAME} = [\n];\n` });
    expect(status.checks[0]?.claude).toBe("not registered");
    expect(status.checks[0]?.notLooked).toBeUndefined();
    expect(couldNotLook(status)).toBe(false);
  });
});

describe("howToGet", () => {
  test.each([
    "CLAUDE.md",
    "AGENTS.md",
    ".claude/rules/made-up.md",
    ".claude/hooks/made-up.ts",
    ".cursor/rules/made-up.mdc",
    ".agents/behaviors/made-up/BEHAVIOR.md",
    ".codex/hooks/made-up.ts",
    ".codex/hooks.json",
    ".codex/hooks.withheld.md",
    ".codex/agents/made-up.toml",
  ])("%s is generated", (file) => {
    expect(howToGet(file)).toContain(COMPILE);
  });

  test.each([
    ".minsky/rules/made-up.mdc",
    "src/made-up.ts",
    "docs/CLAUDE.md",
    ".codex/config.toml",
    ".claude/settings.json",
  ])("%s is not", (file) => {
    expect(howToGet(file)).toBe("");
  });
});
