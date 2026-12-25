/**
 * What `minsky behaviors list` and `status` print and which exit code they give,
 * on project files held in memory.
 */
import { describe, expect, test } from "bun:test";
import {
  BEHAVIORS_SOURCE_DIR,
  BEHAVIOR_FILE_NAME,
  type BehaviorFiles,
} from "@minsky/domain/rules/behaviors";
import { ENFORCEMENT_MAPPINGS } from "@minsky/domain/rules/enforcement-mapping";
import type { EnforcementMechanism } from "@minsky/domain/rules/enforcement-types";
import { DISPATCHER_TABLE_FILE, DISPATCHER_TABLE_NAME } from "@minsky/domain/rules/guard-tables";
import { posix } from "path";
import { behaviorsReport } from "./report";

const ROOT = "/work/project";
const NAME = "keep-tests-on";
const SOURCE_FILE = `${BEHAVIORS_SOURCE_DIR}/${NAME}/${BEHAVIOR_FILE_NAME}`;
const RULE_FILE = ".minsky/rules/sample.mdc";
const CHECK_FILE = "eslint-rules/sample.js";
const TEST_FILE = "eslint-rules/sample.test.js";
const QUOTE = "Never switch a test off to get a green run.";
const LIST = "list";
const STATUS = "status";

/** An entry of the rule-to-check list with a guard that runs through a dispatcher, and that guard. */
const dispatched = (c: EnforcementMechanism): boolean =>
  c.type === "claude-code-hook" && !!c.dispatcherGuard;
const GUARD_MAPPING = ENFORCEMENT_MAPPINGS.find((m) => m.mechanisms.some(dispatched));
const GUARD_RULE = GUARD_MAPPING?.id ?? "";
const GUARD = GUARD_MAPPING?.mechanisms.find(dispatched);
const GUARD_NAME = GUARD?.type === "claude-code-hook" ? (GUARD.dispatcherGuard ?? "") : "";
const GUARD_SCRIPT = GUARD?.configPath ?? "";
const GUARD_EVENTS = ((GUARD?.name ?? "").split(/[[:]/)[0] ?? "").split("/");
const GUARD_TABLE = posix.join(posix.dirname(GUARD_SCRIPT), DISPATCHER_TABLE_FILE);

const behaviorText = (kind: string = "eslint", entry: string = "sample"): string =>
  [
    "---",
    `name: ${NAME}`,
    "description: Keeps tests running.",
    "metadata:",
    "  minsky:",
    "    guidance:",
    `      - { kind: rule, name: sample, file: ${RULE_FILE}, quote: "${QUOTE}" }`,
    "    checks:",
    `      - { kind: ${kind}, entry: ${entry}, file: ${CHECK_FILE}, run: bun run lint }`,
    `    tests: [${TEST_FILE}]`,
    "---",
    "",
    "# Keep tests on",
    "",
  ].join("\n");

/** Project files by relative path. A folder exists when a file lies below it. */
function memory(entries: Record<string, string>): BehaviorFiles {
  return {
    read: (path) => entries[path] ?? null,
    listFolders: (dir) => [
      ...new Set(
        Object.keys(entries)
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1).split("/"))
          .filter((parts) => parts.length > 1)
          .map((parts) => parts[0] ?? "")
      ),
    ],
  };
}

const project = (over: Record<string, string> = {}): BehaviorFiles =>
  memory({
    [SOURCE_FILE]: behaviorText(),
    [RULE_FILE]: `${QUOTE}\n`,
    [CHECK_FILE]: "export default {};\n",
    [TEST_FILE]: 'import "./sample.js";\n',
    ...over,
  });

describe("behaviorsReport", () => {
  test("list prints the behaviors and succeeds", () => {
    const report = behaviorsReport(LIST, ROOT, project(), false);
    expect(report).toMatchObject({ exitCode: 0, isError: false });
    expect(report.text).toContain(SOURCE_FILE);
  });

  test("status succeeds when every part is found", () => {
    const report = behaviorsReport(STATUS, ROOT, project(), false);
    expect(report).toMatchObject({ exitCode: 0, isError: false });
    expect(report.text).toContain(`${NAME}: guidance found, check found, tests found`);
  });

  test("status prints its report and fails when a part is not found", () => {
    const report = behaviorsReport(STATUS, ROOT, project({ [RULE_FILE]: "Reworded.\n" }), false);
    expect(report).toMatchObject({ exitCode: 1, isError: false });
    expect(report.text).toContain(`${NAME}: guidance NOT FOUND, check found, tests found`);
  });

  describe("a guard whose dispatcher is registered", () => {
    const guarded = (over: Record<string, string> = {}): BehaviorFiles =>
      project({
        [SOURCE_FILE]: behaviorText("dispatched-guard", GUARD_RULE),
        ".claude/settings.json": JSON.stringify({
          hooks: Object.fromEntries(
            GUARD_EVENTS.map((event) => [
              event,
              [{ hooks: [{ type: "command", command: `$DIR/${GUARD_SCRIPT}` }] }],
            ])
          ),
        }),
        ...over,
      });

    test("status fails, says the table was not found and names the file and the command", () => {
      const report = behaviorsReport(STATUS, ROOT, guarded(), false);
      // Exit 1 and no error flag: the report is printed, as for a part that is not found.
      expect(report).toMatchObject({ exitCode: 1, isError: false });
      expect(report.text).toContain("claude: table not found");
      expect(report.text).toContain(GUARD_TABLE);
      expect(report.text).toContain("minsky compile");
      const status: unknown = JSON.parse(behaviorsReport(STATUS, ROOT, guarded(), true).text);
      expect(status).toMatchObject([{ checks: [{ claude: "table not found" }] }]);
    });

    test("status succeeds once the table is there and names the guard", () => {
      const entries = GUARD_EVENTS.map(
        (event) => `  {\n    name: "${GUARD_NAME}",\n    event: "${event}",\n  },`
      );
      const table = `export const ${DISPATCHER_TABLE_NAME} = [\n${entries.join("\n")}\n];\n`;
      const report = behaviorsReport(STATUS, ROOT, guarded({ [GUARD_TABLE]: table }), false);
      expect(report).toMatchObject({ exitCode: 0, isError: false });
      expect(report.text).toContain("claude: registered");
      expect(report.text).not.toContain("table not found");
    });
  });

  test("prints JSON when asked", () => {
    const listed: unknown = JSON.parse(behaviorsReport(LIST, ROOT, project(), true).text);
    expect(listed).toMatchObject([{ name: NAME, location: SOURCE_FILE }]);
    const status: unknown = JSON.parse(behaviorsReport(STATUS, ROOT, project(), true).text);
    expect(status).toMatchObject([{ name: NAME, tests: [{ file: TEST_FILE, found: true }] }]);
  });

  for (const kind of [LIST, STATUS] as const) {
    test(`${kind} fails and names the folder it looked in when there is no behavior file`, () => {
      const report = behaviorsReport(kind, ROOT, memory({ "README.md": "x" }), false);
      expect(report).toMatchObject({ exitCode: 1, isError: true });
      expect(report.text).toContain(`${ROOT}/${BEHAVIORS_SOURCE_DIR}`);
    });

    test(`${kind} fails and names the file when a behavior file cannot be loaded`, () => {
      const broken = project({ [SOURCE_FILE]: behaviorText("git-hook") });
      const report = behaviorsReport(kind, ROOT, broken, false);
      expect(report).toMatchObject({ exitCode: 1, isError: true });
      expect(report.text).toContain(SOURCE_FILE);
      expect(report.text).toContain("git-hook");
    });
  }
});
