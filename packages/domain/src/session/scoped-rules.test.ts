/**
 * Matching path-scoped rules to a dispatch's file list (mt#5784).
 */
import { describe, test, expect } from "bun:test";
import { createMockFs } from "../interfaces/mock-fs";
import {
  createScopedRuleLoader,
  findScopedRules,
  renderScopedRulesSection,
  type ScopedRuleLoader,
} from "./scoped-rules";
import { SCOPED_RULE_CHAR_LIMIT } from "./scoped-rule-delivery";

// The `paths` lists are the 17 rules as measured at b2ecbdc08, held here so later
// rule edits do not change what these tests assert.
const TS = "**/*.ts";
const TSX = "**/*.tsx";
const TEST_TS = "**/*.test.ts";
const TESTS_DIR = "tests/**";
const HOOKS_SOURCE = ".minsky/hooks/**";

const MEASURED_RULE_PATHS: Record<string, string[]> = {
  "bun-test-patterns.md": [TEST_TS, TESTS_DIR],
  "cli-output-design.md": ["src/adapters/cli/**"],
  "constants-management.md": [TS, TSX],
  "domain-oriented-modules.md": ["packages/domain/src/**"],
  "ensure-ascii-code-symbols.md": [
    TS,
    "**/*.js",
    TSX,
    "**/*.jsx",
    "**/*.py",
    "**/*.go",
    "**/*.java",
    "**/*.cs",
    "**/*.rb",
    "**/*.php",
    "**/*.c",
    "**/*.cpp",
    "**/*.h",
    "**/*.hpp",
  ],
  "eslint-custom-rules.md": [
    "src/adapters/shared/commands/**",
    "eslint-rules/**",
    HOOKS_SOURCE,
    "packages/domain/src/configuration/**",
  ],
  "guard-feedback-authoring.md": [HOOKS_SOURCE],
  "hook-observers.md": [HOOKS_SOURCE, ".claude/hooks/**"],
  "meaningful-output-principles.md": ["src/adapters/**"],
  "meta-cognitive-boundary-protocol.md": [TS, TSX],
  "migration-authoring.md": [
    "packages/domain/src/storage/migrations/**",
    "packages/domain/src/storage/schemas/**",
  ],
  "skill-authoring.md": [".minsky/skills/**", ".claude/skills/**"],
  "test-expectations.md": [TEST_TS, TESTS_DIR],
  "test-infrastructure.md": [TEST_TS],
  "testing-boundaries.md": [TEST_TS, TESTS_DIR],
  "testing-standards.md": [TEST_TS],
  "tests.md": [TEST_TS, "**/*.test.tsx", "**/*.test.js", TESTS_DIR],
};

const MEASURED_TEST_FILE_RULES = [
  "bun-test-patterns",
  "constants-management",
  "domain-oriented-modules",
  "ensure-ascii-code-symbols",
  "meta-cognitive-boundary-protocol",
  "test-expectations",
  "test-infrastructure",
  "testing-boundaries",
  "testing-standards",
  "tests",
];

const MEASURED_MIGRATION_RULES = ["domain-oriented-modules", "migration-authoring"];

const MEASURED_HOOK_FILE_RULES = [
  "constants-management",
  "ensure-ascii-code-symbols",
  "eslint-custom-rules",
  "guard-feedback-authoring",
  "hook-observers",
  "meta-cognitive-boundary-protocol",
];

/** A compiled rule file: frontmatter `paths` plus a body. */
function ruleFile(paths: string[], body = "# Rule\n"): string {
  return `---\npaths: ${JSON.stringify(paths)}\n---\n${body}`;
}

/**
 * In-memory loader. A value is a `paths` list, raw file text, or an Error to
 * throw on read.
 */
function fakeRuleLoader(
  files: Record<string, string[] | string | Error>,
  options: { existing?: string[] } = {}
): ScopedRuleLoader {
  return {
    listRuleFiles: () => Object.keys(files),
    readRuleFile: (_sessionDir, name) => {
      const entry = files[name];
      if (entry === undefined) throw new Error(`ENOENT: ${name}`);
      if (entry instanceof Error) throw entry;
      return Array.isArray(entry) ? ruleFile(entry) : entry;
    },
    fileExists: (_sessionDir, relativePath) => (options.existing ?? []).includes(relativePath),
  };
}

const COCKPIT_GUIDE = "src/cockpit/CLAUDE.md";
const WHY_LINE = "Rules tied to a file come with the answer";
const BY_HAND = "Where no rule comes, check `.claude/rules/` by hand";

/** The paragraph every variant of the section opens with. */
const delivery = (verb: "editing" | "reviewing") =>
  "Rules tied to a file come with the answer when you read, write, edit or search-and-replace it through Minsky's file tools. " +
  `A rule over ${SCOPED_RULE_CHAR_LIMIT.toLocaleString("en-US")} characters comes as name, first sentence and path only: read it at that path before ${verb} the file. ` +
  "A search gives a pointer only: open the rules it names. " +
  "The shell and `session_exec` bring no rules. " +
  "Native tools bring them only in the checkout the chat started in. " +
  `${BY_HAND} for rules whose \`paths\` match the file, before ${verb} it. ` +
  "Minsky's tools deliver no nested CLAUDE.md: look in the file's folders.";
const ROOT = "/sessions/abc";
const TEST_FILE = "packages/domain/src/session/presence-activity.test.ts";
const MIGRATION = "packages/domain/src/storage/migrations/pg/0007_bitter_mach_iv.sql";
const HOOK_FILE = ".minsky/hooks/task-statuses.ts";

const measured = fakeRuleLoader(MEASURED_RULE_PATHS);
const rulePaths = (names: string[]) => names.map((n) => `.claude/rules/${n}.md`);
const rulesFor = (...scope: string[]) => findScopedRules(ROOT, scope, measured)?.rules;

describe("findScopedRules — agreement with the client (measured in mt#5570)", () => {
  test("a test file gets exactly the 10 measured rules", () => {
    expect(rulesFor(TEST_FILE)).toEqual(rulePaths(MEASURED_TEST_FILE_RULES));
    expect(MEASURED_TEST_FILE_RULES).toHaveLength(10);
  });

  test("a migration gets exactly the 2 measured rules", () => {
    expect(rulesFor(MIGRATION)).toEqual(rulePaths(MEASURED_MIGRATION_RULES));
    expect(MEASURED_MIGRATION_RULES).toHaveLength(2);
  });

  test("a hook file under a dot folder gets exactly the 6 measured rules", () => {
    expect(rulesFor(HOOK_FILE)).toEqual(rulePaths(MEASURED_HOOK_FILE_RULES));
    expect(MEASURED_HOOK_FILE_RULES).toHaveLength(6);
  });
});

describe("findScopedRules — scope handling", () => {
  test("several files sharing a rule list it once", () => {
    const rules = rulesFor(TEST_FILE, MIGRATION, HOOK_FILE) ?? [];
    expect(rules.filter((r) => r.endsWith("/domain-oriented-modules.md"))).toHaveLength(1);
    expect(new Set(rules).size).toBe(rules.length);
  });

  test("no match lists nothing", () => {
    expect(rulesFor("docs/architecture.md")).toEqual([]);
  });

  test("absolute paths inside the workspace match like relative ones", () => {
    expect(rulesFor(`${ROOT}/${MIGRATION}`)).toEqual(rulePaths(MEASURED_MIGRATION_RULES));
    expect(rulesFor(`./${MIGRATION}`)).toEqual(rulePaths(MEASURED_MIGRATION_RULES));
  });

  test("an absolute path outside the workspace matches nothing", () => {
    expect(rulesFor(`/elsewhere/${TEST_FILE}`)).toEqual([]);
  });

  test("a literal [ escaped in a pattern matches only the bracketed folder", () => {
    const loader = fakeRuleLoader({ "route.md": ["app/\\[id]/**"] });
    expect(findScopedRules(ROOT, ["app/[id]/page.tsx"], loader)?.rules).toEqual([
      ".claude/rules/route.md",
    ]);
    expect(findScopedRules(ROOT, ["app/i/page.tsx"], loader)?.rules).toEqual([]);
  });

  test("a rule with no paths list is not listed", () => {
    const loader = fakeRuleLoader({ "always.md": "# Always loaded\n" });
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([]);
  });
});

describe("findScopedRules — nested CLAUDE.md", () => {
  const loader = fakeRuleLoader(MEASURED_RULE_PATHS, {
    existing: ["CLAUDE.md", COCKPIT_GUIDE],
  });

  test("lists a CLAUDE.md in a parent folder of a scope file, once", () => {
    const found = findScopedRules(
      ROOT,
      ["src/cockpit/web/a.tsx", "src/cockpit/routes/b.ts"],
      loader
    );
    expect(found?.claudeMdFiles).toEqual([COCKPIT_GUIDE]);
  });

  test("never lists the root CLAUDE.md", () => {
    expect(findScopedRules(ROOT, ["package.json"], loader)?.claudeMdFiles).toEqual([]);
  });
});

describe("findScopedRules — missing and unreadable input", () => {
  const missing = { ...fakeRuleLoader({}), listRuleFiles: () => null };
  const empty = fakeRuleLoader({}, { existing: [COCKPIT_GUIDE] });

  test("a missing rules folder yields no section", () => {
    expect(findScopedRules(ROOT, [TEST_FILE], missing)).toBeNull();
    expect(renderScopedRulesSection(ROOT, [TEST_FILE], false, missing)).toBe("");
    expect(renderScopedRulesSection(ROOT, undefined, false, missing)).toBe("");
  });

  test("an empty rules folder still gives the reminder and nested CLAUDE.md", () => {
    const scoped = renderScopedRulesSection(ROOT, ["src/cockpit/web/a.tsx"], false, empty);
    expect(scoped).toContain(`- ${COCKPIT_GUIDE}`);
    expect(renderScopedRulesSection(ROOT, undefined, false, empty)).toContain(WHY_LINE);
  });

  test("an unreadable rule file is reported as unread", () => {
    const loader = fakeRuleLoader({ "locked.md": new Error("EACCES") });
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.unread).toEqual([".claude/rules/locked.md"]);
  });

  test("malformed frontmatter is reported as unread every time", () => {
    const loader = fakeRuleLoader({ "bad.md": "---\npaths: [unclosed\n---\nbody\n" });
    const read = () => findScopedRules(ROOT, [TEST_FILE], loader)?.unread;
    expect(read()).toEqual([".claude/rules/bad.md"]);
    // gray-matter caches by content unless given options; the second read must agree.
    expect(read()).toEqual([".claude/rules/bad.md"]);
  });

  const unlistable = {
    ...fakeRuleLoader({}),
    listRuleFiles: (): string[] => {
      throw new Error("EACCES");
    },
  };

  test("a rules folder that cannot be listed is named, scoped or not", () => {
    for (const scope of [[TEST_FILE], undefined]) {
      const section = renderScopedRulesSection(ROOT, scope, false, unlistable);
      expect(section).toContain("- .claude/rules/");
    }
  });

  test("with no scope, no rule file is read", () => {
    const read: string[] = [];
    const loader = {
      ...fakeRuleLoader({ "locked.md": new Error("EACCES") }),
      readRuleFile: (_dir: string, name: string): string => {
        read.push(name);
        throw new Error("EACCES");
      },
    };
    const section = renderScopedRulesSection(ROOT, undefined, false, loader);
    expect(read).toEqual([]);
    expect(section).not.toContain("locked.md");
  });

  test("unread files are named, and nothing-matches is not claimed flatly", () => {
    const loader = fakeRuleLoader({ "locked.md": new Error("EACCES") });
    const section = renderScopedRulesSection(ROOT, [TEST_FILE], false, loader);
    expect(section).toContain("- .claude/rules/locked.md");
    expect(section).not.toContain("No rule or nested CLAUDE.md matches");
    expect(section).toContain("Nothing that could be read matches");
  });
});

describe("createScopedRuleLoader — the filesystem loader", () => {
  const loaderOver = (files: Record<string, string>, directories: string[]) => {
    const fs = createMockFs(files, new Set(directories));
    return createScopedRuleLoader({
      existsSync: (path) => fs.files.has(path) || fs.directories.has(path),
      readdirSync: (dir) =>
        [...fs.files.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1)),
      readTextFileSync: (path) => fs.files.get(path) ?? "",
    });
  };

  test("returns null for a missing folder and [] for one with no rule files", () => {
    expect(loaderOver({}, []).listRuleFiles(ROOT)).toBeNull();
    expect(loaderOver({}, [`${ROOT}/.claude/rules`]).listRuleFiles(ROOT)).toEqual([]);
  });

  test("lists only markdown files and reads them from the rules folder", () => {
    const loader = loaderOver(
      {
        [`${ROOT}/.claude/rules/b.md`]: ruleFile(["**/*.ts"]),
        [`${ROOT}/.claude/rules/a.md`]: ruleFile(["docs/**"]),
        [`${ROOT}/.claude/rules/notes.txt`]: "x",
      },
      []
    );
    expect(loader.listRuleFiles(ROOT)).toEqual(["a.md", "b.md"]);
    expect(findScopedRules(ROOT, ["x.ts"], loader)?.rules).toEqual([".claude/rules/b.md"]);
  });
});

describe("renderScopedRulesSection", () => {
  test("names matches without copying rule bodies", () => {
    const loader = fakeRuleLoader({ "a.md": ruleFile(["**/*.ts"], "SECRET RULE BODY") });
    const section = renderScopedRulesSection(ROOT, ["x.ts"], false, loader);
    expect(section).toContain("- .claude/rules/a.md");
    expect(section).not.toContain("SECRET RULE BODY");
    expect(section).toContain(WHY_LINE);
    expect(section).toContain("before editing");
    expect(section).toContain(BY_HAND);
  });

  test("says which routes bring rules and which do not", () => {
    const section = renderScopedRulesSection(ROOT, undefined, false, measured);
    expect(section).toContain(delivery("editing"));
    expect(section).not.toContain("do not load on their own");
  });

  test("says the same when it lists files, worded for the kind of dispatch", () => {
    const listed = renderScopedRulesSection(ROOT, [TEST_FILE], false, measured);
    expect(listed).toContain(delivery("editing"));
    const reviewed = renderScopedRulesSection(ROOT, [TEST_FILE], true, measured);
    expect(reviewed).toContain(delivery("reviewing"));
  });

  test("with no scope, names no rule file", () => {
    const section = renderScopedRulesSection(ROOT, undefined, false, measured);
    expect(section).toContain(WHY_LINE);
    expect(section).toContain("`.claude/rules/`");
    expect(section).not.toContain(".md\n- ");
    expect(section).not.toContain("testing-standards");
  });

  test("a read-only dispatch is worded for reading", () => {
    const section = renderScopedRulesSection(ROOT, [TEST_FILE], true, measured);
    expect(section).toContain("testing-standards.md");
    expect(section).not.toContain("editing");
  });
});
