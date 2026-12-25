/**
 * Behavior files whose check is a guard of a dispatcher or a step of the
 * pre-commit pipeline: what the loader takes, and when the status calls the
 * check registered. Every file and every list entry here is made up.
 */
import { describe, expect, test } from "bun:test";
import { stringify } from "yaml";
import {
  BEHAVIORS_SOURCE_DIR,
  BEHAVIOR_FILE_NAME,
  CLAUDE_SETTINGS,
  CODEX_HOOK_LIST,
  loadBehaviors,
  resolveBehavior,
  type BehaviorCheckStatus,
  type BehaviorFiles,
  type CheckPointer,
} from "./behaviors";
import type { EnforcementMechanism } from "./enforcement-types";

const NAME = "keep-keys-unprinted";
const RULE_FILE = ".minsky/rules/sample.mdc";
const QUOTE = "Never print a key.";
const GUARD = "sample-print-guard";
const GUARD_FILE = `.minsky/hooks/${GUARD}.ts`;
const STEP = "sample-doc-check";
const STEP_FILE = "src/hooks/sample-doc-detector.ts";
const TEST_FILE = `.minsky/hooks/${GUARD}.test.ts`;
const PIPELINE = "src/hooks/pre-commit.ts";
const CLAUDE_TABLE = ".claude/hooks/registry.ts";
const CODEX_TABLE = ".codex/hooks/registry.ts";
const GUARD_KIND = "dispatched-guard";
const STEP_KIND = "pre-commit-step";
const NOT_REGISTERED = "not registered";
const TABLE_NOT_FOUND = "table not found";

type Mapping = Record<string, unknown>;

const GUARD_IN_LIST: EnforcementMechanism = {
  type: "claude-code-hook",
  name: `PreToolUse[Bash]: ${GUARD} (a guard of dispatch-pretooluse.ts)`,
  description: "Refuses a command that prints a sample key.",
  configPath: ".claude/hooks/dispatch-pretooluse.ts",
  dispatcherGuard: GUARD,
  portability: "harness-trapped",
};
const STEP_IN_LIST: EnforcementMechanism = {
  type: "git-hook",
  name: `pre-commit: ${STEP}`,
  description: "Refuses a commit that adds a sample line.",
  configPath: PIPELINE,
  pipelineStep: STEP,
  portability: "portable",
};

/** The made-up rule-to-check list: one entry per form, found only under its own kind. */
const inList = (entry: string, kind: CheckPointer["kind"]): EnforcementMechanism | undefined => {
  if (entry === GUARD && kind === GUARD_KIND) return GUARD_IN_LIST;
  if (entry === STEP && kind === STEP_KIND) return STEP_IN_LIST;
  return undefined;
};

const tableNaming = (...guards: string[]): string =>
  [
    "export const GUARD_REGISTRY: GuardRegistration[] = [",
    ...guards.flatMap((name) => [
      "  {",
      `    name: "${name}",`,
      '    event: "PreToolUse",',
      "  },",
    ]),
    "];",
    "",
  ].join("\n");

const dispatcherIn = (folder: string): string =>
  JSON.stringify({
    hooks: {
      PreToolUse: [{ hooks: [{ command: `$DIR/${folder}/hooks/dispatch-pretooluse.ts` }] }],
    },
  });

const pipelineNaming = (...steps: string[]): string =>
  steps.map((name) => `await this.instrumented("${name}", () => run());`).join("\n");

const pointer = (kind: string, entry: string, file: string): Mapping => ({
  kind,
  entry,
  file,
  run: "How it is run, in plain words.",
});

const behaviorText = (checks: Mapping[]): string =>
  `---\n${stringify({
    name: NAME,
    description: "Keeps keys out of what a command prints.",
    metadata: {
      minsky: {
        guidance: [{ kind: "rule", name: "sample", file: RULE_FILE, quote: QUOTE }],
        checks,
        tests: [TEST_FILE],
        coverage: "partial: sees one command; does not see the rest.",
      },
    },
  })}---\n\n# Keep keys unprinted\n\nFor a reviewer.\n`;

function memory(files: Record<string, string>): BehaviorFiles {
  return {
    listFolders(dir) {
      const prefix = `${dir}/`;
      const names = Object.keys(files)
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length).split("/")[0] ?? "");
      return [...new Set(names)];
    },
    read: (path) => files[path] ?? null,
  };
}

function project(checks: Mapping[], over: Record<string, string | null> = {}): BehaviorFiles {
  const files: Record<string, string> = {
    [`${BEHAVIORS_SOURCE_DIR}/${NAME}/${BEHAVIOR_FILE_NAME}`]: behaviorText(checks),
    [RULE_FILE]: `${QUOTE}\n`,
    [GUARD_FILE]: "export function run() {}\n",
    [STEP_FILE]: "export function runSampleDocCheck() {}\n",
    [TEST_FILE]: "// tests\n",
    [CLAUDE_SETTINGS]: dispatcherIn(".claude"),
    [CLAUDE_TABLE]: tableNaming(GUARD),
    [PIPELINE]: pipelineNaming("sample-first-check", STEP),
  };
  for (const [path, text] of Object.entries(over)) {
    if (text === null) delete files[path];
    else files[path] = text;
  }
  return memory(files);
}

function checkOf(files: BehaviorFiles): BehaviorCheckStatus {
  const [behavior] = loadBehaviors(files);
  if (!behavior) throw new Error("the made-up behavior file did not load");
  const [check] = resolveBehavior(behavior, files, inList).checks;
  if (!check) throw new Error("the made-up behavior has no check");
  return check;
}

const guardPointer = (entry: string = GUARD) => pointer(GUARD_KIND, entry, GUARD_FILE);
const stepPointer = (entry: string = STEP) => pointer(STEP_KIND, entry, STEP_FILE);

describe("the loader", () => {
  test("takes a guard of a dispatcher and a step of the pre-commit pipeline as checks", () => {
    const [behavior] = loadBehaviors(project([guardPointer(), stepPointer()]));
    expect(behavior?.checks.map((check) => check.kind)).toEqual([GUARD_KIND, STEP_KIND]);
  });

  test("refuses a field that neither form knows, naming the file", () => {
    for (const check of [guardPointer(), stepPointer()]) {
      const load = () => loadBehaviors(project([{ ...check, guard: "written-by-hand" }]));
      expect(load).toThrow(
        /keep-keys-unprinted\/BEHAVIOR\.md: checks\[0\] has the unknown field "guard"/
      );
    }
  });
});

describe("a guard that runs through a dispatcher", () => {
  test("is registered for Claude when the dispatcher is a command and its table names the guard", () => {
    expect(checkOf(project([guardPointer()]))).toMatchObject({
      label: `${GUARD_KIND} ${GUARD}`,
      found: true,
      claude: "registered",
      preCommit: null,
    });
  });

  test("is not registered when the table does not name the guard", () => {
    const other = { [CLAUDE_TABLE]: tableNaming("some-other-guard") };
    expect(checkOf(project([guardPointer()], other)).claude).toBe(NOT_REGISTERED);
  });

  test("says the table was not found, with the file and the command, when the table is not there", () => {
    // Updating test expectation (mt#6337): this was "not registered". The table is a generated
    // file; without it nothing was compared, and the status says so instead of answering.
    const check = checkOf(project([guardPointer()], { [CLAUDE_TABLE]: null }));
    expect(check.claude).toBe(TABLE_NOT_FOUND);
    expect(check.notLooked).toContain(CLAUDE_TABLE);
    expect(check.notLooked).toContain("minsky compile");
  });

  test("is not registered when the dispatcher is not a command in the settings", () => {
    expect(checkOf(project([guardPointer()], { [CLAUDE_SETTINGS]: "{}" })).claude).toBe(
      NOT_REGISTERED
    );
  });

  test("is not registered when the rule-to-check list has no such guard entry", () => {
    expect(checkOf(project([guardPointer("not-in-the-list")])).claude).toBe(NOT_REGISTERED);
    // An entry of another form under this id does not count.
    expect(checkOf(project([guardPointer(STEP)])).claude).toBe(NOT_REGISTERED);
  });

  test("is listed for Codex only when its hook list holds the dispatcher and its own table names the guard", () => {
    const check = [guardPointer()];
    expect(checkOf(project(check)).codex).toBe("not listed");
    // The dispatcher is listed, but Codex's hook folder has no table.
    // Updating test expectation (mt#6337): this was "not listed". With the dispatcher listed and
    // its table missing, whether the table names the guard was not compared.
    const listed = { [CODEX_HOOK_LIST]: dispatcherIn(".codex") };
    const unread = checkOf(project(check, listed));
    expect(unread.codex).toBe(TABLE_NOT_FOUND);
    expect(unread.notLooked).toContain(CODEX_TABLE);
    expect(checkOf(project(check, { ...listed, [CODEX_TABLE]: tableNaming(GUARD) })).codex).toBe(
      "listed"
    );
    // The table names the guard, but the hook list does not hold the dispatcher.
    expect(checkOf(project(check, { [CODEX_TABLE]: tableNaming(GUARD) })).codex).toBe("not listed");
  });
});

describe("a step of the pre-commit pipeline", () => {
  test("is registered when the pipeline names the step, and says nothing for Claude", () => {
    expect(checkOf(project([stepPointer()]))).toMatchObject({
      label: `${STEP_KIND} ${STEP}`,
      found: true,
      claude: null,
      codex: "not listed",
      preCommit: "registered",
    });
  });

  test("is not registered when the pipeline does not name the step", () => {
    const other = { [PIPELINE]: pipelineNaming("sample-first-check") };
    expect(checkOf(project([stepPointer()], other)).preCommit).toBe(NOT_REGISTERED);
    expect(checkOf(project([stepPointer()], { [PIPELINE]: null })).preCommit).toBe(NOT_REGISTERED);
  });

  test("is not registered when the rule-to-check list has no such step entry", () => {
    expect(checkOf(project([stepPointer("not-in-the-list")])).preCommit).toBe(NOT_REGISTERED);
    expect(checkOf(project([stepPointer(GUARD)])).preCommit).toBe(NOT_REGISTERED);
  });
});
