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

const behaviorText = (kind: string = "eslint"): string =>
  [
    "---",
    `name: ${NAME}`,
    "description: Keeps tests running.",
    "metadata:",
    "  minsky:",
    "    guidance:",
    `      - { kind: rule, name: sample, file: ${RULE_FILE}, quote: "${QUOTE}" }`,
    "    checks:",
    `      - { kind: ${kind}, entry: sample, file: ${CHECK_FILE}, run: bun run lint }`,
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
