/**
 * Matching path-scoped rules to a dispatch's file list (mt#5784).
 */
import { describe, test, expect } from "bun:test";
import { assembleShortText, SHORT_TEXT_SOURCE } from "../compile/short-text";
import { SHORT_TEXT_SCOPES } from "../compile/short-text-scopes";
import { createMockFs } from "../interfaces/mock-fs";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import {
  createScopedRuleLoader,
  findScopedRules,
  renderScopedRulesSection,
  scopedRulePath,
  type ScopedRuleLoader,
} from "./scoped-rules";
import {
  createMemoryShownStore,
  createScopedRuleDelivery,
  SCOPED_RULE_CHAR_LIMIT,
} from "./scoped-rule-delivery";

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
  const loaderOver = (
    files: Record<string, string>,
    directories: string[],
    unreadable?: string,
    sourceCheckout = false
  ) => {
    const fs = createMockFs(files, new Set(directories));
    return createScopedRuleLoader(
      {
        existsSync: (path) => fs.files.has(path) || fs.directories.has(path),
        readdirSync: (dir) =>
          [...fs.files.keys()]
            .filter((path) => path.startsWith(`${dir}/`))
            .map((path) => path.slice(dir.length + 1)),
        readTextFileSync: (path) => {
          if (path === unreadable) throw new Error("EACCES");
          return fs.files.get(path) ?? "";
        },
      },
      () => sourceCheckout
    );
  };

  const sourceDir = ".minsky/rules";
  const guide = `${ROOT}/AGENTS.md`;
  const listed = (name: string) => `- \`${sourceDir}/${name}.mdc\``;
  const matching = `---\ndescription: Tests\nglobs: "${TEST_TS}"\nalwaysApply: false\n---\nTest it.\n`;
  const heading = "## File-specific rules";
  const end = "<!-- End of Minsky file-specific rules -->";

  const project = `${ROOT}/.minsky/config.yaml`;
  const codex = "compile:\n  targets: [codex-skills, agents.md]\n";
  const skillsOnly = "compile: {targets: [codex-skills]}";
  const shortOnly = "compile: {targets: [agents.md], shortText: true}";
  const localRule = `${ROOT}/${sourceDir}/local.mdc`;

  test("a fresh Codex clone without the ignored guide still delivers selected file rules", () => {
    const tiered = (tier: string) =>
      matching.replace("description:", `tier: ${tier}\ndescription:`);
    const loader = loaderOver(
      {
        [project]: `${codex}rules:\n  disabled: [local, mandatory]\n  presets: [style]\n  rung: T0\n`,
        [localRule]: matching,
        [`${ROOT}/${sourceDir}/mandatory.mdc`]: tiered("base"),
        [`${ROOT}/${sourceDir}/chosen.mdc`]: tiered("style"),
        [`${ROOT}/${sourceDir}/later.mdc`]: tiered("style").replace(
          "tier:",
          "minimumRung: T3\ntier:"
        ),
        // Opinionated rules default on along with base, style needs explicit selection.
        [`${ROOT}/${sourceDir}/default.mdc`]: tiered("opinionated"),
        [`${ROOT}/${sourceDir}/both.mdc`]: matching,
        [`${ROOT}/${sourceDir}/both/rule.ts`]: "throw new Error()",
        [`${ROOT}/${sourceDir}/nested/other.mdc`]: matching,
        [`${ROOT}/${sourceDir}/all.mdc`]: matching.replace("false", "true"),
      },
      []
    );
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([
      `${sourceDir}/chosen.mdc`,
      `${sourceDir}/default.mdc`,
      `${sourceDir}/mandatory.mdc`,
    ]);
    expect(findScopedRules(ROOT, ["other.md"], loader)?.rules).toEqual([]);
    expect(renderScopedRulesSection(ROOT, [TEST_FILE], true, loader)).not.toContain(
      "listed in `AGENTS.md`"
    );
  });

  test("source delivery in a fresh clone requires an explicit Codex rules target", () => {
    for (const config of [
      skillsOnly,
      "compile: {targets: [agents.md, claude-rules]}",
      shortOnly,
      "compile: {targets: agents.md}",
      "compile: {targets: [agents.md, unknown]}",
      "compile: [broken",
    ]) {
      const loader = loaderOver({ [project]: config, [localRule]: matching }, []);
      expect(loader.listRuleFiles(ROOT)).toBeNull();
    }
    const owned = loaderOver(
      { [project]: codex, [guide]: "Keep mine.", [localRule]: matching },
      []
    );
    expect(owned.listRuleFiles(ROOT)).toBeNull();
  });

  test("a fresh clone without selection keeps all unambiguous matching markdown sources", () => {
    const loader = loaderOver({ [project]: codex, [localRule]: matching }, []);
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([`${sourceDir}/local.mdc`]);
  });

  test("Codex keeps matching rules across a change of guide and regeneration", () => {
    const source = ["BASE", "CLAUDE", "CODEX"]
      .map((part) => `<!-- ${part} START -->\n${part}.\n<!-- ${part} END -->\n`)
      .join("");
    const index = [MONOLITHIC_GENERATED_BANNER, heading, listed("local"), end].join("\n");
    const short = assembleShortText(source, "codex");
    const mixed = shortOnly.replace("true", "codex");
    const matches = (config: string, text?: string) => {
      const loader = loaderOver(
        {
          [project]: config,
          [localRule]: matching,
          [`${ROOT}/${SHORT_TEXT_SOURCE}`]: source,
          ...(text === undefined ? {} : { [guide]: text }),
        },
        []
      );
      return findScopedRules(ROOT, [TEST_FILE], loader)?.rules ?? [];
    };
    const expected = [`${sourceDir}/local.mdc`];
    expect(matches(codex, index)).toEqual(expected);
    expect(matches(mixed, index)).toEqual(expected);
    expect(matches(mixed)).toEqual(expected);
    expect(matches(mixed, short)).toEqual(expected);
    expect(matches(mixed, `${short}Mine.`)).toEqual([]);
    expect(matches(`${mixed}\nrules: {disabled: [local]}`, short)).toEqual([]);
  });

  test("a stale guide cannot reactivate a disabled rule or an excluded output", () => {
    const index = [MONOLITHIC_GENERATED_BANNER, heading, listed("local"), end].join("\n");
    const withGuide = (config: string) =>
      loaderOver({ [project]: config, [localRule]: matching, [guide]: index }, []);
    expect(findScopedRules(ROOT, [TEST_FILE], withGuide(codex))?.rules).toEqual([
      `${sourceDir}/local.mdc`,
    ]);
    for (const config of [`${codex}rules:\n  disabled: [local]\n`, skillsOnly, shortOnly]) {
      expect(findScopedRules(ROOT, [TEST_FILE], withGuide(config))?.rules ?? []).toEqual([]);
    }
  });

  test("uses the final generated list even if a rule quotes a similar heading", () => {
    const loader = loaderOver(
      {
        [guide]: [
          MONOLITHIC_GENERATED_BANNER,
          heading,
          listed("disabled"),
          "## More instructions",
          heading,
          listed("ui tests"),
          end,
        ].join("\n"),
        [`${ROOT}/${sourceDir}/disabled.mdc`]: matching,
        [`${ROOT}/${sourceDir}/ui tests.mdc`]: matching,
      },
      []
    );
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([
      `${sourceDir}/ui tests.mdc`,
    ]);
  });

  const manualFile = "manual.md";
  const manualRule = `.claude/rules/${manualFile}`;

  // mt#6670: the long Claude guide keeps these four out of .claude/rules.
  // A short AGENTS.md also has no source index, even when it is Minsky's own.
  describe("Codex file answers with the short guide", () => {
    const claude = `${ROOT}/.claude/rules`;
    const sources = `${ROOT}/${sourceDir}`;
    const config = "compile: {shortText: codex, targets: [agents.md]}";
    const mixed = "compile: {shortText: codex, targets: [agents.md, claude.md, claude-rules]}";
    const source = ["BASE", "CLAUDE", "CODEX"]
      .map((part) => `<!-- ${part} START -->\n${part}.\n<!-- ${part} END -->\n`)
      .join("");
    const scopes = `${ROOT}/${SHORT_TEXT_SCOPES}`;
    const panel = "src/cockpit/panel.ts";
    const safety = "operational-safety-dry-run-first";
    const moved = {
      "code-style": [TS, TSX, "**/*.js"],
      "key-architecture": ["src/**", "packages/**"],
      [safety]: ["scripts/**"],
      "terminology-workspace-conversation": ["src/cockpit/**", "docs/**"],
    };
    const ordinary = "ordinary";
    const body = (name: string, globs: string[] = [], always = true) =>
      [
        "---",
        `description: ${name}`,
        `alwaysApply: ${always}`,
        `globs: ${JSON.stringify(globs)}`,
        "---",
        `${name}.`,
        "",
      ].join("\n");
    const compiled = ruleFile([TS], `${MONOLITHIC_GENERATED_BANNER}\n\nCompiled only.\n`);
    const forbidden = "throw new Error('never run')";
    const shortGuide = assembleShortText(source, "codex");
    const files: Record<string, string> = {
      [project]: config,
      [`${ROOT}/${SHORT_TEXT_SOURCE}`]: source,
      [scopes]: JSON.stringify({ scopes: moved }),
      [guide]: shortGuide,
      ...Object.fromEntries(Object.keys(moved).map((id) => [`${sources}/${id}.mdc`, body(id)])),
      [`${sources}/${safety}.mdc`]: body(safety, ["src/**/*.ts", "**/package.json"]),
      [`${sources}/${ordinary}.mdc`]: body(ordinary, [TS, "!**/*.test.ts"], false),
      [`${sources}/other.mdc`]: body("other", [TS]),
    };
    function deliveryFor(input: Record<string, string>, checkout = false, unreadable?: string) {
      return createScopedRuleDelivery({
        loader: loaderOver(input, [claude, sources], unreadable, checkout),
        store: createMemoryShownStore(),
        now: () => 1000,
        disabled: () => false,
      });
    }
    const request = (path: string) => ({
      sessionDir: ROOT,
      files: [path],
      mode: "full" as const,
      caller: undefined,
      view: "codex" as const,
    });
    const expected = [...Object.keys(moved), ordinary].sort();

    test.each(["generated", "fresh", "mixed", "checkout", "shared switch"])(
      "delivers selected sources exactly once in a %s project",
      (kind) => {
        const input = { ...files };
        if (kind === "fresh") delete input[guide];
        if (kind === "mixed" || kind === "checkout") input[project] = mixed;
        if (kind === "shared switch") input[project] = shortOnly;
        const delivery = deliveryFor(input, kind === "checkout");

        const result = delivery.deliver(request(panel));
        expect(result?.rules.map((entry) => entry.name)).toEqual(expected);
        expect(result?.rules.map((entry) => entry.content)).toEqual(expected.map((id) => `${id}.`));
        expect(delivery.deliver(request(panel))).toBeNull();
      }
    );

    test("retains existing globs, applies new ones, and respects exclusions", () => {
      const names = (path: string) =>
        deliveryFor(files)
          .deliver(request(path))
          ?.rules.map((entry) => entry.name);
      expect(names("scripts/build.sh")).toEqual([safety]);
      expect(names("package.json")).toEqual([safety]);
      expect(names("docs/readme.md")).toEqual(["terminology-workspace-conversation"]);
      expect(names("lib/check.test.ts")).toEqual(["code-style"]);
      expect(names("README.md")).toBeUndefined();
      expect(names(`../${panel}`)).toBeUndefined();
    });

    test.each([true, false])("keeps both callers' first answers (Codex first %p)", (codexFirst) => {
      const delivery = deliveryFor(
        { ...files, [project]: mixed, [`${claude}/${ordinary}.md`]: compiled },
        true
      );

      for (const codexView of [codexFirst, !codexFirst]) {
        const call = codexView ? request(panel) : { ...request(panel), view: undefined };
        const rules = delivery.deliver(call)?.rules;
        expect(rules?.map((r) => r.name)).toEqual(codexView ? expected : [ordinary]);
        expect(rules?.find((r) => r.name === ordinary)?.path).toBe(
          codexView ? `${sourceDir}/${ordinary}.mdc` : `.claude/rules/${ordinary}.md`
        );
        expect(delivery.deliver(call)).toBeNull();
      }
    });

    test("a long guide keeps the mixed checkout on its compiled rules", () => {
      const delivery = deliveryFor({
        ...files,
        [project]: mixed.replace("shortText: codex", "shortText: false"),
        [`${claude}/${ordinary}.md`]: compiled,
      });
      const rules = delivery.deliver(request(panel))?.rules;
      expect(rules?.map((r) => r.path)).toEqual([`.claude/rules/${ordinary}.md`]);
    });

    test("the independent Codex view never takes overrides from a partial Claude folder", () => {
      const partial = `${claude}/partial.md`;
      const input = {
        [project]: mixed,
        [guide]: shortGuide,
        [`${ROOT}/${SHORT_TEXT_SOURCE}`]: source,
        [scopes]: JSON.stringify({ scopes: { [safety]: moved[safety] } }),
        [`${sources}/${safety}.mdc`]: body(safety),
        [`${sources}/ordinary.mdc`]: body(ordinary, [TS], false),
        [`${claude}/ordinary.md`]: ruleFile([TS], "Manual."),
        [partial]: compiled,
      };
      const loader = loaderOver(input, [claude, sources], partial, true);
      const unread: string[] = [];

      const names = loader.listCodexSources?.(ROOT, unread);

      expect(names?.map(scopedRulePath)).toEqual([
        `${sourceDir}/${safety}.mdc`,
        `${sourceDir}/ordinary.mdc`,
      ]);
      expect(unread).toEqual([]);
    });

    test("the independent Codex view distinguishes a long guide from restricted sources", () => {
      const sourcesFor = (overrides: Record<string, string>) =>
        loaderOver({ ...files, ...overrides }, [sources]).listCodexSources?.(ROOT, []);

      expect(sourcesFor({ [project]: codex })).toBeNull();
      expect(sourcesFor({ [guide]: "Foreign." })).toEqual([]);
      expect(sourcesFor({ [scopes]: "scopes: {code-style: 3}" })).toEqual([]);
    });

    test("a checkout without the generated folder never starts a compile for short Codex", () => {
      const input = { ...files, [project]: mixed };
      delete input[guide];
      const loader = loaderOver(input, [sources], undefined, true);
      const generated: string[] = [];
      const delivery = createScopedRuleDelivery({
        loader,
        store: createMemoryShownStore(),
        now: () => 1000,
        disabled: () => false,
        generateRules: async (dir) => {
          generated.push(dir);
          return { ok: true, detail: "" };
        },
      });

      const rules = delivery.deliver(request(panel))?.rules;
      expect(rules?.map((r) => r.name)).toEqual(expected);
      expect(generated).toEqual([]);
    });

    test("keeps manual overrides but omits unindexed generated modules in mixed targets", () => {
      const input = {
        ...files,
        [`${claude}/code-style.md`]: ruleFile([TS], "Manual."),
        [`${claude}/module.md`]: compiled,
        [`${claude}/stale.md`]: compiled,
        [`${claude}/disabled.md`]: compiled,
        // A same-name module can have changed since Claude generated its Markdown.
        [`${sources}/module/rule.ts`]: forbidden,
        [`${sources}/disabled/rule.ts`]: forbidden,
        [`${sources}/ambiguous.mdc`]: body("ambiguous", [TS], false),
        [`${sources}/ambiguous/rule.ts`]: forbidden,
        [`${claude}/ambiguous.md`]: compiled,
      };
      for (const setting of [config, mixed]) {
        const delivery = deliveryFor({
          ...input,
          [project]: `${setting}\nrules: {disabled: [disabled, key-architecture, ordinary]}`,
        });
        const result = delivery.deliver(request(panel));
        expect(result?.rules.map((entry) => entry.path).sort()).toEqual([
          ".claude/rules/code-style.md",
          `${sourceDir}/${safety}.mdc`,
          `${sourceDir}/terminology-workspace-conversation.mdc`,
        ]);
        expect(result?.rules.find((entry) => entry.name === "code-style")?.content).toBe("Manual.");
      }
    });

    test.each(["generated", "fresh", "mixed"])(
      "keeps eligible Markdown in a %s project without a moved-scope manifest",
      (kind) => {
        const setting = kind === "mixed" ? mixed : config;
        const input: Record<string, string> = {
          ...files,
          [project]: `${setting}\nrules: {disabled: [disabled]}`,
          [`${sources}/disabled.mdc`]: body("disabled", [TS], false),
        };
        delete input[scopes];
        if (kind === "fresh") delete input[guide];

        const delivered = deliveryFor(input).deliver(request(panel));

        expect(delivered?.rules.map((entry) => entry.path)).toEqual([`${sourceDir}/ordinary.mdc`]);
        expect(deliveryFor(input).deliver(request("lib/check.test.ts"))).toBeNull();
      }
    );

    test("keeps the moved scopes beside a short Codex module index", () => {
      const modulePath = `${sourceDir}/backend/rule.ts`;
      const index = [
        shortGuide,
        heading,
        listed(ordinary),
        `- \`${modulePath}\` globs \`["src/**/*.ts","!**/*.test.ts"]\``,
        end,
        "",
      ].join("\n");
      const input: Record<string, string> = {
        ...files,
        [guide]: index,
        [`${ROOT}/${modulePath}`]: forbidden,
      };
      const delivered = deliveryFor(input).deliver(request(panel));
      expect(delivered?.rules.map((rule) => rule.name).sort()).toEqual(
        [...expected, "backend"].sort()
      );
      const pointer = delivered?.rules.find((rule) => rule.name === "backend");
      expect(pointer?.path).toBe(modulePath);
      expect(pointer?.content).toBeUndefined();

      delete input[scopes];
      const indexed = deliveryFor(input).deliver(request(panel));
      expect(indexed?.rules.map((rule) => rule.path).sort()).toEqual([
        modulePath,
        `${sourceDir}/ordinary.mdc`,
      ]);
      expect(indexed?.rules.find((rule) => rule.name === "backend")?.content).toBeUndefined();
    });

    test("keeps an owned long index until the short guide replaces it", () => {
      const index = [MONOLITHIC_GENERATED_BANNER, heading, listed(ordinary), end].join("\n");
      const existing = { ...files, [guide]: index };
      const active = deliveryFor(existing).deliver(request(panel));
      expect(active?.rules.map((rule) => rule.name)).toEqual([ordinary]);

      const disabled = deliveryFor({
        ...existing,
        [project]: `${config}\nrules: {disabled: [ordinary]}`,
      });
      expect(disabled.deliver(request(panel))?.rules ?? []).toEqual([]);
    });

    test("keeps only manual overrides for malformed inputs or stale guides", () => {
      const manual = { [`${claude}/${manualFile}`]: ruleFile([TS], "Manual.") };
      const invalidInputs: Record<string, string>[] = [
        { [guide]: "Foreign." },
        { [guide]: `${MONOLITHIC_GENERATED_BANNER}\n\nOld generated guide.\n` },
        { [project]: `${config}\nrules: {disabled: ordinary}` },
        { [project]: `${config}\nrules: {rung: INVALID}` },
        { [project]: `${config}\nrules: {selection: {disabled: [ordinary]}}` },
        { [project]: "compile: {targets: [agents.md, unknown], shortText: codex}" },
        { [project]: "compile: {targets: [codex-skills], shortText: codex}" },
        { [scopes]: "scopes: {code-style: 3}" },
        { [`${ROOT}/${SHORT_TEXT_SOURCE}`]: "missing markers" },
      ];
      for (const invalid of invalidInputs) {
        const delivery = deliveryFor({ ...files, ...manual, ...invalid });
        expect(delivery.deliver(request(panel))?.rules.map((r) => r.path)).toEqual([manualRule]);
      }
    });
  });

  test("a stale generated Claude rule cannot mask or restore a Codex-only rule", () => {
    const claude = `${ROOT}/.claude/rules`;
    const load = (config: string, pattern: string) =>
      loaderOver(
        {
          [guide]: [MONOLITHIC_GENERATED_BANNER, heading, listed("local"), end].join("\n"),
          [project]: config,
          [localRule]: matching,
          [`${claude}/local.md`]: ruleFile([pattern], `${MONOLITHIC_GENERATED_BANNER}\n\nStale`),
          [`${claude}/${manualFile}`]: ruleFile([TEST_TS]),
        },
        [claude, `${ROOT}/${sourceDir}`]
      );
    const active = load(codex, "docs/**");
    expect(findScopedRules(ROOT, [TEST_FILE], active)?.rules).toEqual([
      manualRule,
      `${sourceDir}/local.mdc`,
    ]);
    const disabled = load(`${codex}rules:\n  disabled: [local]\n`, TEST_TS);
    expect(findScopedRules(ROOT, [TEST_FILE], disabled)?.rules).toEqual([manualRule]);
  });

  test("Codex-only output never falls back to old generated Claude files if sources disappear or short text is selected", () => {
    const claude = `${ROOT}/.claude/rules`;
    const old = ruleFile([TEST_TS], `${MONOLITHIC_GENERATED_BANNER}\n\nStale`);
    const examples: Record<string, string>[] = [
      { [project]: codex },
      { [project]: shortOnly, [localRule]: matching },
      { [project]: shortOnly.replace("true", "codex"), [localRule]: matching },
      { [project]: skillsOnly, [localRule]: matching },
    ];
    for (const files of examples) {
      const loader = loaderOver(
        {
          ...files,
          [`${claude}/local.md`]: old,
          [`${claude}/kept.md`]: ruleFile([TEST_TS]),
        },
        [claude]
      );
      // Codex-only short text still selects local.mdc. The old generated copy stays excluded.
      const expected = [".claude/rules/kept.md"];
      if (files[project] === shortOnly.replace("true", "codex")) {
        expected.push(`${sourceDir}/local.mdc`);
      }
      expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual(expected);
    }
  });

  test("an unreadable guide cannot restore excluded Claude output or hide a handwritten rule", () => {
    const claude = `${ROOT}/.claude/rules`;
    const files = {
      [guide]: MONOLITHIC_GENERATED_BANNER,
      [localRule]: matching,
      [`${claude}/local.md`]: ruleFile([TEST_TS], `${MONOLITHIC_GENERATED_BANNER}\n\nStale`),
      [`${claude}/${manualFile}`]: ruleFile([TEST_TS]),
    };
    const dirs = [claude, `${ROOT}/${sourceDir}`];
    const excluded = loaderOver(
      { ...files, [project]: `${codex}rules:\n  disabled: [local]\n` },
      dirs,
      guide
    );
    expect(findScopedRules(ROOT, [TEST_FILE], excluded)?.rules).toEqual([manualRule]);
    expect(excluded.listRuleFiles(ROOT)).toEqual([manualFile]);
    // Without a declared target or readable index, the Claude folder remains authoritative.
    expect(loaderOver(files, dirs, guide).listRuleFiles(ROOT)).toEqual(["local.md", manualFile]);
  });

  test.each(["unreadable override", "malformed override", "malformed sibling"])(
    "a valid Codex rule survives bad input and both consumers name the failure (%s)",
    (mode) => {
      const claude = `${ROOT}/.claude/rules`;
      const broken =
        mode === "malformed sibling" ? `${sourceDir}/broken.mdc` : ".claude/rules/local.md";
      const path = `${ROOT}/${broken}`;
      const loader = loaderOver(
        {
          [project]: codex,
          [localRule]: matching,
          [path]: "---\npaths: [broken\n---\nBad.",
        },
        [claude],
        mode === "unreadable override" ? path : undefined
      );
      const found = findScopedRules(ROOT, [TEST_FILE], loader);
      expect(found?.rules).toEqual([`${sourceDir}/local.mdc`]);
      expect(found?.unread).toEqual([broken]);

      const delivery = createScopedRuleDelivery({
        loader,
        store: createMemoryShownStore(),
        now: () => 9000000,
        disabled: () => false,
      });
      // A second conversation reuses the parsed rules without suppressing the match.
      for (const digit of ["1", "2"]) {
        const id = digit.repeat(8);
        const caller = `com.anthropic.claude-code:conv:${id}-1111-4111-8111-111111111111`;
        const result = delivery.deliver({
          sessionDir: ROOT,
          files: [TEST_FILE],
          caller,
          mode: "full",
        });
        expect(result?.rules.map((rule) => rule.content)).toEqual(["Test it."]);
        expect(result?.note).toContain(broken);
      }
    }
  );

  test("a handwritten override can quote the generated marker in its body", () => {
    const claude = `${ROOT}/.claude/rules`;
    const manual = ruleFile([TEST_TS], `# Example\n\n${MONOLITHIC_GENERATED_BANNER}\n`);
    const loader = loaderOver(
      {
        [project]: codex,
        [localRule]: matching,
        [`${claude}/local.md`]: manual,
      },
      [claude]
    );
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([".claude/rules/local.md"]);
  });

  test("module pointers reject traversal, broken globs, missing and ambiguous sources", () => {
    const entry = (name: string, patterns = JSON.stringify([TEST_TS])) =>
      `- \`${sourceDir}/${name}/rule.ts\` globs \`${patterns}\``;
    const files = {
      [project]: codex,
      [guide]: [
        MONOLITHIC_GENERATED_BANNER,
        heading,
        entry(".."),
        entry("bad", "[false]"),
        entry("nested/bad"),
        entry("gone"),
        entry("local"),
        entry("valid"),
        end,
      ].join("\n"),
      [localRule]: matching,
      ...Object.fromEntries(
        ["..", "bad", "nested/bad", "local", "valid"].map((name) => [
          `${ROOT}/${sourceDir}/${name}/rule.ts`,
          "untrusted module",
        ])
      ),
    };
    const loader = loaderOver(files, []);
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([
      `${sourceDir}/valid/rule.ts`,
    ]);
  });

  test("an indexed filename may include accents and spaces", () => {
    const name = "café style";
    const loader = loaderOver(
      {
        [guide]: [MONOLITHIC_GENERATED_BANNER, heading, listed(name), end].join("\n"),
        [`${ROOT}/${sourceDir}/${name}.mdc`]: matching,
      },
      []
    );
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([`${sourceDir}/${name}.mdc`]);
  });

  test("an unrelated compiled rule does not hide a listed source", () => {
    const loader = loaderOver(
      {
        [guide]: [MONOLITHIC_GENERATED_BANNER, heading, listed("visible"), end].join("\n"),
        [`${ROOT}/${sourceDir}/visible.mdc`]: matching,
        [`${ROOT}/.claude/rules/other.md`]: ruleFile(["docs/**"]),
      },
      []
    );
    expect(findScopedRules(ROOT, [TEST_FILE], loader)?.rules).toEqual([`${sourceDir}/visible.mdc`]);
  });

  test("reads only direct children named once under the generated heading", () => {
    const names = ["before", "active", "off", "after", "nested/hidden", "../outside"];
    const loader = loaderOver(
      {
        ...Object.fromEntries(names.map((name) => [`${ROOT}/${sourceDir}/${name}.mdc`, matching])),
        [guide]: [
          MONOLITHIC_GENERATED_BANNER,
          listed("before"),
          heading,
          listed("active"),
          listed("active"),
          listed("nested/hidden"),
          listed("../outside"),
          listed("..\\elsewhere"),
          "### Other guidance",
          listed("after"),
          end,
        ].join("\r\n"),
      },
      []
    );

    const found = findScopedRules(ROOT, [TEST_FILE], loader);

    expect(found?.rules).toEqual([`${sourceDir}/active.mdc`]);
    expect(found?.unread).toEqual([]);
  });

  test("malformed sources stay visible as unread, while always-on rules stay out", () => {
    const loader = loaderOver(
      {
        [guide]: [
          MONOLITHIC_GENERATED_BANNER,
          heading,
          ...["bad", "always", "active", "refused"].map(listed),
          end,
        ].join("\n"),
        [`${ROOT}/${sourceDir}/bad.mdc`]: "---\nglobs: [broken\n---\nBad.",
        [`${ROOT}/${sourceDir}/always.mdc`]: matching.replace("false", "true"),
        [`${ROOT}/${sourceDir}/active.mdc`]: matching,
        [`${ROOT}/${sourceDir}/refused.mdc`]: "---javascript\ninvalid\n---\nBody.",
      },
      []
    );

    const found = findScopedRules(ROOT, [TEST_FILE], loader);

    expect(found?.rules).toEqual([`${sourceDir}/active.mdc`]);
    expect(found?.unread).toEqual([`${sourceDir}/bad.mdc`, `${sourceDir}/refused.mdc`]);
  });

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
