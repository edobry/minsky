/* eslint-disable custom/no-real-fs-in-tests -- this test checks the real hook sources against the
   real rule files; a mocked filesystem could not notice a citation that leads nowhere. */
/**
 * Hook messages and comments name the RULE that holds a text, never a section of
 * `CLAUDE.md` (mt#6977). The short always-loaded guide has no such sections, so a
 * section pointer leads nowhere; a rule name works under either guide.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildConsumeBeforeMintReminder,
  buildReminder,
} from "./constructed-identifier-batch-detector";
import { buildReadyChainWalkReminder } from "./drive-ready-to-implementation";
import { renderWorstCase } from "./truncated-outcome-read-detector";

const HOOKS_DIR = import.meta.dir;
const RULES_DIR = join(HOOKS_DIR, "..", "rules");

/**
 * `CLAUDE.md §…`, `CLAUDE.md ## …` or a quoted or backticked heading after the
 * file name. The nested `src/cockpit/CLAUDE.md` keeps its sections.
 */
const SECTION_CITATION =
  /(?<!src\/cockpit\/)CLAUDE\.md(?:`?\s*(?:§|##)|`?\s+["`]\s*(?:§|##|[A-Z]))/g;

/** The forms in which a hook source names a rule. */
const RULE_CITATIONS = [
  // `(?![\w-])`: a tool name such as `rules_list` after `rules_get` is not a rule name.
  /\brules_get ([a-z0-9][a-z0-9-]*)(?![\w-])/g,
  /\.minsky\/rules\/([a-z0-9][a-z0-9-]*)\.mdc/g,
  // Hyphenated only: "the `checkout` rule" names a guard's internal rule, not a rule file.
  /\bthe `([a-z0-9]+(?:-[a-z0-9]+)+)` rule\b/g,
  /\b([a-z0-9][a-z0-9-]*)\.mdc(?=`? §)/g,
];

const SEQUENCE_RULE = "sequence-dependent-tool-calls";

/** Emitted messages, rendered, so that a comment cannot stand in for the message. */
const EMITTED: Array<{ message: string; render: () => string; rule: string }> = [
  {
    message: "truncated outcome read",
    render: renderWorstCase,
    rule: SEQUENCE_RULE,
  },
  {
    message: "batched mint and consume",
    render: () => buildReminder([]),
    rule: SEQUENCE_RULE,
  },
  {
    message: "consume before mint",
    render: () => buildConsumeBeforeMintReminder([]),
    rule: SEQUENCE_RULE,
  },
  {
    message: "ready chain walk",
    render: () => buildReadyChainWalkReminder("mt#1"),
    rule: "key-workflows",
  },
];

/** Sources whose comments were reworded, with the rule each one must name. */
const COMMENTS: Record<string, string> = {
  "block-subagent-bypass-merge.ts": "hook-files",
  "bridge-memory-retirement.ts": "work-completion",
  "build-claim-injection-detector.ts": "hook-observers",
  "canary-dispositions.ts": "code-style",
  "consumer-account-evidence.ts": "hook-files",
  "duplicate-check-candidate-read.ts": "hook-observers",
  "inject-ask-responses.ts": "hook-files",
  "memory-search.ts": "work-completion",
  "operator-deferral-detector.ts": "hook-observers",
  "require-deploy-verification-before-merge.ts": "terminal-command-best-practices",
  "stamp-ask-conversation.ts": "hook-files",
};

/**
 * Joins what a line break splits (string concatenation, a wrapped comment) and
 * drops the backslashes that escape backticks inside template literals.
 */
function flatten(source: string): string {
  return source
    .replace(/["`]\s*\+\s*\n\s*["`]/g, "")
    .replace(/\n\s*(?:\/\/|\*)[ \t]*/g, " ")
    .replace(/\\/g, "");
}

function sectionCitations(source: string): string[] {
  const text = flatten(source);
  return Array.from(text.matchAll(SECTION_CITATION), (match) =>
    text.slice(match.index, match.index + 60)
  );
}

function citedRules(source: string): string[] {
  const text = flatten(source);
  const names = RULE_CITATIONS.flatMap((pattern) =>
    Array.from(text.matchAll(pattern), (match) => match[1] ?? "")
  );
  return [...new Set(names)].sort();
}

const sources = new Map<string, string>(
  Array.from(new Bun.Glob("**/*.ts").scanSync(HOOKS_DIR))
    .filter((file) => !file.endsWith(".test.ts"))
    .sort()
    .map((file) => [file, String(readFileSync(join(HOOKS_DIR, file), "utf-8"))])
);

describe("rule citations in hook sources", () => {
  test.each([
    ["a section sign", "per CLAUDE.md §Hook Files)."],
    ["a quoted heading", '(CLAUDE.md "Secret handling in shell commands")'],
    ["a heading wrapped in a comment", "in CLAUDE.md\n// `Work Completion §Temporary`:"],
    ["a heading split by concatenation", '"per CLAUDE.md " +\n  "`## Verification surfaces`. "'],
    ["a section sign on the next line", " * in `CLAUDE.md`\n * §Hook Files"],
  ])("the section check catches %s", (_form, source) => {
    expect(sectionCitations(source)).toHaveLength(1);
  });

  test.each([
    ["the nested file", "see `src/cockpit/CLAUDE.md §Pages`"],
    ["a mention of the file", "the compiled `CLAUDE.md` The gate reads `AGENTS.md`"],
    ["a list of outputs", '["CLAUDE.md", "AGENTS.md"]'],
  ])("the section check passes %s", (_form, source) => {
    expect(sectionCitations(source)).toEqual([]);
  });

  test("no hook source cites a CLAUDE.md section", () => {
    const offenders = [...sources].flatMap(([file, source]) =>
      sectionCitations(source).map((snippet) => `${file}: ${snippet}`)
    );

    expect(offenders).toEqual([]);
  });

  test("every cited rule has a file under .minsky/rules", () => {
    const missing = [...sources].flatMap(([file, source]) =>
      citedRules(source)
        .filter((name) => !existsSync(join(RULES_DIR, `${name}.mdc`)))
        .map((name) => `${file}: ${name}`)
    );

    expect(missing).toEqual([]);
  });

  test.each(EMITTED)("the $message message names its rule", ({ render, rule }) => {
    expect(citedRules(render())).toContain(rule);
  });

  test("each reworded comment names the rule that holds its text", () => {
    const unnamed = Object.entries(COMMENTS)
      .filter(([file, rule]) => !citedRules(sources.get(file) ?? "").includes(rule))
      .map(([file, rule]) => `${file}: ${rule}`);

    expect(unnamed).toEqual([]);
  });
});
