import { describe, expect, test } from "bun:test";
import type { PlantedFault } from "./planted-faults.list";
import {
  checkRun,
  gateSelection,
  confirmedFailures,
  resumeResults,
  needsFull,
  compareWith,
  judge,
  judgeWithEveryTest,
  rateOf,
  readTable,
  tableOf,
  verdictOf,
  type Result,
  type Scratch,
  type Selected,
} from "./planted-faults";

const NEAR = "src/price.test.ts";
const FAR = "src/order.test.ts";
const FOLDERS = "tests/architecture/folders.test.ts";
const HOOK = ".minsky/hooks/guard.test.ts";
const DEPLOY = "deploy/minikube/address.test.ts";

test("the offline comparison uses the full main list when the push gate cannot build the graph", () => {
  const result = gateSelection(
    [NEAR, FAR],
    [NEAR],
    {
      plan: { base: null, reason: "unreadable source" },
      folderTests: [],
    },
    (a, b) => a.localeCompare(b)
  );
  expect(result.tests).toEqual([NEAR, FAR]);
  expect(result.everything).toEqual(["unreadable source"]);
});

const fault = (id: string): PlantedFault => ({
  id,
  kind: "script",
  folder: "src",
  name: `${id}.ts`,
  find: "a",
  replace: "b",
  effect: "a price is wrong",
  source: "made up",
});
const PRICE = fault("price");
const TAX = fault("tax");

interface Fixture {
  quick?: Partial<Selected>;
  gate?: Partial<Selected>;
  /** The tests that name the changed file. */
  naming?: string[];
  /** For each fault the tests that it makes fail. */
  fails?: Record<string, string[]>;
  /** Tests that fail without any fault too. */
  broken?: string[];
  /** Tests that fail the first time they run, and never again. */
  random?: string[];
  outOfDate?: boolean;
}

/** A repository of a few tests, of which the caller says what makes each of them fail. */
function repository(fixture: Fixture) {
  const { quick, gate, naming = [], fails = {}, broken = [], random = [] } = fixture;
  const selected = (one: Partial<Selected> = {}): Selected => {
    const tests = one.tests ?? [];
    return { tests, likely: one.likely ?? tests, everything: one.everything ?? [] };
  };
  let planted: readonly PlantedFault[] = [];
  const failedOnce = new Set<string>();
  const runs: string[][] = [];
  const scratch: Scratch = {
    plant: async (faults) => {
      planted = faults;
      return !fixture.outOfDate;
    },
    restore: async () => {
      planted = [];
    },
    select: async () => ({ quick: selected(quick), gate: selected(gate) }),
    naming: () => naming,
    allTests: () => [NEAR, FAR, FOLDERS, HOOK, DEPLOY],
    run: async (tests) => {
      runs.push([...tests]);
      return tests.filter((one) => {
        const now = random.includes(one) && !failedOnce.has(one);
        if (now) failedOnce.add(one);
        return now || broken.includes(one) || planted.some(({ id }) => fails[id]?.includes(one));
      });
    },
  };
  return { scratch, runs, plantedNow: () => planted };
}

const verdicts = (result: Result) => [verdictOf(result, "quick"), verdictOf(result, "gate")];

describe("one fault", () => {
  test("a selected test that fails has caught it", async () => {
    const { scratch, plantedNow } = repository({
      quick: { tests: [NEAR, FOLDERS] },
      gate: { tests: [NEAR] },
      fails: { price: [NEAR] },
    });
    const result = await judge(PRICE, scratch);
    expect(verdicts(result)).toEqual(["caught", "caught"]);
    expect(result.caught).toEqual({ quick: NEAR, gate: NEAR });
    expect(plantedNow()).toEqual([]);
  });

  test("a failing test that was not selected is a fault of the selection", async () => {
    const { scratch } = repository({
      quick: { tests: [NEAR] },
      gate: { tests: [NEAR] },
      naming: [FAR],
      fails: { price: [FAR] },
    });
    const result = await judge(PRICE, scratch);
    expect(verdicts(result)).toEqual(["selection fault", "selection fault"]);
    expect(result.elsewhere).toBe(FAR);
  });

  test("a fault that no test finds is a gap, once every test has run", async () => {
    const { scratch } = repository({ quick: { tests: [NEAR] }, naming: [FAR] });
    const result = await judge(PRICE, scratch);
    expect(verdicts(result)).toEqual(["not determined", "not determined"]);
    const [after] = await judgeWithEveryTest([PRICE], [result], scratch);
    expect(after && verdicts(after)).toEqual(["no test fails", "no test fails"]);
  });

  test("each check is judged by its own selection", async () => {
    const { scratch } = repository({
      quick: { tests: [NEAR] },
      gate: { tests: [FAR] },
      fails: { price: [NEAR] },
    });
    expect(verdicts(await judge(PRICE, scratch))).toEqual(["caught", "selection fault"]);
  });

  test("a suite that a check never runs is no fault of its selection", async () => {
    const hook = repository({ quick: { tests: [HOOK] }, fails: { price: [HOOK] } });
    expect(verdicts(await judge(PRICE, hook.scratch))).toEqual(["caught", "suite not run"]);
    const deploy = repository({ naming: [DEPLOY], fails: { price: [DEPLOY] } });
    expect(verdicts(await judge(PRICE, deploy.scratch))).toEqual([
      "suite not run",
      "suite not run",
    ]);
  });

  test("beside a failing test of such a suite, one that the check could have run is found", async () => {
    const { scratch } = repository({
      quick: { tests: [HOOK] },
      naming: [DEPLOY, FAR],
      fails: { price: [HOOK, FAR] },
    });
    expect(verdicts(await judge(PRICE, scratch))).toEqual(["caught", "selection fault"]);
  });

  test("a test that fails at random or without the fault has caught nothing", async () => {
    const { scratch } = repository({
      quick: { tests: [NEAR, FAR] },
      gate: { tests: [NEAR, FAR] },
      broken: [NEAR],
      random: [FAR],
    });
    expect(verdicts(await judge(PRICE, scratch))).toEqual(["not determined", "not determined"]);
  });

  test("nothing runs any more after both checks have a failing test", async () => {
    const others = Array.from({ length: 50 }, (_, at) => `src/other-${at}.test.ts`);
    const { scratch, runs } = repository({
      quick: { tests: [...others, NEAR] },
      gate: { tests: [NEAR, ...others] },
      naming: [NEAR],
      fails: { price: [NEAR] },
    });
    await judge(PRICE, scratch);
    // The first tests, the failing one alone, and the same without the fault.
    expect(runs.map((one) => one.length)).toEqual([40, 1, 1]);
  });

  test("a fault whose text is gone from the repository is out of date", async () => {
    const { scratch, runs } = repository({ outOfDate: true });
    expect(verdicts(await judge(PRICE, scratch))).toEqual(["out of date", "out of date"]);
    expect(runs).toEqual([]);
  });
});

describe("every test, one fault at a time", () => {
  test("a selected test outside the likely set is still tried", async () => {
    const { scratch } = repository({
      quick: { tests: [NEAR, FAR], likely: [NEAR] },
      fails: { price: [FAR] },
    });
    expect((await judge(PRICE, scratch)).caught.quick).toBe(FAR);
  });

  test("a quick catch in hooks cannot hide a gate miss elsewhere", async () => {
    const { scratch } = repository({
      quick: { tests: [HOOK] },
      fails: { price: [HOOK, FAR] },
    });
    const before = await judge(PRICE, scratch);
    expect(needsFull(before)).toBe(true);
    const [after] = await judgeWithEveryTest([PRICE], [before], scratch);
    expect(after && verdicts(after)).toEqual(["caught", "selection fault"]);
  });

  test("two faults that mask each other are both detected", async () => {
    const { scratch, plantedNow } = repository({ fails: { price: [FAR], tax: [NEAR] } });
    const run = scratch.run;
    scratch.run = async (tests) => (plantedNow().length > 1 ? [] : run(tests));
    const before = [await judge(PRICE, scratch), await judge(TAX, scratch)];
    const results = await judgeWithEveryTest([PRICE, TAX], before, scratch);
    expect(results.map((result) => result.elsewhere)).toEqual([FAR, NEAR]);
  });

  test("a failing test counts for the fault that makes it fail alone", async () => {
    const { scratch } = repository({ fails: { tax: [FAR] }, broken: [FOLDERS] });
    const before = [await judge(PRICE, scratch), await judge(TAX, scratch)];
    const [price, tax] = await judgeWithEveryTest([PRICE, TAX], before, scratch);
    expect(price && verdicts(price)).toEqual(["no test fails", "no test fails"]);
    expect(tax && verdicts(tax)).toEqual(["selection fault", "selection fault"]);
  });

  test("a gap is not claimed while a test beside the file fails without any fault", async () => {
    const { scratch } = repository({ naming: [FAR], broken: [FAR, DEPLOY] });
    const [after] = await judgeWithEveryTest([PRICE], [await judge(PRICE, scratch)], scratch);
    expect(after && verdicts(after)).toEqual(["not determined", "not determined"]);
    expect(after?.blind).toEqual([FAR]);
  });

  test("a change that nobody can notice is no gap", async () => {
    const { scratch } = repository({});
    const result = await judge({ ...PRICE, harmless: "no caller can reach it" }, scratch);
    expect(verdicts(result)).toEqual(["no fault", "no fault"]);
  });

  test("a check that runs every test has caught what is found so", async () => {
    const everything = { tests: [NEAR, FAR], likely: [NEAR], everything: ["a workflow changed"] };
    const { scratch } = repository({ quick: everything, fails: { price: [FAR] } });
    const [after] = await judgeWithEveryTest([PRICE], [await judge(PRICE, scratch)], scratch);
    expect(after && verdicts(after)).toEqual(["caught", "selection fault"]);
  });
});

describe("the table", () => {
  const caught: Result = {
    id: "price",
    selections: {
      quick: { tests: [NEAR], likely: [NEAR], everything: [] },
      gate: { tests: [NEAR, FAR], likely: [NEAR, FAR], everything: [] },
    },
    caught: { quick: NEAR, gate: NEAR },
    seconds: 3,
  };
  const missed: Result = { ...caught, id: "tax", caught: {}, elsewhere: HOOK };

  test("can be read again, also after it was formatted", () => {
    const text = tableOf([PRICE, TAX], [caught, missed]);
    const known = readTable(text.replaceAll(" | ", "     |  "));
    expect([...known]).toEqual([
      ["price", { quick: "caught", gate: "caught" }],
      ["tax", { quick: "selection fault", gate: "suite not run" }],
    ]);
  });

  test("a later run is compared by its verdicts, not by its counts", () => {
    const before = readTable(tableOf([PRICE], [caught]));
    const quick = { tests: [NEAR, FAR, HOOK], likely: [], everything: [] };
    const more: Result = { ...caught, selections: { ...caught.selections, quick } };
    expect(compareWith(before, [more])).toEqual([]);
    expect(compareWith(before, [{ ...missed, id: "price" }, missed])).toEqual([
      "price, quick: caught -> selection fault",
      "price, gate: caught -> suite not run",
      "tax: new",
    ]);
  });

  test("names the repair behind a fault only when asked to", () => {
    const undone: PlantedFault = { ...PRICE, source: "undone: PR #1" };
    expect(tableOf([undone], [caught])).not.toContain("PR #1");
    expect(tableOf([undone], [caught], true)).toContain("undone: PR #1");
  });

  test("the rate counts the faults that some test finds", () => {
    const gap: Result = { ...missed, id: "gap", elsewhere: undefined, everyTestRan: true };
    expect(rateOf([caught, missed, gap])).toEqual([
      "quick: caught 1 of 2 that some test finds; 1 of 2 without those in suites it never runs",
      "gate: caught 1 of 2 that some test finds; 1 of 1 without those in suites it never runs",
    ]);
  });
});

describe("run safeguards", () => {
  test("a missing result cannot establish a catch or a passing suite", () => {
    const details = [{ id: "no end", text: "missing report" }];
    expect(() => confirmedFailures([{ check: "tests", file: FAR, details }])).toThrow(FAR);
  });

  test("a saved measurement belongs to one source snapshot", () => {
    const data = { snapshot: "abc", results: [] };
    expect(resumeResults(data, "abc")).toEqual([]);
    expect(() => resumeResults(data, "def")).toThrow("snapshot");
  });

  test("publishing requires a full run", () => {
    expect(() => checkRun({ resume: false, write: true }, false, false)).toThrow("--full");
  });

  test("refuses to overwrite an earlier measurement without resuming it", () => {
    expect(() => checkRun({ resume: false, write: false }, true, false)).toThrow("--resume");
    expect(() => checkRun({ resume: true, write: false }, true, false)).not.toThrow();
  });

  test("a partial measurement cannot replace the full table", () => {
    expect(() => checkRun({ resume: false, write: true }, false, true)).toThrow("--only");
    expect(() => checkRun({ resume: false, write: true, full: true }, false, false)).not.toThrow();
  });
});
