// The findings about profile.py that evals/parity/LEDGER.md lists, one test each. What a test says
// Python does is read from the answers recorded from Python, not from the port. None is fixed here.
import { describe, expect, test } from "bun:test";
import { profileFrom, suiteFolder } from "../../../agent/profile";
import { recordedAnswer } from "../../harness/golden";
import { withTree } from "../../harness/tree";
import { pyJsonLoads } from "../../py/json-loads";
import { PyDict, PyError, type PyValue } from "../../py/values";
import { goodTask, NAMES_WITH_SPACE_AND_QUOTE, recordFor, treeOf, withRecord } from "./inputs";

/** The value Python returned; fails the test when it raised instead. */
function returned(name: string, args: PyValue[]): PyValue {
  const answer = recordedAnswer(name, args);
  if (!("returned" in answer)) throw new Error(`${name} raised ${answer.raised}`);
  return answer.returned;
}

describe("L-024: a file whose name has a space or a quote is not among the files of a patch", () => {
  test("of three files one is found, and nothing says so", () => {
    const found = returned("profile.patch_files", [NAMES_WITH_SPACE_AND_QUOTE]);
    expect(JSON.stringify(found)).toContain("src/a.ts");
    expect(JSON.stringify(found)).not.toContain("docs");
  });
});

describe("L-025: four fields of a preflight record are not compared with the toolchain", () => {
  const ELEMENT = goodTask("element-web");
  const other: [string, PyValue][] = [
    ["runner", "mocha"],
    ["language", "go"],
    ["control", ["a", "b", "c"]],
    ["hook_typecheck", false],
  ];
  for (const [name, value] of other) {
    test(`a record with another ${name} loads, and the profile has the record's`, () => {
      const args = withRecord(ELEMENT, recordFor(ELEMENT, [[name, value]]));
      const loaded = returned("profile.load", args);
      expect(loaded instanceof PyDict ? loaded.get(name) : null).toEqual(value);
    });
  }
});

describe("L-026: what the port refuses with an ordinary error", () => {
  function refusal(run: () => unknown): unknown {
    try {
      run();
    } catch (error) {
      return error instanceof PyError ? "a Python error" : error;
    }
    return "nothing";
  }

  test("a record whose field has another type", () => {
    const record = pyJsonLoads(recordFor(goodTask("element-web"), [["roots", 5n]]));
    if (!(record instanceof PyDict)) throw new Error("a record is a dict");
    expect(refusal(() => profileFrom(record))).toBeInstanceOf(Error);
  });

  test("the home folder of another user, and a link that leads to itself", () => {
    expect(refusal(() => suiteFolder("~somebody/suite"))).toBeInstanceOf(Error);
    withTree(treeOf(["link", ["link"]]), (folder) =>
      expect(refusal(() => suiteFolder(`${folder}/link`))).toBeInstanceOf(Error)
    );
  });
});
