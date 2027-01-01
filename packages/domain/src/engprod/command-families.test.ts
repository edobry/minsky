import { describe, expect, test } from "bun:test";
import { measureCommandFamilies } from "./command-families";

const ORCHARD = "invented-orchard";
const GARDEN = "invented-garden";
const FIELD = "invented-field";
const CANARY = "samplePrivateOperand";
const STATUS = "git status";
const SEARCH = "rg -n pear orchard";

function sample(command: string, conversation = ORCHARD, harness = "claude", tool = "Bash") {
  return { harness, tool, conversation, command };
}

function repeated(command: string) {
  return [ORCHARD, GARDEN, FIELD].map((id) => sample(command, id));
}

const SHORT_STATUS = "git status --short";
const SHORT_LOG = "git log --oneline";
const UNSUPPORTED_RIGHT = "unsupported-right";

const cases = [
  ["rg -n apple orchard", "rg -n pear garden", "same", "two changing operands"],
  [
    "rg -n 'ripe fruit' garden",
    'rg -n "green fruit" orchard',
    "same",
    "literal multiword patterns",
  ],
  ["rg -i pear orchard", "rg -n pear orchard", "different", "case handling versus line numbers"],
  ["rg -F a.b orchard", "rg a.b orchard", "different", "fixed string versus regex"],
  ["rg --files garden", "rg pear garden", "different", "listing versus matching"],
  [SHORT_STATUS, SHORT_STATUS, "exact", "byte identical"],
  [SHORT_STATUS, "git status", "different", "format"],
  ["git diff --stat -- apples", "git diff --stat -- plums", "same", "explicit path operand"],
  ["git diff --cached -- apples", "git diff -- apples", "different", "index versus working tree"],
  ["git diff --name-only", "git diff --stat", "different", "names versus summary"],
  ["git diff -- apples", "git log -- apples", "different", "operation"],
  ["git log --oneline -- apples", "git log --oneline -- pears", "same", "git history operands"],
  ["rg -n apple fruit | wc -l", "rg -n pear garden | wc -l", "same", "ordered pipeline"],
  [
    "rg -n apple | rg -i pear",
    "rg -i pear | rg -n apple",
    "different",
    "pipeline stages reordered",
  ],
  ["rg apple fruit | wc -l", "rg apple fruit", "different", "count versus search"],
  ["bun test one.test.ts", "bun test two.test.ts", "same", "file selection"],
  ["rg apple fruit", "rg  apple fruit", "same-unchanged", "format-only change"],
  ["rg apple fruit", "rg 'apple' fruit", "same-unchanged", "quote-only change"],
  ["rg apple fruit", "rg -n apple fruit > harvest", UNSUPPORTED_RIGHT, "redirect"],
  ["git diff --stat", "git diff --output=garden", UNSUPPORTED_RIGHT, "write option"],
  ["git status", "git add garden", UNSUPPORTED_RIGHT, "write operation"],
  ["bun test one.test.ts", "bun test -u one.test.ts", UNSUPPORTED_RIGHT, "update snapshot"],
  ["rg apple fruit", "rg apple fruit && git status", UNSUPPORTED_RIGHT, "command chaining"],
  ["rg apple fruit", "rg $FRUIT garden", UNSUPPORTED_RIGHT, "variable expansion"],
  ["rg apple fruit", "rg $(printf apple) garden", UNSUPPORTED_RIGHT, "substitution"],
  ["rg apple fruit", "RG_OPTIONS=x rg apple fruit", UNSUPPORTED_RIGHT, "environment prefix"],
  ["rg apple fruit", "rg 'apple garden", UNSUPPORTED_RIGHT, "incomplete quote"],
  ["rg apple fruit", "rg --opaque apple fruit", UNSUPPORTED_RIGHT, "unrecognized option"],
  ["rg apple fruit", "rg apple fruit |", UNSUPPORTED_RIGHT, "open pipeline"],
  ["rg apple fruit", "rg apple fruit\nrg pear fruit", UNSUPPORTED_RIGHT, "separate statements"],
  ["rg apple fruit", "rg apple *", UNSUPPORTED_RIGHT, "unquoted glob"],
  ["git status", "bun -e 'example()'", UNSUPPORTED_RIGHT, "opaque program"],
  [
    "git status",
    "git status --porcelain=v2 -z --untracked-files=none",
    UNSUPPORTED_RIGHT,
    "unknown combined options",
  ],
  ["git status", "git status ; printf sample", UNSUPPORTED_RIGHT, "multiple expressions"],
  ["git diff --stat", "git 'diff --stat'", UNSUPPORTED_RIGHT, "quoted compound verb"],
  ["git status", "git 'status --short'", UNSUPPORTED_RIGHT, "a flag inside the verb"],
  [
    "rg pear fruit",
    "rg pear fruit | rg -i apple garden",
    UNSUPPORTED_RIGHT,
    "pipe not reading the previous stage",
  ],
  ["rg pear fruit", "rg pear || rg peach", UNSUPPORTED_RIGHT, "logical-or chaining"],
  ["rg pear fruit", "rg pear 'fruit|apple'", UNSUPPORTED_RIGHT, "pipe inside a quoted literal"],
  [
    "rg pear fruit",
    "rg pear fruit | wc -l | wc -l",
    UNSUPPORTED_RIGHT,
    "pipeline longer than supported",
  ],
  ["git diff --stat", "git diff --cached -- fruit", "different", "new comparison mode"],
  ["git status", "git status -- /invented/fruit", "different", "path-restricted status"],
] as const;

describe("local families distinguish syntax from changes of data", () => {
  for (const [left, right, relation, purpose] of cases) {
    test(purpose, () => {
      const report = measureCommandFamilies([...repeated(left), ...repeated(right)]);
      expect(report.families).toHaveLength(relation === "different" ? 2 : 1);
      expect(report.classifiedCalls).toBe(relation === UNSUPPORTED_RIGHT ? 3 : 6);
      const [first] = report.families;
      expect(first?.distinctOperandSets).toBe(relation === "same" ? 2 : 1);
      const twoTexts = relation === "same" || relation === "same-unchanged";
      expect(first?.distinctTexts).toBe(twoTexts ? 2 : 1);
      expect(first?.recurringTexts).toBe(twoTexts ? 2 : 1);
    });
  }
});

test("separates exact recurrences from jobs with new operands and comparable existing tools", () => {
  const rows = [
    ...repeated(SEARCH),
    sample("rg -n apple orchard"),
    sample("rg -n 'pear' orchard", GARDEN),
    ...repeated(STATUS),
    ...repeated("git diff --stat"),
    ...repeated(SHORT_LOG),
    ...repeated("rg pear | wc -l"),
    ...repeated("bun test orchard.test.ts"),
  ];
  const report = measureCommandFamilies(rows);
  // Equally widespread families now tie on labels, so verify the search by its identity.
  expect(report.families[0]?.operation).toBe("diff statistics");
  expect(
    report.families.find((family) => family.operation === "search with line numbers in path")
  ).toMatchObject({
    harness: "claude",
    tool: "Bash",
    calls: 5,
    conversations: 3,
    distinctTexts: 3,
    distinctOperandSets: 2,
    recurringTexts: 1,
    exactRecurringCalls: 3,
    compareWith: "repo_search",
  });
  const comparisons = report.families.map((f) => f.compareWith);
  const expected: typeof comparisons = [
    "repo_search",
    "git_status",
    "git_diff",
    "git_log",
    null,
    null,
  ];
  expect(comparisons.sort()).toEqual(expected.sort());
  expect(measureCommandFamilies([...rows].reverse())).toEqual(report);
});

test("one conversation, tool or harness cannot manufacture cross-conversation support", () => {
  const rows = [
    ...Array.from({ length: 7 }, () => sample(STATUS)),
    sample(STATUS, FIELD, "codex"),
    sample(STATUS, GARDEN, "claude", "session_exec"),
    sample(STATUS, GARDEN, "antigravity", "session_exec"),
    sample(SEARCH, GARDEN),
    sample(SEARCH, FIELD),
  ];
  const report = measureCommandFamilies(rows);
  expect(report.families).toEqual([]);
  expect(report.bySource).toHaveLength(4);
  expect(report.classifiedCalls).toBe(12);
  expect(report.callsBelowThreshold).toBe(12);
  expect(report.bySource.every((s) => s.exact.recurringInputs === 0)).toBe(true);
});

test("distinct conversation support outranks volume and unlisted groups are counted", () => {
  const rows = [
    ...[
      STATUS,
      SHORT_STATUS,
      "git diff",
      "git log",
      SHORT_LOG,
      "git diff --stat",
      "rg pear",
      "rg -i pear",
      "rg -n pear",
      "rg -F pear",
      "rg --files",
      "rg -n pear | wc -l",
    ].flatMap(repeated),
    ...Array.from({ length: 12 }, () => sample(STATUS)),
    sample(SEARCH, "invented-4"),
    ...repeated(SEARCH),
  ];
  const report = measureCommandFamilies(rows);
  expect(report.families).toHaveLength(10);
  expect(report.qualifyingFamilies).toBe(13);
  expect(report.qualifyingCalls).toBe(52);
  expect(report.families[0]?.conversations).toBe(4);
  // The 15-call burst remains measurable but cannot promote status above another tie.
  expect(report.families[1]).toMatchObject({ operation: "case insensitive search", calls: 3 });
  expect(
    measureCommandFamilies(rows.filter((row) => row.command === STATUS)).families[0]?.calls
  ).toBe(15);
  expect(report.omittedQualifyingFamilies).toBe(3);
});

test("only supported patterns qualify, while a fixed string or path can contain a plus", () => {
  const invalid = ["rg + orchard", "rg -n +", "rg -i '+pear'", "rg pear | rg +"];
  const report = measureCommandFamilies(invalid.flatMap(repeated));
  expect(report.classifiedCalls).toBe(0);
  expect(report.families).toEqual([]);
  expect(report.unclassified.unknownForm).toBe(12);
  expect(report.bySource[0]?.exact.recurringInputs).toBe(4);

  const valid = ["rg -F + orchard", "rg --files +", "rg pear +", "rg a+ orchard"];
  const accepted = measureCommandFamilies(valid.flatMap(repeated));
  expect(accepted.classifiedCalls).toBe(12);
  expect(accepted.families.map((family) => family.operation).sort()).toEqual([
    // In --files mode the plus is a path operand, so the label includes the scope.
    "list files in path",
    "literal search in path",
    "pattern search in path",
  ]);
});

test("one conversation cannot change the last place among equally widespread families", () => {
  const leaders = [
    SHORT_STATUS,
    "git diff",
    "git log",
    "git diff --stat",
    "rg pear",
    "rg -i pear",
    "rg -n pear",
    "rg -F pear",
    "rg --files",
  ].flatMap(repeated);
  const balanced = Array.from({ length: 8 }, (_, i) =>
    sample(SHORT_LOG, i % 2 === 0 ? ORCHARD : GARDEN)
  );
  const edge = [sample(STATUS), sample(STATUS), sample(STATUS, GARDEN)];
  const baseline = measureCommandFamilies([...leaders, ...balanced, ...edge]);
  const burst = [...edge, ...Array.from({ length: 98 }, () => sample(STATUS))];
  const after = measureCommandFamilies([...leaders, ...balanced, ...burst]);
  expect(baseline.families).toHaveLength(10);
  expect(baseline.families.at(-1)).toMatchObject({
    operation: "short commit history",
    calls: 8,
    conversations: 2,
  });
  expect(after.families).toEqual(baseline.families);
  expect(after.omittedQualifyingFamilies).toBe(1);
  expect(after.qualifyingCalls).toBe(baseline.qualifyingCalls + 98);
  expect(measureCommandFamilies(burst).families[0]).toMatchObject({
    calls: 101,
    conversations: 2,
  });
});

test("unclassified commands can recur exactly but never impersonate supported families", () => {
  const rows = [
    ...repeated("bun -e 'example()'"),
    sample("git add orchard"),
    sample("rg pear > fruit"),
    sample("rg pear", FIELD, "codex", "functions.exec"),
    sample("git status", GARDEN, CANARY),
    { ...sample(SEARCH), command: undefined, argFingerprint: CANARY },
    { ...sample(STATUS), extra: CANARY },
    sample("  "),
    sample(STATUS, "   "),
    null,
  ];
  const report = measureCommandFamilies(rows);
  expect(report).toMatchObject({
    records: 12,
    classifiedCalls: 0,
    invalidRecords: 5,
    unsupportedSources: 2,
    unclassified: { opaqueProgram: 3, unknownForm: 1, ambiguousSyntax: 1 },
    families: [],
  });
  expect(report.bySource[0]?.exact).toMatchObject({
    observedCalls: 5,
    recurringInputs: 1,
    recurringCalls: 3,
  });
  expect(JSON.stringify(report)).not.toContain(CANARY);
});

test("private operands and identifiers do not appear even in ranked evidence", () => {
  const rows = [
    ...repeated(`rg -n ${CANARY} /invented/fruit`),
    ...repeated(`git diff -- ${CANARY}`),
    ...repeated(`rg '${CANARY}' | wc -l`),
    ...repeated(`bun test ${CANARY}.test.ts`),
    sample(STATUS, CANARY, "codex", "__proto__"),
  ];
  const report = measureCommandFamilies(rows);
  expect(report.families).toHaveLength(4);
  for (const marker of [CANARY, "/invented/", ORCHARD, GARDEN, FIELD, "__proto__"]) {
    expect(JSON.stringify(report)).not.toContain(marker);
  }
});
