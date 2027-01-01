// Where these inputs are aimed:
//   - `^` and `$` with re.M go by `\n` alone; `$` without it also matches before a last `\n`
//   - `\d`, `\w`, `\s` and `\b` go by Unicode: `٣` is a digit, `é` a word character, U+0085 a
//     space, and U+FEFF none
//   - `re.I` lets `İ` and `ı` match `i`, the Kelvin sign `k` and `ſ` `s`
//   - `\B` matches nowhere in an empty text
//   - `[]a]` is a set of `]` and `a`; `{` that starts no quantifier is a plain character;
//     `{,2}` starts at 0
//   - a group that took no part is None in a match and an empty str in `findall`
//   - `split` at an empty match gives an empty first piece when it matches at the start
//   - every pattern of golang.py, js_profiles.py and profile.py, on texts built from pieces of
//     what each is used on
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { recordedAnswer } from "../harness/golden";
import { parity, parityModule } from "../harness/suite";
import { type PyPattern, pyRegex, type PyRegexFlags } from "./regex";
import { pyEq, PyTuple, type PyValue } from "./values";

const SOURCE = "parity/text_expressions.py";
const REPLACEMENT = "<>";
const OPS = ["match", "search", "fullmatch", "findall", "sub", "split"] as const;
type Op = (typeof OPS)[number];
type FlagText = "" | "M" | "I" | "MI";

function flagsOf(text: PyValue): PyRegexFlags {
  const letters = String(text);
  return { multiline: letters.includes("M"), ignoreCase: letters.includes("I") };
}

function applied(op: PyValue, pattern: PyPattern, text: string): PyValue {
  switch (op) {
    case "findall":
      return pattern.findall(text);
    case "sub":
      return pattern.sub(REPLACEMENT, text);
    case "split":
      return pattern.split(text);
    case "match":
    case "search":
    case "fullmatch": {
      const found = pattern[op](text);
      return found === null ? null : [found.group(), ...found.groups()];
    }
    default:
      throw new Error(`no such operation: ${String(op)}`);
  }
}

function port([op, pattern, flags, text]: PyValue[]): PyValue {
  return applied(op ?? null, pyRegex(String(pattern), flagsOf(flags ?? null)), String(text));
}

/** The port with one part of the pattern read another way. */
function rewritten(change: (pattern: string) => string) {
  return ([op, pattern, flags, text]: PyValue[]): PyValue =>
    port([op ?? null, change(String(pattern)), flags ?? null, text ?? null]);
}

/** What JavaScript makes of the same pattern text, with its own flags. */
function asJavaScript([op, pattern, flags, text]: PyValue[]): PyValue {
  const own = `${flagsOf(flags ?? null).multiline ? "m" : ""}${flagsOf(flags ?? null).ignoreCase ? "i" : ""}`;
  let expression: RegExp;
  try {
    expression = new RegExp(String(pattern), `${own}gu`);
  } catch {
    return port([op ?? null, pattern ?? null, flags ?? null, text ?? null]);
  }
  const found = [...String(text).matchAll(expression)];
  switch (op) {
    case "search":
      return found[0] ? [...found[0]].map((group) => group ?? null) : null;
    case "findall":
      return found.map((match) =>
        match.length > 2
          ? new PyTuple(match.slice(1).map((group) => group ?? ""))
          : (match[match.length - 1] ?? "")
      );
    case "split":
      return String(text).split(expression);
    default:
      return port([op ?? null, pattern ?? null, flags ?? null, text ?? null]);
  }
}

interface Used {
  pattern: string;
  flags: FlagText;
  op: Op;
  /** Pieces a text for it is joined from. */
  pieces: string[];
  /** A text it matches, as the benchmark meets one. */
  found: string;
}

const PATHS = [
  "a/",
  "tests/",
  "test/units/",
  "test_a.py",
  "a_test.go",
  "x.go",
  "/",
  "é",
  "٣",
  "\n",
];
const GIT = [
  "diff --git a/x b/y",
  "\n",
  "new file mode 100644",
  "--- /dev/null",
  " ",
  "diff ",
  "\r",
];

/** Splits a patch into its files: a match that is empty wherever it is. */
const FILE_START = "^(?=diff --git )";

/** Every pattern of the three modules that are ported next, as they are written there. */
const USED: Used[] = [
  {
    pattern: String.raw`^\s*--- (PASS|FAIL|SKIP|ERROR):\s+(.+?)\s+\(.*\)$`,
    flags: "M",
    op: "findall",
    pieces: [
      "--- PASS: ",
      "--- FAIL:",
      "TestA",
      " (0.00s)",
      "\n",
      "\r",
      "    ",
      "(",
      ")",
      "\u2028",
    ],
    found: "=== RUN   TestA\n--- PASS: TestA (0.00s)\n    --- FAIL: TestA/b c (0.01s)\nok  \tx\n",
  },
  {
    pattern: String.raw`^(ok|FAIL|\?)[ \t]+(\S+)`,
    flags: "M",
    op: "findall",
    pieces: ["ok", "FAIL", "?", "  ", "\t", "\n", "pkg/a", "\u0085", "\u00a0", "\r"],
    found:
      "PASS\nok  \tx.y/good\t0.1s\nFAIL\tx.y/bad [build failed]\n?   \tx.y/none\t[no test files]\nFAIL\n",
  },
  {
    pattern: String.raw`^(?:[\w.@+-]+/)*[\w.@+-]+_test\.go$`,
    flags: "",
    op: "match",
    pieces: PATHS,
    found: "internal/config/config_test.go",
  },
  {
    pattern: String.raw`^(?:[\w.@+-]+/)*[\w.@+-]+\.go$`,
    flags: "",
    op: "match",
    pieces: PATHS,
    found: "internal/config/config.go",
  },
  {
    pattern: String.raw`\x1b\[[0-9;]*[A-Za-z]`,
    flags: "",
    op: "sub",
    pieces: ["\x1b[", "\x1b", "31", ";", "m", "[", "K", "text", "é"],
    found: "\x1b[42mpassing\x1b[0m: 812 \x1b[1;31mfailing\x1b[0m: 0",
  },
  {
    pattern: String.raw`^packages/components/(?:[^/]+/)*[^/]+\.test\.tsx?$`,
    flags: "",
    op: "match",
    pieces: ["packages/components/", "a/", "/", "b", ".test.ts", ".test.tsx", "\n", "x"],
    found: "packages/components/containers/x/Modal.test.tsx",
  },
  {
    pattern: String.raw`^test/tests/(?:[^/]+/)*[^/]+Test\.ts$`,
    flags: "",
    op: "match",
    pieces: ["test/tests/", "a/", "/", "b", "Test.ts", "\n", "x"],
    found: "test/tests/api/CryptoFacadeTest.ts",
  },
  {
    pattern: String.raw`passing: (\d+) failing: (\d+) skipped: (\d+)`,
    flags: "",
    op: "findall",
    pieces: ["passing: ", " failing: ", " skipped: ", "1", "23", "٣", "\n", "x"],
    found: "passing: 810 failing: 2 skipped: 3\npassing: 812 failing: 0 skipped: ٣\n",
  },
  {
    pattern: "^FAIL (.+)$",
    flags: "M",
    op: "findall",
    pieces: ["FAIL ", "a > b", "\n", "\r", "\u2028", " ", "x", "\u0085"],
    found: "passing: 1\nFAIL O > MailIndexer | processNewMail\nError: y\n",
  },
  {
    pattern: FILE_START,
    flags: "M",
    op: "split",
    pieces: GIT,
    found: "diff --git a/x b/x\n-a\n+b\ndiff --git a/y b/y\n",
  },
  {
    pattern: String.raw`diff --git a/(\S+) b/(\S+)`,
    flags: "",
    op: "match",
    pieces: GIT,
    found: "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 90%\n",
  },
  {
    pattern: "^new file mode",
    flags: "M",
    op: "search",
    pieces: GIT,
    found: "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n",
  },
  {
    pattern: "instance_([^_]+(?:-[^_]+)*)__([^-]+(?:-[^-]+)*?)-[0-9a-f]{10,}",
    flags: "",
    op: "match",
    pieces: ["instance_", "element-hq", "__", "_", "element-web", "-", "0123456789", "abcdef", "g"],
    found: "instance_element-hq__element-web-0123456789abcdef-vnan",
  },
  {
    pattern: String.raw`^test/units/(?:[^/]+/)*test_[^/]+\.py$`,
    flags: "",
    op: "match",
    pieces: PATHS,
    found: "test/units/module_utils/test_basic.py",
  },
  {
    pattern: String.raw`^(?:openlibrary|scripts)/(?:[^/]+/)*tests/(?:[^/]+/)*test_[^/]+\.py$`,
    flags: "",
    op: "match",
    pieces: ["openlibrary/", "scripts/", ...PATHS],
    found: "openlibrary/catalog/marc/tests/test_parse.py",
  },
  {
    pattern: String.raw`^tests/unit/(?:[^/]+/)*test_[^/]+\.py$`,
    flags: "",
    op: "match",
    pieces: ["tests/unit/", ...PATHS],
    found: "tests/unit/misc/test_guiprocess.py",
  },
  {
    pattern: String.raw`(^|/)(\.claude|\.codex|\.agents|\.minsky|node_modules|__tests__|tests?|specs?|fixtures|__snapshots__)(/|$)|(^|/)(CLAUDE|AGENTS)\.md$|\.(test|spec)\.|_test\.go$`,
    flags: "I",
    op: "search",
    pieces: [
      ...[".claude", "tests", "TEST", "fıxtures", "FİXTURES", "ſpecs", ".minsKy", "CLAUDE.md"],
      ...["agents.MD", ".Spec.", "_test.go", "_TEST.GO", "/", "a", "\n"],
    ],
    found: "src/components/__Tests__/a.ts",
  },
  {
    pattern: "[0-9a-f]{40}",
    flags: "",
    op: "fullmatch",
    pieces: ["0123456789", "abcdef0123", "ABCDEF0123", "\n", "0"],
    found: "0123456789abcdef0123456789abcdef01234567",
  },
];

function used(): fc.Arbitrary<PyValue[]> {
  return fc
    .constantFrom(...USED)
    .chain(({ pattern, flags, op, pieces }) =>
      fc
        .tuple(
          fc.constantFrom<Op>(op, op, op, "search", "match", "fullmatch"),
          fc.array(fc.constantFrom(...pieces), { maxLength: 9 })
        )
        .map(([how, parts]): PyValue[] => [how, pattern, flags, parts.join("")])
    );
}

const ATOMS = [
  ...["a", "b", "k", "s", "i", "1", "_", " ", "-", ":", "é", "İ", "😀", "{", "}", "]", "{a"],
  ...[".", String.raw`\d`, String.raw`\w`, String.raw`\s`, String.raw`\D`, String.raw`\W`],
  ...[String.raw`\S`, String.raw`\.`, String.raw`\n`, String.raw`\x1b`, String.raw`\u0085`],
  ...["[ab]", "[^a]", "[a-c1]", "[]a]", "[^]a]", "[a-]", String.raw`[\w.-]`, String.raw`[^\s:]`],
  ...[String.raw`[\]x]`, String.raw`[\D1]`, String.raw`[^\W\d]`, "[ -~]", "[^\\n]"],
];
const PLACES = ["^", "$", String.raw`\b`, String.raw`\B`, String.raw`\Z`];
const TIMES = ["*", "+", "?", "{2}", "{1,2}", "{,2}", "{1,}", "*?", "+?", "??", "{1,2}?"];

/** A pattern put together from the constructs `pyRegex` supports, not all of it in a way it does. */
function pattern(): fc.Arbitrary<string> {
  return fc.letrec<{ choice: string; item: string }>((tie) => ({
    choice: fc
      .array(
        fc.array(tie("item"), { maxLength: 3 }).map((items) => items.join("")),
        { minLength: 1, maxLength: 2 }
      )
      .map((branches) => branches.join("|")),
    item: fc.oneof(
      { maxDepth: 3 },
      { weight: 8, arbitrary: fc.constantFrom(...ATOMS) },
      { weight: 2, arbitrary: fc.constantFrom(...PLACES) },
      {
        weight: 5,
        arbitrary: fc
          .tuple(fc.constantFrom(...ATOMS), fc.constantFrom(...TIMES))
          .map((it) => it.join("")),
      },
      {
        weight: 4,
        arbitrary: fc
          .tuple(
            fc.constantFrom("(", "(?:", "(?=", "(?!"),
            tie("choice"),
            fc.constantFrom("", "", ...TIMES)
          )
          .map(([open, body, times]) => `${open}${body})${times}`),
      }
    ),
  })).choice;
}

const LETTERS = [..."aabbkKsSiI11__ --:.]{}x", "é", "İ", "ı", "ſ", "\u212a", "٣"];
const OTHERS = [
  "\n",
  "\n",
  "\r",
  "\u2028",
  "\u0085",
  "\x1b",
  "\x1c",
  "\u00a0",
  "\ufeff",
  "😀",
  "\ud83d",
];

function text(): fc.Arbitrary<string> {
  return fc
    .array(fc.constantFrom(...LETTERS, ...OTHERS), { maxLength: 10 })
    .map((chars) => chars.join(""));
}

/** Whether `pyRegex` takes the pattern for this operation. Only its own refusals count as no. */
function supported(values: PyValue[]): boolean {
  try {
    port(values);
    return true;
  } catch (error) {
    if (/not reproduced|in the Python pattern/.test(String(error))) return false;
    throw error;
  }
}

function generated(): fc.Arbitrary<PyValue[]> {
  return fc
    .tuple(
      fc.constantFrom(...OPS),
      pattern(),
      fc.constantFrom<FlagText>("", "", "M", "I", "MI"),
      text()
    )
    .map((values): PyValue[] => values)
    .filter(supported);
}

/** Places such as `\b` in texts of no or few characters, where each has its special cases. */
function places(): fc.Arbitrary<PyValue[]> {
  const near = fc.constantFrom("", "", "a", "-", "\n");
  return fc
    .tuple(
      fc.constantFrom(...OPS),
      near,
      fc.constantFrom(...PLACES),
      near,
      fc.constantFrom<FlagText>("", "M"),
      near,
      near
    )
    .map(([op, before, place, after, flags, first, second]): PyValue[] => [
      op,
      before + place + after,
      flags,
      first + second,
    ]);
}

parity({
  name: "re.pattern",
  target: { module: "parity.text_expressions", fn: "regex" },
  source: SOURCE,
  port,
  inputs: fc.oneof(
    { weight: 3, arbitrary: used() },
    { weight: 6, arbitrary: generated() },
    { weight: 1, arbitrary: places() }
  ),
  recorded: 400,
  live: 3000,
  examples: [
    // A line ends at `\n` alone.
    ["findall", "^FAIL (.+)$", "M", "FAIL a\rb\nFAIL c"],
    ["findall", "^b", "M", "a\rb\u2028b\nb"],
    ["findall", "a.b", "", "a\rb a\nb a\u2028b"],
    // `$` before a last newline, and `\Z` not.
    ["search", String.raw`_test\.go$`, "", "x_test.go\n"],
    ["search", String.raw`_test\.go$`, "", "x_test.go\n\n"],
    ["search", String.raw`_test\.go\Z`, "", "x_test.go\n"],
    ["fullmatch", "[0-9a-f]{40}", "", `${"0123456789".repeat(4)}\n`],
    // Unicode classes.
    ["findall", String.raw`(\d+) passed`, "", "٣ passed"],
    ["findall", String.raw`\w+`, "", "é_1 日本 a\u0301 \u088f"],
    ["findall", String.raw`\s`, "", "\u0085\x1c\u00a0\ufeff\u200b"],
    ["findall", String.raw`\bé`, "", "é aé ٣é"],
    ["findall", String.raw`a\B.`, "", "ab a-"],
    ["search", String.raw`\B`, "", ""],
    ["search", String.raw`\B`, "", "-"],
    ["findall", String.raw`[^\W\d]+`, "", "a1é٣_"],
    // re.I.
    ["search", "fixtures", "I", "FİXTURES"],
    ["search", "fixtures", "I", "fıxtures"],
    ["search", "[i-k]", "I", "\u212a"],
    ["findall", "[^i]", "I", "aIİıſ"],
    ["search", "specs", "I", "ſPEC\u017f"],
    // Sets and braces.
    ["findall", "[]a]", "", "]ab["],
    ["findall", "[^]a]", "", "]ab["],
    ["findall", "a{,2}b", "", "aaab"],
    ["findall", "x{1", "", "x{1"],
    ["findall", "a{}", "", "a{}"],
    // Groups that took no part, and alternatives tried in order.
    ["search", "(a)|(b)", "", "b"],
    ["findall", "(a)|(b)", "", "ab"],
    ["findall", "(a)(b)", "", "ab"],
    ["findall", "(a)|b", "", "ab"],
    ["match", "a|ab", "", "ab"],
    ["fullmatch", "a|ab", "", "ab"],
    ["fullmatch", "a+?", "", "aaa"],
    // Splitting and replacing, at empty matches as well.
    ["split", FILE_START, "M", "diff --git a\ndiff --git b\n"],
    ["split", FILE_START, "M", "x\ndiff --git b\n"],
    ["split", "-", "", "-a--b-"],
    ["sub", "^", "M", "a\nb\n"],
    ["sub", String.raw`\x1b\[[0-9;]*[A-Za-z]`, "", "\x1b[31mred\x1b[0m"],
    ["sub", "(?=😀)", "", "a😀😀"],
    ...USED.map(({ op, pattern: known, flags, found }): PyValue[] => [op, known, flags, found]),
    ...USED.map(({ op, pattern: known, flags, pieces }): PyValue[] => [
      op,
      known,
      flags,
      pieces.join(""),
    ]),
    ["search", USED[16]?.pattern ?? "", "I", "a/.CLAUDE/x"],
    ["match", USED[12]?.pattern ?? "", "", "instance_a-b__c-d-0123456789abcdef-v1"],
  ],
  mutants: {
    "gives the pattern to JavaScript as it is": asJavaScript,
    "ends `$` only at the end of the text": rewritten((it) => it.replaceAll("$", String.raw`\Z`)),
    "takes only 0 to 9 for a digit": rewritten((it) => it.replaceAll(String.raw`\d`, "[0-9]")),
    "takes only ASCII letters for word characters": rewritten((it) =>
      it.replaceAll(String.raw`[\w`, "[A-Za-z0-9_").replaceAll(String.raw`\w`, "[A-Za-z0-9_]")
    ),
    "finds `\\B` in an empty text": rewritten((it) =>
      it.replaceAll(String.raw`\B`, String.raw`(?:\B|(?!.|\n)^)`)
    ),
    "forgets re.I": ([op, it, flags, value]) =>
      port([op ?? null, it ?? null, String(flags).replace("I", ""), value ?? null]),
    "forgets re.M": ([op, it, flags, value]) =>
      port([op ?? null, it ?? null, String(flags).replace("M", ""), value ?? null]),
    "drops an empty first piece": (values) => {
      const answer = port(values);
      return values[0] === "split" && Array.isArray(answer) && answer[0] === ""
        ? answer.slice(1)
        : answer;
    },
    "takes the first alternative for a whole match": ([op, it, flags, value]) => {
      if (op !== "fullmatch") return port([op ?? null, it ?? null, flags ?? null, value ?? null]);
      const found = port(["match", it ?? null, flags ?? null, value ?? null]);
      return Array.isArray(found) && found[0] === value ? found : null;
    },
  },
});

parityModule({ source: SOURCE });

describe("the patterns of the modules ported next", () => {
  for (const { op, pattern: known, flags, found } of USED) {
    test(`${known} finds something in Python's recorded answer`, () => {
      const answer = recordedAnswer("re.pattern", [op, known, flags, found]);
      if (!("returned" in answer)) throw new Error("Python raised");
      const { returned } = answer;
      // What each operation gives when the pattern is nowhere in the text.
      const nothing =
        op === "sub" ? found : op === "split" ? [found] : op === "findall" ? [] : null;
      expect(pyEq(returned, nothing)).toBe(false);
    });
  }
});

describe("what pyRegex refuses", () => {
  const refusals: [string, PyRegexFlags, RegExp][] = [
    ["(?<=a)b", {}, /unsupported group/],
    ["(?P<name>a)", {}, /unsupported group/],
    ["(?i)a", {}, /unsupported group/],
    ["(?>a)", {}, /unsupported group/],
    [String.raw`(a)\1`, {}, /unsupported escape/],
    [String.raw`\Aa`, {}, /unsupported escape/],
    ["a++", {}, /possessive/],
    ["a**", {}, /repeated quantifier/],
    ["*a", {}, /nothing to repeat/],
    ["^*", {}, /nothing to repeat/],
    ["{2}", {}, /nothing to repeat/],
    ["a{2,1}", {}, /swapped/],
    ["a{4294967295}", {}, /too large/],
    ["a{1,99999999999}", {}, /too large/],
    [String.raw`[\b]`, {}, /unsupported escape/],
    [String.raw`\N{BULLET}`, {}, /unsupported escape/],
    [String.raw`\0`, {}, /unsupported escape/],
    ["(?#note)a", {}, /unsupported group/],
    ["(a", {}, /unfinished/],
    ["a)", {}, /unbalanced/],
    ["[a", {}, /unfinished/],
    ["[b-a]", {}, /bad character range/],
    [String.raw`[a-\d]`, {}, /bad character range/],
    [String.raw`\x1`, {}, /bad/],
    [String.raw`\U00110000`, {}, /bad/],
    ["(?:(a)|b)*", {}, /capturing group in a repeated part/],
    ["(a)?", {}, /capturing group in a repeated part/],
    ["(?!(a))", {}, /capturing group in a negative lookahead/],
    ["(?:a*)*", {}, /can match nothing/],
    ["(?=a)+", {}, /can match nothing/],
    ["é", { ignoreCase: true }, /outside ASCII/],
  ];
  for (const [refused, flags, reason] of refusals) {
    test(`${refused} throws when it is read`, () => {
      expect(() => pyRegex(refused, flags)).toThrow(reason);
    });
  }

  test("going through the matches of a pattern that can be empty and not", () => {
    const sometimes = pyRegex("a*");
    expect(sometimes.match("aab")?.group()).toBe("aa");
    for (const run of [
      () => sometimes.findall("aab"),
      () => sometimes.sub("", "aab"),
      () => sometimes.split("aab"),
    ]) {
      expect(run).toThrow(/not reproduced/);
    }
  });

  test("a text so long that JavaScript could give up on it", () => {
    const text = "a".repeat(2_000_000);
    expect(pyRegex("^(.+)$").fullmatch(text)?.text(1).length).toBe(2_000_000);
    expect(() => pyRegex("^(.+)$").fullmatch(`${text}a`)).toThrow(/not reproduced/);
    expect(() => pyRegex("b").findall(`${text}a`)).toThrow(/not reproduced/);
  });

  test("groups nested more than 50 deep", () => {
    const nested = (levels: number) => `${"(?:".repeat(levels)}a${")".repeat(levels)}`;
    expect(pyRegex(nested(50)).match("a")?.group()).toBe("a");
    expect(() => pyRegex(nested(51))).toThrow(/nested too deep/);
  });

  test("a replacement template, a split at a group, and the wrong form of findall", () => {
    expect(() => pyRegex("a").sub(String.raw`\1`, "a")).toThrow(/not reproduced/);
    expect(() => pyRegex("(a)").split("a")).toThrow(/not reproduced/);
    expect(() => pyRegex("(a)(b)").findallTexts("ab")).toThrow(/use findallGroups/);
    expect(() => pyRegex("(a)").findallGroups("a")).toThrow(/use findallTexts/);
  });

  test("findall has the shape Python gives it, and its two typed forms the same content", () => {
    expect(pyRegex("(a)(b)").findall("ab ab")).toEqual([
      new PyTuple(["a", "b"]),
      new PyTuple(["a", "b"]),
    ]);
    expect(pyRegex("(a)(b)").findallGroups("ab")).toEqual([["a", "b"]]);
    expect(pyRegex("(a)b").findall("ab")).toEqual(["a"]);
    expect(pyRegex("ab").findallTexts("ab")).toEqual(["ab"]);
  });

  test("a group the pattern does not have, and the text of one that took no part", () => {
    const found = pyRegex("(a)|(b)").search("b");
    expect(found?.group(1)).toBeNull();
    expect(found?.text(2)).toBe("b");
    expect(() => found?.text(1)).toThrow(/took no part/);
    expect(() => found?.group(3)).toThrow(/no group 3/);
  });
});
