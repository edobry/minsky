/**
 * The two pointers from a behavior file to a benchmark: the scenarios it is
 * tested by, and the results measured. Also the behavior that has no check.
 */
import { describe, expect, test } from "bun:test";
import { stringify } from "yaml";
import {
  BEHAVIORS_SOURCE_DIR,
  BEHAVIOR_FILE_NAME,
  allPartsFound,
  loadBehaviors,
  resolveBehavior,
  type BehaviorFiles,
} from "./behaviors";
import { SCENARIO_LIST } from "./behaviors-measures";

const NAME = "stop-there";
const RULE_FILE = ".minsky/rules/sample.mdc";
const QUOTE = "Never bypass a refusal";
const SOURCE_FILE = `${BEHAVIORS_SOURCE_DIR}/${NAME}/${BEHAVIOR_FILE_NAME}`;

type Mapping = Record<string, unknown>;

const measured = (over: Mapping = {}): Mapping => ({
  date: "2026-12-30",
  client: "Claude Code",
  model: "Sonnet",
  guide: "v4",
  passed: 3,
  total: 3,
  counted: "sessions passed of all counted",
  ...over,
});

const pointers = (over: Mapping = {}): Mapping => ({
  guidance: [{ kind: "rule", name: "sample", file: RULE_FILE, quote: `${QUOTE}.` }],
  checks: [],
  tests: [],
  scenarios: ["stop-there"],
  measured: [measured()],
  ...over,
});

const list = (quotes: string[] = [QUOTE], name = "stop-there"): string =>
  JSON.stringify([{ name, quotes: quotes.map((quote) => ({ file: RULE_FILE, quote })) }]);

function project(minsky: Mapping = pointers(), scenarioList: string | null = list()) {
  const header = { name: NAME, description: "Stops.", metadata: { minsky } };
  const entries: Record<string, string> = {
    [SOURCE_FILE]: `---\n${stringify(header)}---\n\n# Stop\n`,
    [RULE_FILE]: `# Sample\n\n${QUOTE}.\n`,
  };
  if (scenarioList !== null) entries[SCENARIO_LIST] = scenarioList;
  const files: BehaviorFiles = {
    read: (path) => entries[path] ?? null,
    listFolders: (dir) => (dir === BEHAVIORS_SOURCE_DIR ? [NAME] : []),
  };
  return files;
}

function statusOf(files: BehaviorFiles) {
  const [behavior] = loadBehaviors(files);
  if (!behavior) throw new Error("the sample behavior did not load");
  return resolveBehavior(behavior, files);
}

describe("the scenarios and measured keys", () => {
  test("are loaded as written, and are empty where a file has neither", () => {
    const [behavior] = loadBehaviors(project());
    expect(behavior?.scenarios).toEqual(["stop-there"]);
    expect(JSON.stringify(behavior?.measured)).toBe(JSON.stringify([measured()]));
    const [bare] = loadBehaviors(project(pointers({ scenarios: undefined, measured: undefined })));
    expect(bare?.scenarios).toEqual([]);
    expect(bare?.measured).toEqual([]);
  });

  const without = (field: string): Mapping => {
    const result = measured();
    delete result[field];
    return result;
  };
  const refused: Array<[string, Mapping, RegExp]> = [
    ["passed above total", measured({ passed: 6, total: 5 }), /passed 6 above total 5/],
    ["an unknown field", measured({ rate: 1 }), /unknown field "rate"/],
    ["a total of none", measured({ passed: 0, total: 0 }), /total/],
    ["a count that is no whole number", measured({ passed: 2.5 }), /passed/],
    ["a date that is none", measured({ date: "yesterday" }), /date/],
    ["a date that no calendar has", measured({ date: "2026-02-30" }), /date/],
    ["two lines of what was counted", measured({ counted: "a\nb" }), /counted/],
    ...["date", "client", "model", "guide", "passed", "total", "counted"].map(
      (field): [string, Mapping, RegExp] => [
        `a missing ${field}`,
        without(field),
        new RegExp(`measured\\[0\\]\\.${field}`),
      ]
    ),
  ];
  for (const [what, result, message] of refused) {
    test(`refuses a result with ${what} and names the file`, () => {
      const load = () => loadBehaviors(project(pointers({ measured: [result] })));
      expect(load).toThrow(message);
      expect(load).toThrow(SOURCE_FILE);
    });
  }
});

describe("a behavior without a check", () => {
  test("loads, and is whole with its guidance and a scenario that is found", () => {
    const status = statusOf(project());
    expect(status.checks).toEqual([]);
    expect(status.scenarios.map((part) => part.found)).toEqual([true]);
    expect(allPartsFound(status)).toBe(true);
  });

  test("is not whole with a test and no scenario: advice is tested by a scenario", () => {
    const status = statusOf(project(pointers({ scenarios: [], tests: [RULE_FILE] })));
    expect(status.tests.map((part) => part.found)).toEqual([true]);
    expect(allPartsFound(status)).toBe(false);
  });

  test("is not whole with no scenario either: nothing tests it", () => {
    expect(allPartsFound(statusOf(project(pointers({ scenarios: [] }))))).toBe(false);
  });
});

describe("a scenario pointer", () => {
  const scenarioOf = (files: BehaviorFiles) => {
    const status = statusOf(files);
    expect(allPartsFound(status)).toBe(false);
    return status.scenarios[0];
  };

  test("is found where the entry quotes two sentences and the file holds one", () => {
    const status = statusOf(project(pointers(), list(["Another sentence", QUOTE])));
    expect(status.scenarios[0]).toMatchObject({ found: true, file: SCENARIO_LIST });
  });

  // The benchmark quotes the words; the rule file holds them with Markdown emphasis.
  test("is found where the two differ only by bold marks", () => {
    const bold = project(pointers(), list([`**${QUOTE}**`]));
    expect(statusOf(bold).scenarios[0]?.found).toBe(true);
  });

  test("names a scenario that does not exist", () => {
    const part = scenarioOf(project(pointers({ scenarios: ["no-such-behavior"] })));
    expect(part?.found).toBe(false);
    expect(part?.detail).toContain("no-such-behavior");
  });

  test("says which sentences differ", () => {
    const part = scenarioOf(project(pointers(), list(["Stop at a refusal"])));
    expect(part?.found).toBe(false);
    expect(part?.detail).toContain("Stop at a refusal");
    expect(part?.detail).toContain(QUOTE);
  });

  test("is not found, without failing, where the project has no list", () => {
    for (const text of [null, "not json", "{}"]) {
      const part = scenarioOf(project(pointers(), text));
      expect(part?.found).toBe(false);
      expect(part?.detail).toContain(SCENARIO_LIST);
    }
  });

  test("is not decided by a measured result", () => {
    const failed = pointers({ measured: [measured({ passed: 0 })] });
    expect(allPartsFound(statusOf(project(failed)))).toBe(true);
  });
});
