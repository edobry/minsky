// Every class is compared over all 1,114,112 code points, so there is nothing to generate: the
// inputs are the names of the classes. Python's ranges are recorded and compared in CI, where
// the classes depend on the Unicode version of the running Bun.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parity } from "../harness/suite";
import { PyPattern } from "./regex";
import { PY_PRINTABLE, PY_SPACE } from "./unicode";
import type { PyValue } from "./values";

const LAST = 0x10ffff;
const IGNORE_CASE = "re.I ";
const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];
const NAMES = [
  ...[String.raw`\d`, String.raw`\w`, String.raw`\s`, "strip", "isprintable"],
  ...LETTERS.map((letter) => IGNORE_CASE + letter),
];

type Test = (char: string) => boolean;

function ranges(accepts: Test): PyValue {
  const found: PyValue[] = [];
  let first = -1;
  for (let code = 0; code <= LAST + 1; code += 1) {
    const member = code <= LAST && accepts(String.fromCodePoint(code));
    if (member && first < 0) first = code;
    if (!member && first >= 0) {
      found.push([BigInt(first), BigInt(code - 1)]);
      first = -1;
    }
  }
  return found;
}

function classOf(name: string): Test {
  if (name === "strip" || name === "isprintable") {
    const expression = new RegExp(name === "strip" ? PY_SPACE : PY_PRINTABLE, "v");
    return (char) => expression.test(char);
  }
  const ignoreCase = name.startsWith(IGNORE_CASE);
  const pattern = new PyPattern(ignoreCase ? name.slice(IGNORE_CASE.length) : name, { ignoreCase });
  return (char) => pattern.match(char) !== null;
}

/** Each class is read once: a scan of every code point takes some hundredths of a second. */
const scanned = new Map<string, PyValue>();

function port([name]: PyValue[]): PyValue {
  const key = String(name);
  const known = scanned.get(key) ?? ranges(classOf(key));
  scanned.set(key, known);
  return known;
}

/** JavaScript's own reading of the names it has one for, and the port for the others. */
function own(expressions: Record<string, RegExp>) {
  return (values: PyValue[]): PyValue => {
    const expression = expressions[String(values[0])];
    return expression ? ranges((char) => expression.test(char)) : port(values);
  };
}

parity({
  name: "unicode.classes",
  target: { module: "parity.text_expressions", fn: "character_ranges" },
  source: "parity/text_expressions.py",
  port,
  inputs: fc.constantFrom(...NAMES).map((name): PyValue[] => [name]),
  examples: NAMES.map((name) => [name]),
  recorded: 1,
  live: 60,
  mutants: {
    "takes the letters and digits of a later Unicode version": own({
      [String.raw`\d`]: /\p{Nd}/u,
      [String.raw`\w`]: /[\p{L}\p{N}_]/u,
      isprintable: /[^\p{C}\p{Z}]| /u,
    }),
    "strips what JavaScript trims": own({ strip: /\s/u }),
    "uses JavaScript's i flag": own({ [`${IGNORE_CASE}i`]: /i/iu }),
  },
});

describe("a letter under re.I", () => {
  test("matches the same characters whichever case the pattern has", () => {
    for (const letter of LETTERS) {
      const upper = new PyPattern(letter.toUpperCase(), { ignoreCase: true });
      const lower = new PyPattern(letter, { ignoreCase: true });
      for (const char of [...LETTERS, ..."İıſ\u212aA-Z1"]) {
        for (const it of [char, char.toUpperCase()]) {
          expect(upper.fullmatch(it) === null).toBe(lower.fullmatch(it) === null);
        }
      }
    }
  });
});
