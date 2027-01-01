/**
 * Behavior files held in memory: the loader, the pointer resolution and the open
 * format's structural checks.
 *
 * The twelve structural checks are the list under "Structural validity" in the
 * format's specification, read at commit 1866cffb530c93412719b7d3e243612a11bedf97:
 * https://github.com/braintrustdata/agentbehavior/blob/1866cffb530c93412719b7d3e243612a11bedf97/docs/specification.mdx
 */
import { describe, expect, test } from "bun:test";
import { stringify } from "yaml";
import {
  BEHAVIORS_EXPORT_DIR,
  BEHAVIORS_SOURCE_DIR,
  BEHAVIOR_FILE_NAME,
  CLAUDE_SETTINGS,
  CODEX_HOOK_LIST,
  STRUCTURAL_CHECKS,
  allPartsFound,
  behaviorExportFiles,
  loadBehaviors,
  resolveBehavior,
  structuralProblems,
  type BehaviorFiles,
} from "./behaviors";
import type { EnforcementMechanism } from "./enforcement-types";

const NAME = "keep-tests-on";
const RULE_FILE = ".minsky/rules/sample.mdc";
const CHECK_FILE = ".minsky/hooks/sample-guard.ts";
const TEST_FILE = ".minsky/hooks/sample-guard.test.ts";
const QUOTE = "Never switch a test off to get a green run.";
const DESCRIPTION = "Keeps tests running.";
const COVERAGE = "partial: sees file tools only.";
const SOURCE_FILE = `${BEHAVIORS_SOURCE_DIR}/${NAME}/${BEHAVIOR_FILE_NAME}`;
const HOOK_COMMAND = '"$(dirname "$(git rev-parse)")/.codex/hooks/sample-guard.ts"';

type Mapping = Record<string, unknown>;

const ENTRY = "sample-guard";
const HOOK_IN_SETTINGS = "$DIR/.claude/hooks/sample-guard.ts";
const NOT_REGISTERED = "not registered";

/** The sample hook as the rule-to-check list would record it. */
const SAMPLE_HOOK: EnforcementMechanism = {
  type: "claude-code-hook",
  name: "PreToolUse[Edit]: sample-guard.ts",
  description: "Refuses a sample edit.",
  configPath: ".claude/hooks/sample-guard.ts",
  portability: "harness-trapped",
};
const hookOf = (entry: string) => (entry === ENTRY ? SAMPLE_HOOK : undefined);

const rulePointer = (): Mapping => ({
  kind: "rule",
  name: "sample",
  file: RULE_FILE,
  quote: QUOTE,
});
const hookPointer = (): Mapping => ({
  kind: "claude-hook",
  entry: ENTRY,
  file: CHECK_FILE,
  run: "Claude Code hook before an edit.",
});

const pointers = (over: Mapping = {}): Mapping => ({
  guidance: [rulePointer()],
  checks: [hookPointer()],
  tests: [TEST_FILE],
  coverage: COVERAGE,
  ...over,
});

const fileText = (frontmatter: Mapping): string =>
  `---\n${stringify(frontmatter)}---\n\n# Keep tests on\n\nWhat it is, in a reviewer's words.\n`;

const behaviorText = (minsky: unknown = pointers(), name: string = NAME): string =>
  fileText({ name, description: DESCRIPTION, metadata: { minsky } });

/** Project files by relative path. A folder exists when a file lies below it. */
function memory(entries: Record<string, string>): BehaviorFiles {
  const paths = Object.keys(entries);
  return {
    read: (path) => entries[path] ?? null,
    listFolders: (dir) => [
      ...new Set(
        paths
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1).split("/"))
          .filter((parts) => parts.length > 1)
          .map((parts) => parts[0] ?? "")
      ),
    ],
  };
}

/** A project where every pointer of the sample behavior resolves. `null` removes a file. */
function project(over: Record<string, string | null> = {}, minsky: unknown = pointers()) {
  const entries: Record<string, string> = {
    [SOURCE_FILE]: behaviorText(minsky),
    [RULE_FILE]: `# Sample\n\nSome words first. ${QUOTE} And some after.\n`,
    [CHECK_FILE]: "export {};\n",
    [TEST_FILE]: 'import "./sample-guard";\n',
    [CLAUDE_SETTINGS]: JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ command: HOOK_IN_SETTINGS }] }] },
    }),
    [CODEX_HOOK_LIST]: JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: HOOK_COMMAND }] }] },
    }),
  };
  for (const [path, content] of Object.entries(over)) {
    if (content === null) delete entries[path];
    else entries[path] = content;
  }
  return memory(entries);
}

function statusOf(files: BehaviorFiles) {
  const [behavior] = loadBehaviors(files);
  if (!behavior) throw new Error("the sample behavior did not load");
  return resolveBehavior(behavior, files, hookOf);
}

describe("loadBehaviors", () => {
  test("returns the open format's fields and the typed pointers", () => {
    const [behavior, ...rest] = loadBehaviors(project());
    expect(rest).toEqual([]);
    expect(behavior).toMatchObject({
      name: NAME,
      description: DESCRIPTION,
      location: SOURCE_FILE,
      guidance: [{ kind: "rule", name: "sample", file: RULE_FILE, quote: QUOTE }],
      checks: [{ kind: "claude-hook", entry: ENTRY, file: CHECK_FILE }],
      tests: [TEST_FILE],
      coverage: COVERAGE,
    });
    expect(behavior?.body).toContain("# Keep tests on");
  });

  test("returns nothing where the project has no behaviors folder", () => {
    expect(loadBehaviors(memory({ "README.md": "x" }))).toEqual([]);
  });

  test("keeps the file kinds of a lint check and a skill link", () => {
    const minsky = pointers({
      guidance: [
        rulePointer(),
        { kind: "skill", name: "testing-guide", file: ".minsky/skills/testing-guide/SKILL.md" },
      ],
      checks: [
        {
          kind: "eslint",
          entry: "no-skipped-tests",
          file: "eslint-rules/no-skipped-tests.js",
          run: "bun run lint",
          fileKinds: ["test-ts"],
        },
      ],
    });
    const [behavior] = loadBehaviors(project({}, minsky));
    expect(behavior?.guidance[1]).toEqual({
      kind: "skill",
      name: "testing-guide",
      file: ".minsky/skills/testing-guide/SKILL.md",
    });
    expect(behavior?.checks[0]).toMatchObject({ kind: "eslint", fileKinds: ["test-ts"] });
  });

  test("ignores frontmatter fields and metadata keys that are not its own", () => {
    const text = fileText({
      name: NAME,
      description: DESCRIPTION,
      audience: "reviewers",
      metadata: { "other-client": { anything: true }, minsky: pointers() },
    });
    expect(loadBehaviors(project({ [SOURCE_FILE]: text }))).toHaveLength(1);
  });

  const refused: Array<[string, unknown, string]> = [
    [
      "an unknown guidance kind",
      pointers({ guidance: [{ ...rulePointer(), kind: "memo" }] }),
      "memo",
    ],
    [
      "an unknown check kind",
      pointers({ checks: [{ ...hookPointer(), kind: "git-hook" }] }),
      "git-hook",
    ],
    // Was `scenarios`, which is a known key now.
    ["an unknown key beside the pointers", pointers({ runs: ["a.json"] }), "runs"],
    [
      "an unknown field in a pointer",
      pointers({ checks: [{ ...hookPointer(), severity: 1 }] }),
      "severity",
    ],
    [
      "a rule pointer without its sentence",
      pointers({ guidance: [{ ...rulePointer(), quote: "" }] }),
      "quote",
    ],
    [
      "an unknown file kind",
      pointers({ checks: [{ ...hookPointer(), kind: "eslint", fileKinds: ["css"] }] }),
      "css",
    ],
    [
      "file kinds on a hook",
      pointers({ checks: [{ ...hookPointer(), fileKinds: ["ts"] }] }),
      "fileKinds",
    ],
    ["a coverage text of several lines", pointers({ coverage: "partial:\nmore" }), "coverage"],
    ["no pointers at all", undefined, "metadata.minsky"],
  ];

  for (const [what, minsky, word] of refused) {
    test(`refuses ${what} and names the file`, () => {
      const text = fileText({
        name: NAME,
        description: DESCRIPTION,
        ...(minsky === undefined ? {} : { metadata: { minsky } }),
      });
      const load = () => loadBehaviors(project({ [SOURCE_FILE]: text }));
      expect(load).toThrow(SOURCE_FILE);
      expect(load).toThrow(word);
    });
  }

  test("refuses a folder without the file, and a name that is not the folder's", () => {
    const empty = project({
      [SOURCE_FILE]: null,
      [`${BEHAVIORS_SOURCE_DIR}/${NAME}/notes.md`]: "x",
    });
    expect(() => loadBehaviors(empty)).toThrow(BEHAVIOR_FILE_NAME);
    const renamed = project({ [SOURCE_FILE]: behaviorText(pointers(), "another-name") });
    expect(() => loadBehaviors(renamed)).toThrow("name-folder");
  });
});

describe("resolveBehavior", () => {
  test("finds all three parts when every pointer resolves", () => {
    const status = statusOf(project());
    expect(status.guidance.map((part) => part.found)).toEqual([true]);
    expect(status.checks.map((part) => part.found)).toEqual([true]);
    expect(status.tests.map((part) => part.found)).toEqual([true]);
    expect(allPartsFound(status)).toBe(true);
    expect(status.coverage).toBe(COVERAGE);
  });

  test("finds a sentence that is wrapped over two lines in the rule", () => {
    const wrapped = QUOTE.replace(" off to", "\n   off  to");
    const status = statusOf(project({ [RULE_FILE]: `Intro.\n${wrapped}\n` }));
    expect(status.guidance[0]?.found).toBe(true);
  });

  const broken: Array<[string, Record<string, string | null>, "guidance" | "checks" | "tests"]> = [
    ["the rule file is gone", { [RULE_FILE]: null }, "guidance"],
    ["the rule no longer holds the sentence", { [RULE_FILE]: "Reworded text.\n" }, "guidance"],
    ["the rule holds the sentence twice", { [RULE_FILE]: `${QUOTE}\n\n${QUOTE}\n` }, "guidance"],
    ["the check file is gone", { [CHECK_FILE]: null }, "checks"],
    ["the test file is gone", { [TEST_FILE]: null }, "tests"],
  ];

  for (const [what, over, part] of broken) {
    test(`reports the ${part} as not found when ${what}`, () => {
      const status = statusOf(project(over));
      expect(status[part][0]?.found).toBe(false);
      expect(allPartsFound(status)).toBe(false);
      // The text of a failure names the behavior file to edit.
      expect(status[part][0]?.detail).toContain(SOURCE_FILE);
    });
  }

  test("says for Codex only whether the generated hook list names the hook", () => {
    expect(statusOf(project()).checks[0]?.codex).toBe("listed");
    const other = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ command: "x/other.ts" }] }] },
    });
    expect(statusOf(project({ [CODEX_HOOK_LIST]: other })).checks[0]?.codex).toBe("not listed");
    expect(statusOf(project({ [CODEX_HOOK_LIST]: null })).checks[0]?.codex).toBe("not listed");
    expect(statusOf(project({ [CODEX_HOOK_LIST]: "not json" })).checks[0]?.codex).toBe(
      "not listed"
    );
  });

  test("counts a hook only on the event the list records for it", () => {
    const onEvent = (event: string, extra: Mapping = {}) =>
      JSON.stringify({
        ...extra,
        hooks: { [event]: [{ hooks: [{ command: HOOK_IN_SETTINGS }] }] },
      });
    const claudeOf = (settings: string) =>
      statusOf(project({ [CLAUDE_SETTINGS]: settings })).checks[0]?.claude;
    expect(claudeOf(onEvent("PreToolUse"))).toBe("registered");
    expect(claudeOf(onEvent("Stop"))).toBe(NOT_REGISTERED);
    // Hooks switched off in the settings register nothing.
    expect(claudeOf(onEvent("PreToolUse", { disableAllHooks: true }))).toBe(NOT_REGISTERED);
  });

  test("reports a hook that the rule-to-check list does not know as not registered", () => {
    const unknown = pointers({ checks: [{ ...hookPointer(), entry: "not-in-the-list" }] });
    const status = statusOf(project({}, unknown));
    expect(status.checks[0]).toMatchObject({ claude: NOT_REGISTERED, codex: "not listed" });
  });

  test("says for Claude whether the settings name the hook, and nothing for a lint check", () => {
    expect(statusOf(project()).checks[0]?.claude).toBe("registered");
    expect(statusOf(project({ [CLAUDE_SETTINGS]: "{}" })).checks[0]?.claude).toBe(NOT_REGISTERED);
    const lint = pointers({
      checks: [{ kind: "eslint", entry: "e", file: CHECK_FILE, run: "bun run lint" }],
    });
    const status = statusOf(project({}, lint));
    expect(status.checks[0]?.claude).toBeNull();
    expect(status.checks[0]?.codex).toBe("not listed");
  });
});

describe("the open format's structural checks", () => {
  const dir = `${BEHAVIORS_EXPORT_DIR}/${NAME}`;
  const at = (text: string, folder: string = NAME) =>
    memory({ [`${BEHAVIORS_EXPORT_DIR}/${folder}/${BEHAVIOR_FILE_NAME}`]: text });
  const long = "a".repeat(65);

  const failing: Record<string, () => string[]> = {
    location: () =>
      structuralProblems(
        memory({ [SOURCE_FILE]: behaviorText() }),
        `${BEHAVIORS_SOURCE_DIR}/${NAME}`
      ),
    file: () => structuralProblems(memory({ [`${dir}/notes.md`]: "x" }), dir),
    frontmatter: () => structuralProblems(at("# No header\n"), dir),
    mapping: () => structuralProblems(at("---\n- one\n- two\n---\n\nText.\n"), dir),
    "name-present": () => structuralProblems(at(fileText({ description: "d" })), dir),
    "name-length": () =>
      structuralProblems(
        at(fileText({ name: long, description: "d" }), long),
        `${BEHAVIORS_EXPORT_DIR}/${long}`
      ),
    "name-characters": () =>
      structuralProblems(
        at(fileText({ name: "Keep_Tests", description: "d" }), "Keep_Tests"),
        `${BEHAVIORS_EXPORT_DIR}/Keep_Tests`
      ),
    "name-edges": () =>
      structuralProblems(
        at(fileText({ name: "-keep", description: "d" }), "-keep"),
        `${BEHAVIORS_EXPORT_DIR}/-keep`
      ),
    "name-folder": () => structuralProblems(at(fileText({ name: "other", description: "d" })), dir),
    "description-present": () =>
      structuralProblems(at(fileText({ name: NAME, description: "" })), dir),
    "description-length": () =>
      structuralProblems(at(fileText({ name: NAME, description: "d".repeat(1025) })), dir),
    metadata: () =>
      structuralProblems(at(fileText({ name: NAME, description: "d", metadata: "text" })), dir),
  };

  test("are the twelve of the specification, each with a failing case here", () => {
    expect(STRUCTURAL_CHECKS).toHaveLength(12);
    const ids: string[] = STRUCTURAL_CHECKS.map((check) => check.id);
    expect(ids).toEqual(Object.keys(failing));
  });

  for (const [id, problems] of Object.entries(failing)) {
    test(`"${id}" fails alone on a file that breaks only it`, () => {
      expect(problems()).toEqual([id]);
    });
  }

  test("all pass on an exported copy, which is the source text under the format's folder", () => {
    const [behavior] = loadBehaviors(project());
    const exported = behaviorExportFiles(behavior ? [behavior] : []);
    expect(exported.map((file) => file.path)).toEqual([`${dir}/${BEHAVIOR_FILE_NAME}`]);
    const files = memory(Object.fromEntries(exported.map((file) => [file.path, file.content])));
    expect(structuralProblems(files, dir)).toEqual([]);
    expect(loadBehaviors(files, BEHAVIORS_EXPORT_DIR)).toHaveLength(1);
  });

  test("accept limits exactly: 64 characters of name and 1024 of description", () => {
    const name = "a".repeat(64);
    const files = at(fileText({ name, description: "d".repeat(1024) }), name);
    expect(structuralProblems(files, `${BEHAVIORS_EXPORT_DIR}/${name}`)).toEqual([]);
  });
});
