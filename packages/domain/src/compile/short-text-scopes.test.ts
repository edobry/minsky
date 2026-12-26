/**
 * The file scopes of the rules that leave the always-loaded text: the list, the claude-rules target
 * with the setting on and off, what the file tools deliver from its output, and the stale check for
 * a leftover file. Everything but the committed list runs on an in-memory fs.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the last block's subject is the committed list and
   the committed rules it names; an injected fs would only assert something about itself. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import realFs from "node:fs/promises";
import { join } from "node:path";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { classifyRuleType, RuleType } from "../rules/rule-classifier";
import { createMemoryShownStore, createScopedRuleDelivery } from "../session/scoped-rule-delivery";
import { createScopedRuleLoader } from "../session/scoped-rules";
import { createMinskyCompileService } from "./compile-service";
import { applyShortTextScopes, parseShortTextScopes, SHORT_TEXT_SCOPES } from "./short-text-scopes";
import { CLAUDE_RULES_BANNER, claudeRulesTarget } from "./targets/claude-rules";
import { loadAdaptedRules } from "./targets/rule-loader";
import type { MinskyCompileFsDeps } from "./types";

const WORKSPACE = "/workspace";
const CONFIG = `${WORKSPACE}/.minsky/config.yaml`;
const SCOPES = `${WORKSPACE}/${SHORT_TEXT_SCOPES}`;
const OUTPUT = `${WORKSPACE}/.claude/rules`;

const ON = "compile:\n  shortText: true\n";
const OFF = "compile:\n  shortText: false\n";

const DRY_RUN = "operational-safety-dry-run-first";
const ARCHITECTURE = "key-architecture";

/** The four rules, by id, with the scope each gets from the list. */
const FOUR: Record<string, string[]> = {
  "code-style": ["**/*.ts", "**/*.tsx", "**/*.js"],
  [ARCHITECTURE]: ["src/**", "packages/**"],
  "terminology-workspace-conversation": ["src/cockpit/**", "docs/**"],
  [DRY_RUN]: ["scripts/**"],
};

const SCOPE_LIST = `scopes:\n${Object.entries(FOUR)
  .map(([id, globs]) => `  ${id}: ${JSON.stringify(globs)}\n`)
  .join("")}`;

const alwaysLoadedRule = (id: string, extra = ""): string =>
  `---\ndescription: ${id}\n${extra}alwaysApply: true\n---\n\nBody of ${id}.\n`;

const PRESENT_DRY_RUN_GLOBS = "globs:\n  - src/**/*.ts\n";

const outputOf = (id: string): string => `${OUTPUT}/${id}.md`;

function workspace(extra: Record<string, string> = {}): Record<string, string> {
  return {
    [`${WORKSPACE}/CLAUDE.md`]: `${MONOLITHIC_GENERATED_BANNER}\n\ntext\n`,
    [SCOPES]: SCOPE_LIST,
    [`${WORKSPACE}/.minsky/rules/code-style.mdc`]: alwaysLoadedRule("code-style"),
    [`${WORKSPACE}/.minsky/rules/${ARCHITECTURE}.mdc`]: alwaysLoadedRule(ARCHITECTURE),
    [`${WORKSPACE}/.minsky/rules/terminology-workspace-conversation.mdc`]: alwaysLoadedRule(
      "terminology-workspace-conversation"
    ),
    [`${WORKSPACE}/.minsky/rules/${DRY_RUN}.mdc`]: alwaysLoadedRule(DRY_RUN, PRESENT_DRY_RUN_GLOBS),
    [`${WORKSPACE}/.minsky/rules/made-up.mdc`]:
      "---\ndescription: made-up\nglobs:\n  - '**/*.md'\nalwaysApply: false\n---\n\nMade up.\n",
    ...extra,
  };
}

/** An fs over `files` that keeps what is written and removed, so compiles follow one another. */
function makeFs(files: Record<string, string>): MinskyCompileFsDeps {
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return {
    async readFile(path) {
      const content = files[path];
      if (content === undefined) throw missing(path);
      return content;
    },
    async writeFile(path, data) {
      files[path] = data;
    },
    async mkdir() {
      return undefined;
    },
    async readdir(path) {
      const prefix = `${path}/`;
      const names = Object.keys(files)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length).split("/")[0] as string);
      return [...new Set(names)];
    },
    async access(path) {
      if (files[path] === undefined) throw missing(path);
    },
    async chmod() {},
    async unlink(path) {
      delete files[path];
    },
  };
}

function ruleFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith(`${OUTPUT}/`))
  );
}

const compile = (files: Record<string, string>) =>
  claudeRulesTarget.compile({}, WORKSPACE, makeFs(files));

const check = (files: Record<string, string>) =>
  createMinskyCompileService().compile(
    "claude-rules",
    { workspacePath: WORKSPACE, check: true },
    makeFs(files)
  );

/** What the file tools add to a read of `file`, from the generated folder in `files`. */
function delivered(files: Record<string, string>, file: string): string[] {
  const delivery = createScopedRuleDelivery({
    loader: createScopedRuleLoader({
      existsSync: (path) => Object.keys(files).some((key) => `${key}/`.startsWith(`${path}/`)),
      readdirSync: (path) =>
        Object.keys(files)
          .filter((key) => key.startsWith(`${path}/`))
          .map((key) => key.slice(path.length + 1)),
      readTextFileSync: (path) => files[path] as string,
    }),
    store: createMemoryShownStore(),
    now: () => 1,
    disabled: () => false,
  });
  const block = delivery.deliver({
    sessionDir: WORKSPACE,
    files: [file],
    caller: undefined,
    mode: "full",
  });
  return (block?.rules ?? []).map((rule) => rule.name).sort();
}

describe("the four file scopes", () => {
  test("off, on, off again: the four files come and go, and off is the same both times", async () => {
    const files = workspace({ [CONFIG]: OFF });

    await compile(files);
    const before = ruleFiles(files);
    files[CONFIG] = ON;
    await compile(files);
    const on = ruleFiles(files);
    files[CONFIG] = OFF;
    await compile(files);

    expect(Object.keys(before)).toEqual([outputOf("made-up")]);
    expect(Object.keys(on).sort()).toEqual([...Object.keys(FOUR), "made-up"].sort().map(outputOf));
    expect(ruleFiles(files)).toEqual(before);
    expect(on[outputOf("made-up")]).toBe(before[outputOf("made-up")] as string);
  });

  test("leaves Claude rule files unchanged when only Codex uses the short guide", async () => {
    const files = workspace({ [CONFIG]: OFF });
    await compile(files);
    const original = ruleFiles(files);
    files[CONFIG] = "compile:\n  shortText: codex\n";
    await compile(files);
    expect(ruleFiles(files)).toEqual(original);
  });

  test("rejects invalid modes even when the Claude rules carry always-loaded text", async () => {
    const files = workspace({ [CONFIG]: "compile:\n  shortText: both\n" });
    delete files[`${WORKSPACE}/CLAUDE.md`];
    await expect(compile(files)).rejects.toThrow(/compile\.shortText/);
    expect(ruleFiles(files)).toEqual({});
  });

  test("a rule keeps the globs it has and gets the listed ones in addition", async () => {
    const files = workspace({ [CONFIG]: ON });

    await compile(files);

    expect(files[outputOf(DRY_RUN)]).toContain("paths: ['src/**/*.ts', 'scripts/**']");
    expect(files[outputOf("code-style")]).toContain("paths: ['**/*.ts', '**/*.tsx', '**/*.js']");
  });

  test.each([
    ["one pattern", "globs: src/**\n", "paths: ['src/**', 'scripts/**']"],
    ["patterns with commas", "globs: a/**, b/**\n", "paths: ['a/**', 'b/**', 'scripts/**']"],
  ])("a rule whose globs are a string of %s keeps it whole", async (_name, globs, paths) => {
    const source = `${WORKSPACE}/.minsky/rules/${DRY_RUN}.mdc`;
    const files = workspace({ [CONFIG]: ON, [source]: alwaysLoadedRule(DRY_RUN, globs) });

    await compile(files);

    expect(files[outputOf(DRY_RUN)]).toContain(paths);
  });

  const UNKNOWN_RULE = `${SCOPE_LIST}  renamed-away: ["docs/**"]\n`;

  test("on with a listed name that no rule has writes nothing and names it", async () => {
    const files = workspace({ [CONFIG]: ON, [SCOPES]: UNKNOWN_RULE });

    await expect(compile(files)).rejects.toThrow("renamed-away");
    expect(ruleFiles(files)).toEqual({});
    await expect(check(files)).rejects.toThrow("renamed-away");
  });

  test("off with a listed name that no rule has compiles and checks as before", async () => {
    const files = workspace({ [SCOPES]: UNKNOWN_RULE });

    await compile(files);

    expect(Object.keys(ruleFiles(files))).toEqual([outputOf("made-up")]);
    expect((await check(files)).stale).toBe(false);
  });

  test("a listed rule that cannot be read is reported as unreadable, not as unknown", async () => {
    const source = `${WORKSPACE}/.minsky/rules/code-style.mdc`;
    const files = workspace({ [CONFIG]: ON, [source]: "---\ndescription: [\n---\n\nBody.\n" });

    const result = await compile(files);

    expect(result.skippedSources?.map((skipped) => skipped.name)).toEqual(["code-style"]);
    expect(ruleFiles(files)).toEqual({});
    await expect(
      claudeRulesTarget.listOutputFiles({}, WORKSPACE, makeFs(files))
    ).resolves.toContain(outputOf(ARCHITECTURE));
  });

  test("the check passes on what the compile wrote, on and off", async () => {
    const files = workspace({ [CONFIG]: ON });

    await compile(files);
    expect((await check(files)).stale).toBe(false);
    files[CONFIG] = OFF;
    await compile(files);
    expect((await check(files)).stale).toBe(false);
  });

  test("the file tools deliver the four with a matching file when on, and none when off", async () => {
    const files = workspace({ [CONFIG]: ON });
    await compile(files);

    expect(delivered(files, "src/cockpit/made-up.ts")).toEqual(Object.keys(FOUR).sort());
    expect(delivered(files, "scripts/made-up.sh")).toEqual([DRY_RUN]);

    files[CONFIG] = OFF;
    await compile(files);

    expect(delivered(files, "src/cockpit/made-up.ts")).toEqual([]);
  });

  test("without a CLAUDE.md of ours the four stay loaded at start, with no paths", async () => {
    const files = workspace({ [CONFIG]: ON });
    delete files[`${WORKSPACE}/CLAUDE.md`];

    await compile(files);

    expect(files[outputOf("code-style")]?.startsWith(CLAUDE_RULES_BANNER)).toBe(true);
  });

  test.each([
    ["missing", undefined],
    ["not a list of scopes", "scopes:\n  code-style: everything\n"],
    ["not parseable", "scopes: [\n"],
  ])("on with a list that is %s writes nothing and names it", async (_name, list) => {
    const files = workspace({ [CONFIG]: ON });
    if (list === undefined) delete files[SCOPES];
    else files[SCOPES] = list;

    await expect(compile(files)).rejects.toThrow(SHORT_TEXT_SCOPES);
    expect(ruleFiles(files)).toEqual({});
  });

  test.each([
    ["missing", undefined],
    ["broken", "scopes: [\n"],
  ])("off with a list that is %s compiles and checks as before", async (_name, list) => {
    const files = workspace();
    if (list === undefined) delete files[SCOPES];
    else files[SCOPES] = list;

    await compile(files);

    expect(Object.keys(ruleFiles(files))).toEqual([outputOf("made-up")]);
    expect((await check(files)).stale).toBe(false);
  });
});

describe("the stale check for a leftover scoped file", () => {
  /** A workspace compiled with the setting on and then switched off without a compile. */
  async function leftovers(): Promise<Record<string, string>> {
    const files = workspace({ [CONFIG]: ON });
    await compile(files);
    files[CONFIG] = OFF;
    return files;
  }

  test.each(Object.keys(FOUR))("names a leftover %s.md", async (id) => {
    const files = await leftovers();
    for (const other of Object.keys(FOUR)) if (other !== id) delete files[outputOf(other)];

    const result = await check(files);

    expect(result.stale).toBe(true);
    expect(result.staleFile).toBe(outputOf(id));
  });

  test("leaves a file of the same name without the banner alone", async () => {
    const files = workspace({ [outputOf("code-style")]: "# Written by hand\n" });
    await compile(files);

    expect((await check(files)).stale).toBe(false);
    expect(files[outputOf("code-style")]).toBe("# Written by hand\n");
  });

  test("says nothing about a generated file of a rule that is not on the list", async () => {
    const files = workspace();
    await compile(files);
    files[outputOf("gone")] = `${CLAUDE_RULES_BANNER}\n\nold\n`;

    expect((await check(files)).stale).toBe(false);
  });

  test("says nothing in a project without the list", async () => {
    const files = await leftovers();
    delete files[SCOPES];

    expect((await check(files)).stale).toBe(false);
  });
});

describe("the committed list", () => {
  const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");

  // The setting is off here, so no compile of this project reports a renamed rule: this does.
  test("names only rules this project has", async () => {
    const list = String(readFileSync(join(REPO_ROOT, SHORT_TEXT_SCOPES), "utf8"));
    const rules = await loadAdaptedRules(REPO_ROOT, realFs as MinskyCompileFsDeps);

    expect(() => applyShortTextScopes(rules, parseShortTextScopes(list))).not.toThrow();
  });

  test("names four always-loaded rules of this project with their scopes", async () => {
    const list = String(
      readFileSync(join(REPO_ROOT, "./.minsky/rules/always-loaded/switch.yaml"), "utf8")
    );
    const rules = await loadAdaptedRules(REPO_ROOT, realFs as MinskyCompileFsDeps);
    const alwaysLoaded = rules
      .filter((rule) => classifyRuleType(rule) === RuleType.ALWAYS_APPLY)
      .map((rule) => rule.id);

    expect(parseShortTextScopes(list)).toEqual(FOUR);
    expect(alwaysLoaded).toEqual(expect.arrayContaining(Object.keys(FOUR)));
  });
});
