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

const HOOKS_DIR = import.meta.dir;
const RULES_DIR = join(HOOKS_DIR, "..", "rules");

/** `CLAUDE.md §…`; the nested `src/cockpit/CLAUDE.md` keeps its sections. */
const SECTION_CITATION = /(?<!src\/cockpit\/)CLAUDE\.md[ `"]{0,3}(?:§|##)/;

/** The forms in which a hook source names a rule. */
const RULE_CITATIONS = [
  // `(?![\w-])`: a tool name such as `rules_list` after `rules_get` is not a rule name.
  /\brules_get ([a-z0-9][a-z0-9-]*)(?![\w-])/g,
  /\.minsky\/rules\/([a-z0-9][a-z0-9-]*)\.mdc/g,
  // Hyphenated only: "the `checkout` rule" names a guard's internal rule, not a rule file.
  /\bthe `([a-z0-9]+(?:-[a-z0-9]+)+)` rule\b/g,
  /\b([a-z0-9][a-z0-9-]*)\.mdc(?=`? §)/g,
];

/** Source files whose citations were reworded, with the rules each one must name. */
const EXPECTED: Record<string, string[]> = {
  "block-subagent-bypass-merge.ts": ["hook-files", "task-lifecycle-verification"],
  "bridge-memory-retirement.ts": ["work-completion"],
  "build-claim-injection-detector.ts": ["hook-files"],
  "canary-dispositions.ts": ["code-style"],
  "constructed-identifier-batch-detector.ts": ["sequence-dependent-tool-calls"],
  "consumer-account-evidence.ts": ["hook-files"],
  "drive-ready-to-implementation.ts": ["key-workflows"],
  "duplicate-check-candidate-read.ts": ["hook-observers"],
  "inject-ask-responses.ts": ["hook-files"],
  "memory-search.ts": ["work-completion"],
  "operator-deferral-detector.ts": ["hook-files"],
  "require-deploy-verification-before-merge.ts": ["terminal-command-best-practices"],
  "stamp-ask-conversation.ts": ["hook-files"],
  "truncated-outcome-read-detector.ts": ["sequence-dependent-tool-calls"],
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
  test("no hook source cites a CLAUDE.md section", () => {
    const offenders = [...sources].flatMap(([file, source]) =>
      source
        .split("\n")
        .flatMap((line, i) => (SECTION_CITATION.test(line) ? [`${file}:${i + 1}`] : []))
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

  test("each reworded source names the rule that holds its text", () => {
    const unnamed = Object.entries(EXPECTED).flatMap(([file, rules]) => {
      const cited = citedRules(sources.get(file) ?? "");
      return rules.filter((name) => !cited.includes(name)).map((name) => `${file}: ${name}`);
    });

    expect(unnamed).toEqual([]);
  });
});
