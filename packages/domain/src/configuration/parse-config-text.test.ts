import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { ConfigParseError, parseJsonText, parseYamlText } from "./parse-config-text";

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigParseError);
    expect((error as Error).cause).toBeUndefined();
    return (error as Error).message;
  }
  throw new Error("expected a parse error");
}

describe("parseJsonText", () => {
  test.each([
    ["", "EXPECTED_VALUE at line 1, column 1"],
    ["{a: 1}", "EXPECTED_PROPERTY_NAME at line 1, column 2"],
    ['{"a" 1}', "EXPECTED_COLON at line 1, column 6"],
    ['{"a": 1,}', "EXPECTED_PROPERTY_NAME at line 1, column 9"],
    ["[1,]", "EXPECTED_VALUE at line 1, column 4"],
    ['{"a": 01}', "EXPECTED_COMMA_OR_CLOSE at line 1, column 8"],
    ['{"a": "open', "INVALID_STRING at line 1, column 7"],
    ['{"a": "\\q"}', "INVALID_STRING at line 1, column 7"],
    ['{"a": [1, {"b": []}]} x', "TEXT_AFTER_VALUE at line 1, column 23"],
    ['{\n  "a": {},\n  "b": nope\n}', "EXPECTED_VALUE at line 3, column 8"],
  ])("reports %j", (content, expected) => {
    expect(messageOf(() => parseJsonText(content))).toContain(
      `JSON syntax error (${expected.replace(" at ", ") at ")}`
    );
  });

  test("returns what JSON.parse returns for valid text", () => {
    const text = '{"a": [1, -2.5e3, true, false, null, "\\u0041\\n"], "b": {}}';
    expect(parseJsonText(text)).toEqual(JSON.parse(text));
  });
});

describe("parseYamlText", () => {
  test.each([
    "a: 1\nb:\n  - c\n  - d: e\n",
    "base: &base\n  x: 1\nchild: *base\n",
    "",
    "# only a comment\n",
    "plain scalar",
  ])("returns what `parse` returns for %j", (text) => {
    expect(parseYamlText(text)).toEqual(parse(text));
  });

  test("reports a duplicate key by position", () => {
    expect(messageOf(() => parseYamlText("madeup: 1\nmadeup: 2\n"))).toBe(
      "YAML syntax error (DUPLICATE_KEY) at line 2, column 1"
    );
  });

  test("passes warnings on without their text", () => {
    const warnings: string[] = [];
    parseYamlText("a: !madeup value\n", { onWarning: (warning) => warnings.push(warning) });
    expect(warnings).toEqual(["YAML warning (TAG_RESOLVE_FAILED) at line 1, column 4"]);
  });
});
