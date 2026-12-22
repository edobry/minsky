/**
 * Code examples in `.minsky/rules/` and `.minsky/skills/` against what the repository
 * accepts (mt#5838):
 * no call that `custom/no-global-module-mocks` rejects, and no import of a name the
 * imported module does not export. The teaching files are also held to
 * `custom/no-jest-patterns` and `custom/no-spy-patching`.
 *
 * The lint rule itself runs over the examples, so prose that names a banned call in
 * order to forbid it is not a finding. Two conventions for rule authors:
 *
 * - An example of what NOT to write is marked with a `// ❌` comment. The marked
 *   region runs to the next `// ✅` comment, or to the end of the code block, and is
 *   not checked.
 * - An example with a relative import names its file in a first-line comment
 *   (`// packages/domain/src/x.test.ts`), so the path can be resolved.
 */

import { describe, expect, it } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the subject is the committed rule text and the modules it names; a fixture could not show them drifting
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { Linter, type Rule } from "eslint";
import * as tsParser from "@typescript-eslint/parser";

import noGlobalModuleMocks from "../../../../eslint-rules/no-global-module-mocks.js";
import noJestPatterns from "../../../../eslint-rules/no-jest-patterns.js";
import noSpyPatching from "../../../../eslint-rules/no-spy-patching.js";

/**
 * The rules and skills that teach how to write tests. Every relative import in them must be
 * resolvable, and every recommended example must pass the lint rules on test doubles. Written as path literals so scripts/find-related-tests.ts selects this
 * test when one of them changes (mt#4224).
 */
const TEACHING_FILES = [
  "./.minsky/rules/bun-test-patterns.mdc",
  "./.minsky/rules/test-infrastructure.mdc",
  "./.minsky/rules/testing-boundaries.mdc",
  "./.minsky/rules/tests.mdc",
  "./.minsky/skills/testing-guide/SKILL.md",
  "./.minsky/skills/debug-tests/SKILL.md",
];

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const RULES_DIR = ".minsky/rules";
const SKILLS_DIR = ".minsky/skills";
const TEST_UTILS_DIR = "src/utils/test-utils";
// The rules are plain JavaScript, so their inferred `meta` is wider than ESLint's type.
const asRule = (rule: {
  meta: { messages: Record<string, string> };
  create: Rule.RuleModule["create"];
}): Rule.RuleModule => ({
  meta: { type: "problem", messages: rule.meta.messages },
  create: rule.create,
});
/** Applied to every rule and skill. */
const EVERY_FILE_RULES = { "no-global-module-mocks": asRule(noGlobalModuleMocks) };
/** Applied to the teaching files, whose recommended examples get copied. */
const TEACHING_RULES = {
  ...EVERY_FILE_RULES,
  "no-jest-patterns": asRule(noJestPatterns),
  "no-spy-patching": asRule(noSpyPatching),
};

interface CodeBlock {
  /** Line of the rule file holding the block's first line of code. */
  startLine: number;
  lines: string[];
}

function codeBlocks(markdown: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open: CodeBlock | undefined;
  let checked = false;
  markdown.split("\n").forEach((line, index) => {
    const fence = /^\s*```\s*(\S*)/.exec(line);
    if (!fence) {
      open?.lines.push(line);
    } else if (open) {
      if (checked) blocks.push(open);
      open = undefined;
    } else {
      checked = /^(ts|tsx|typescript|js|jsx|javascript)$/.test(fence[1] ?? "");
      open = { startLine: index + 2, lines: [] };
    }
  });
  return blocks;
}

/** 1-based numbers of the block lines that show what not to write. */
function wrongExampleLines(lines: string[]): Set<number> {
  const marked = new Set<number>();
  let wrong = false;
  lines.forEach((line, index) => {
    if (/\/\/.*❌/.test(line)) wrong = true;
    else if (/\/\/.*✅/.test(line)) wrong = false;
    if (wrong) marked.add(index + 1);
  });
  return marked;
}

/** 1-based line holding the character at `index`. */
function lineAt(text: string, index = 0): number {
  return 1 + [...text.matchAll(/\n/g)].filter((newline) => (newline.index ?? 0) < index).length;
}

function lintFindings(block: CodeBlock, teaching: boolean): { line: number; message: string }[] {
  const wrong = wrongExampleLines(block.lines);
  const rules = teaching ? TEACHING_RULES : EVERY_FILE_RULES;
  const messages = new Linter().verify(
    block.lines.join("\n"),
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: "module" },
        plugins: { custom: { rules } },
        rules: Object.fromEntries(Object.keys(rules).map((name) => [`custom/${name}`, "error"])),
      },
    ],
    { filename: "example.test.ts" }
  );
  if (messages.some((m) => m.fatal)) {
    // An elided fragment (`{ ... }`) does not parse, so the lint rule cannot see into it.
    // The call may be split across lines, so the whole block is matched at once.
    const text = block.lines.join("\n");
    const moduleMocks = [...text.matchAll(/\b(?:mockModule|mock\s*\.\s*module)\s*\(/g)];
    const found = moduleMocks.flatMap((match) => {
      const line = lineAt(text, match.index);
      return wrong.has(line)
        ? []
        : [{ line, message: "module mock in a fragment that does not parse" }];
    });
    // The other rules need a syntax tree, so a recommended example has to parse.
    const recommended = block.lines.some((line, index) => line.trim() && !wrong.has(index + 1));
    if (teaching && !found.length && recommended) {
      return [{ line: 1, message: "example does not parse, so it cannot be checked" }];
    }
    return found;
  }
  return messages.filter((m) => !wrong.has(m.line));
}

/** The repository file an example's import names, `null` if it should exist and does not. */
function resolveImport(specifier: string, block: CodeBlock): string | null | undefined {
  const testUtils = /utils\/test-utils(?:\/(.+))?$/.exec(specifier);
  const namedFile = /^\s*\/\/\s*((?:src|packages|tests|services)\/\S+\.tsx?)\b/.exec(
    block.lines[0] ?? ""
  )?.[1];
  let base: string;
  if (testUtils) base = join(TEST_UTILS_DIR, testUtils[1] ?? "");
  else if (specifier.startsWith(".") && namedFile) base = join(dirname(namedFile), specifier);
  else return undefined;

  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")];
  return (
    candidates.find((path) => {
      const absolute = join(REPO_ROOT, path);
      // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
      return existsSync(absolute) && statSync(absolute).isFile();
    }) ?? null
  );
}

interface AstNode {
  type: string;
  [key: string]: any;
}

function statements(source: string): AstNode[] | undefined {
  try {
    return tsParser.parse(source, { sourceType: "module", loc: true }).body as AstNode[];
  } catch {
    // intentional-swallow: elided fragments do not parse; the caller has its own check
    return undefined;
  }
}

/** Names a module exports, including `export { x as y }` re-exports. */
function exportedNames(path: string): Set<string> {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
  const source = String(readFileSync(join(REPO_ROOT, path)));
  const names = new Set<string>();
  for (const node of statements(source) ?? []) {
    if (node.type !== "ExportNamedDeclaration") continue;
    for (const specifier of node.specifiers) names.add(specifier.exported.name);
    const declaration = node.declaration as AstNode | null;
    if (declaration?.id) names.add(declaration.id.name);
    for (const variable of declaration?.declarations ?? []) names.add(variable.id.name);
  }
  return names;
}

function importFindings(
  block: CodeBlock,
  requireResolvable: boolean
): { line: number; message: string }[] {
  const wrong = wrongExampleLines(block.lines);
  const findings: { line: number; message: string }[] = [];
  // Import statements are read one at a time so an elided fragment elsewhere hides none.
  const imports = block.lines.join("\n").matchAll(/^[ \t]*import\b[^;]*?["'][^"']+["'];?/gm);
  for (const match of imports) {
    const line = lineAt(block.lines.join("\n"), match.index);
    if (wrong.has(line)) continue;
    const node = statements(match[0].trim())?.[0];
    if (node?.type !== "ImportDeclaration") continue;
    const specifier = String(node.source.value);
    const path = resolveImport(specifier, block);
    if (path === null) {
      findings.push({ line, message: `no module at "${specifier}"` });
    } else if (path === undefined) {
      if (requireResolvable && specifier.startsWith(".")) {
        findings.push({ line, message: `name the example's file to resolve "${specifier}"` });
      }
    } else {
      const exported = exportedNames(path);
      for (const imported of node.specifiers) {
        if (imported.type !== "ImportSpecifier") continue;
        if (!exported.has(imported.imported.name)) {
          findings.push({ line, message: `${path} does not export ${imported.imported.name}` });
        }
      }
    }
  }
  return findings;
}

function ruleFindings(name: string, markdown: string, teaching = false): string[] {
  return codeBlocks(markdown).flatMap((block) =>
    [...lintFindings(block, teaching), ...importFindings(block, teaching)].map(
      (f) => `${name}:${block.startLine + f.line - 1} ${f.message}`
    )
  );
}

const fenced = (...lines: string[]): string => ["```typescript", ...lines, "```"].join("\n");

describe("rule and skill code examples", () => {
  const listed = (dir: string, pattern: RegExp): string[] =>
    // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
    readdirSync(join(REPO_ROOT, dir), { recursive: true })
      .map(String)
      .filter((file) => pattern.test(file))
      .map((file) => join(dir, file));

  it("recommend nothing lint rejects and import only names that exist", () => {
    const teaching = new Set(TEACHING_FILES.map((path) => join(path)));
    const files = [...listed(RULES_DIR, /\.mdc$/), ...listed(SKILLS_DIR, /\.(md|ts)$/)];
    const findings = files.flatMap((file) => {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
      const text = String(readFileSync(join(REPO_ROOT, file)));
      // A skill written in TypeScript holds its markdown in a template literal.
      const markdown = file.endsWith(".ts") ? text.replace(/\\(`|\$)/g, "$1") : text;
      return ruleFindings(file, markdown, teaching.has(file));
    });

    expect(findings).toEqual([]);
  });

  it("reports a recommended module mock, parseable or not", () => {
    expect(ruleFindings("a.mdc", fenced('mockModule("../x", () => ({}));'))).toHaveLength(1);
    expect(ruleFindings("a.mdc", fenced('mock.module("../x", () => ({ ... }));'))).toHaveLength(1);
  });

  it("reports a call split over two lines in a fragment that does not parse", () => {
    const member = fenced("mock", '  .module("../x", () => ({ ... }));');
    const wrapper = fenced("mockModule", '("../x", () => ({ ... }));');

    expect(ruleFindings("a.mdc", member)).toEqual([
      "a.mdc:2 module mock in a fragment that does not parse",
    ]);
    expect(ruleFindings("a.mdc", wrapper)).toHaveLength(1);
    expect(ruleFindings("a.mdc", fenced("// ❌ banned", "mockModule", "({ ... });"))).toEqual([]);
  });

  it("holds a teaching file's recommended example to the rules on test doubles", () => {
    const recommended = fenced("fake.mockReturnValue(1);", 'spyOn(log, "warn");', "jest.fn();");
    const marked = fenced("// ❌ banned", "fake.mockReturnValue(1);", 'spyOn(log, "warn");');

    expect(ruleFindings("a.mdc", recommended, true)).toHaveLength(3);
    expect(ruleFindings("a.mdc", marked, true)).toEqual([]);
    expect(ruleFindings("a.mdc", recommended)).toEqual([]);
  });

  it("reports a teaching example that does not parse", () => {
    const fragment = fenced("run({ ... });");

    expect(ruleFindings("a.mdc", fragment, true)).toEqual([
      "a.mdc:2 example does not parse, so it cannot be checked",
    ]);
    expect(ruleFindings("a.mdc", fragment)).toEqual([]);
  });

  it("allows a ban stated in prose or in a marked wrong example", () => {
    const markdown = [
      "Never call `mockModule()` or `mock.module()`.",
      fenced("// ❌ banned", 'mock.module("../x", () => ({}));', "// ✅ inject", "run(fake);"),
    ].join("\n");

    expect(ruleFindings("a.mdc", markdown)).toEqual([]);
  });

  it("checks what follows the end of a marked wrong example", () => {
    const markdown = fenced("// ❌ banned", "a();", "// ✅ right", 'mockModule("../x");');

    expect(ruleFindings("a.mdc", markdown)).toHaveLength(1);
  });

  it("reports a name the module does not export and a module that is not there", () => {
    const names = fenced('import { createMock, mockModule } from "../utils/test-utils/mocking";');
    const module = fenced('import { x } from "../utils/test-utils/logger-mock";');

    expect(ruleFindings("a.mdc", names)).toEqual([
      "a.mdc:2 src/utils/test-utils/mocking.ts does not export mockModule",
    ]);
    expect(ruleFindings("a.mdc", module)).toHaveLength(1);
  });

  it("accepts a re-exported name", () => {
    const markdown = fenced('import { createMock } from "../utils/test-utils/mocking";');

    expect(ruleFindings("a.mdc", markdown)).toEqual([]);
  });
});
