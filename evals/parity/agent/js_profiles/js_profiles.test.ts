// agent/js_profiles.py against the port. Where these inputs are aimed:
//   - otest colours its words, so the counts are read after the colour codes are taken out; a
//     code cut short stays in the text
//   - the last report wins; digits of any script count; without a report the answer is `{}`
//   - a failure line starts a line and goes on to `\n` alone; ids are stripped, unique, sorted
//     by code point
//   - an unknown runner raises before the output is read
// The two scripts and the toolchains are compared in ../profile/constants.test.ts.
import * as fc from "fast-check";
import * as jsProfiles from "../../../agent/js_profiles";
import { args } from "../../harness/arbitraries";
import { parity, parityModule } from "../../harness/suite";
import { PyDict, type PyValue } from "../../py/values";
import { texts } from "../profile/values";

const SOURCE = "agent/js_profiles.py";

function target(fn: string) {
  return { module: "agent.js_profiles", fn };
}

const ESC = "\x1b";
const PASSED = `${ESC}[42mpassing${ESC}[0m: 812 ${ESC}[41mfailing${ESC}[0m: 0 ${ESC}[43mskipped${ESC}[0m: 3\n`;
const FAILED = `${ESC}[42mpassing${ESC}[0m: 810 ${ESC}[41mfailing${ESC}[0m: 2 ${ESC}[43mskipped${ESC}[0m: 3
${ESC}[41mFAIL${ESC}[0m O > crypto facade > resolve session key | MailDetailsBlob
AssertionError: x

${ESC}[41mFAIL${ESC}[0m O > MailIndexer | processNewMail
Error: y
`;
const PLAIN = "passing: 1 failing: 2 skipped: 3";

function output(): fc.Arbitrary<string> {
  const piece = fc.constantFrom(
    ...[PASSED, FAILED, PLAIN, "passing: ٣ failing: 0 skipped: 12", "passing: 1 failing: 2", "\n"],
    ...[
      "passing: 1  failing: 2 skipped: 3",
      "FAIL b > a | t\n",
      "FAIL a\n",
      "FAIL  a \n",
      "FAIL \n",
    ],
    ...["FAIL a\rb\n", "FAIL \u{1f600}\n", "FAIL \uff5a\u0085\n", " FAIL x\n", "FAILED x\n", ESC],
    ...[`${ESC}[`, `${ESC}[1;31m`, `${ESC}[1;31`, "x", "\r", "\u2028"]
  );
  return fc.array(piece, { maxLength: 6 }).map((pieces) => pieces.join(""));
}

const OUTPUTS: string[] = [
  ...["", PASSED, FAILED, FAILED + PASSED, PLAIN, "build finished!\nTypeError: x\n"],
  ...[`passing: 1${ESC}[31 failing: 2 skipped: 3`, "passing: ٣ failing: 1 skipped: 0"],
  ...[`${PLAIN}\nFAIL b\nFAIL a\nFAIL b\n`, `${PLAIN}\nFAIL a\rb \nFAIL \u{1f600}\nFAIL \uff5a`],
];

parity({
  name: "js_profiles.otest_counts",
  target: target("otest_counts"),
  source: SOURCE,
  port: ([out]) => new PyDict(Object.entries(jsProfiles.otestCounts(String(out)) ?? {})),
  inputs: args(output()),
  examples: OUTPUTS.map((out) => [out]),
  mutants: {
    "takes the first report": ([out]) => {
      const first = /^.*?skipped.*?(?=passing)/su.exec(String(out))?.[0] ?? String(out);
      return new PyDict(Object.entries(jsProfiles.otestCounts(first) ?? {}));
    },
    "leaves the colours in": ([out]) =>
      String(out).includes(ESC)
        ? new PyDict()
        : new PyDict(Object.entries(jsProfiles.otestCounts(String(out)) ?? {})),
  },
});

const RUNNER = fc.constantFrom("otest", "otest", "otest", "otest", "karma", "");

parity({
  name: "js_profiles.executed_tests",
  target: target("executed_tests"),
  source: SOURCE,
  messages: true,
  port: ([runner, out]) => jsProfiles.executedTests(String(runner), String(out)),
  inputs: args(RUNNER, output()),
  examples: [...OUTPUTS.map((out): PyValue[] => ["otest", out]), ["karma", PASSED]],
  mutants: {
    "counts skipped tests": ([runner, out]) => {
      const counted = jsProfiles.executedTests(String(runner), String(out));
      const skipped = jsProfiles.otestCounts(String(out))?.skipped ?? 0n;
      return counted === null ? null : counted + skipped;
    },
    "gives zero without a report": ([runner, out]) =>
      jsProfiles.executedTests(String(runner), String(out)) ?? 0n,
  },
});

parity({
  name: "js_profiles.failing_files",
  target: target("failing_files"),
  source: SOURCE,
  messages: true,
  port: ([runner, out]) => jsProfiles.failingFiles(String(runner), String(out)),
  inputs: args(RUNNER, output()),
  recorded: 150,
  examples: [...OUTPUTS.map((out): PyValue[] => ["otest", out]), ["karma", FAILED]],
  mutants: {
    "sorts by UTF-16 unit": ([runner, out]) =>
      jsProfiles.failingFiles(String(runner), String(out))?.sort() ?? null,
    "ends an id at a carriage return": ([runner, out]) =>
      jsProfiles.failingFiles(String(runner), String(out).replaceAll("\r", "\n")),
    "reads failures without a report": ([runner, out]) =>
      jsProfiles.failingFiles(String(runner), `${PLAIN}\n${String(out)}`),
  },
});

const PATHS = [
  ...[
    "packages/components/a.test.tsx",
    "packages/components/a/b.test.ts",
    "packages/components/a.tsx",
  ],
  ...[
    "packages/shared/test/a.spec.ts",
    "packages/components/a.test.ts\n",
    "packages/components/.test.ts",
  ],
  ...["test/tests/ATest.ts", "test/tests/a/BTest.ts", "test/ATest.ts", "test/tests/Test.ts"],
  ...["packages/components//a.test.ts", "xpackages/components/a.test.ts"],
];

const COMPONENTS = "packages/components";
const COMPONENT_TEST = `${COMPONENTS}/a.test.tsx`;

parity({
  name: "js_profiles.test_file",
  target: target("test_file"),
  source: SOURCE,
  port: ([repo, path, roots]) =>
    jsProfiles.testFile(String(repo), String(path), texts(roots ?? [])),
  inputs: args(
    fc.constantFrom("webclients", "tutanota", "constructor"),
    fc.constantFrom(...PATHS),
    fc.subarray([COMPONENTS, "packages/comp", "packages/shared", "test", "test/te"])
  ),
  examples: [
    ["webclients", COMPONENT_TEST, [COMPONENTS]],
    ["webclients", COMPONENT_TEST, ["packages/shared"]],
    ["webclients", COMPONENT_TEST, ["packages/comp"]],
    ["webclients", `${COMPONENTS}/a.test.ts\n`, [COMPONENTS]],
    ["tutanota", "test/tests/ATest.ts", ["src", "test"]],
    ["tutanota", "test/ATest.ts", ["test"]],
    ["constructor", "test/tests/ATest.ts", ["test"]],
    ["webclients", COMPONENT_TEST, []],
  ],
  mutants: {
    "takes the beginning of a folder's name for the folder": ([repo, path, roots]) =>
      jsProfiles.PUBLIC_TEST.get(String(repo))?.match(String(path)) != null &&
      texts(roots ?? []).some((root) => String(path).startsWith(root)),
    "forgets the roots": ([repo, path]) =>
      jsProfiles.testFile(String(repo), String(path), ["packages", "test"]),
  },
});

parityModule({ source: SOURCE });
