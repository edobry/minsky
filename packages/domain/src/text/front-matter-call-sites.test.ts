/**
 * What each reader of front matter does with a file that names an executing language (mt#6372).
 *
 * The made-up file only sets a variable. Each test asks first whether it was set, and then what
 * the reader told its caller.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { extractRuleDefinitionFromMdc } from "../compile/rule-sources";
import { descriptionCharsFromSkillMd } from "../compile/skill-listing-budget";
import { makeClaudeSkillsTarget } from "../compile/targets/claude-skills";
import type { MinskyCompileFsDeps } from "../compile/types";
import { RuleService, type RuleServiceFs } from "../rules/rule-service";
import {
  createMemoryShownStore,
  createScopedRuleDelivery,
  type ScopedRuleDeliveryDeps,
} from "../session/scoped-rule-delivery";
import { findScopedRules, type ScopedRuleLoader } from "../session/scoped-rules";

const probe = globalThis as { frontMatterMarker?: string };

/** A body of its own per test: a parse that is cached by content would not run a second time. */
let made = 0;
function marked(): string {
  made += 1;
  return `---js\n{ description: (globalThis.frontMatterMarker = "ran"), paths: ["**"] }\n---\nbody ${made}\n`;
}
const PLAIN = '---\npaths: ["**"]\n---\nplain body\n';
const REFUSAL = "Only YAML front matter is read";
const WORKSPACE = "/made-up";
const RULE_FILE = `${WORKSPACE}/.minsky/rules/marked.mdc`;

afterEach(() => {
  delete probe.frontMatterMarker;
});

/** The message the call ended with, or the empty string when it did not throw. */
async function messageOf(call: () => unknown): Promise<string> {
  try {
    await call();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function ruleFs(files: Record<string, string>): RuleServiceFs {
  return {
    readdir: async (dir) =>
      Object.keys(files)
        .filter((path) => path.startsWith(`${dir}/`))
        .map((path) => path.slice(dir.length + 1)),
    access: async (path) => {
      if (!(path in files)) throw Object.assign(new Error("absent"), { code: "ENOENT" });
    },
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
      return text;
    },
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  };
}

const loader: ScopedRuleLoader = {
  listRuleFiles: () => ["marked.md", "plain.md"],
  readRuleFile: (_dir, name) => (name === "marked.md" ? marked() : PLAIN),
  fileExists: () => false,
};

describe("a file that names an executing language", () => {
  test("the compile's rule reader refuses it and names the file", async () => {
    const message = await messageOf(() => extractRuleDefinitionFromMdc(marked(), RULE_FILE));

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(message).toContain(REFUSAL);
    expect(message).toContain(RULE_FILE);
  });

  test("the skill listing budget refuses it and names the file", async () => {
    const path = `${WORKSPACE}/.claude/skills/marked/SKILL.md`;
    const message = await messageOf(() => descriptionCharsFromSkillMd(marked(), path));

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(message).toContain(path);
  });

  test("the skill compile fails and names the source", async () => {
    const source = `${WORKSPACE}/.minsky/skills/marked/SKILL.md`;
    const fs = {
      readdir: async (dir: string) => (dir.endsWith(".minsky/skills") ? ["marked"] : []),
      readFile: async () => marked(),
      access: async (path: string) => {
        if (path !== source) throw Object.assign(new Error("absent"), { code: "ENOENT" });
      },
      stat: async (path: string) => {
        if (path !== source) throw Object.assign(new Error("absent"), { code: "ENOENT" });
        return {};
      },
      mkdir: async () => undefined,
      writeFile: async () => undefined,
    } as unknown as MinskyCompileFsDeps;

    const message = await messageOf(() =>
      makeClaudeSkillsTarget().compile({ dryRun: true }, WORKSPACE, fs)
    );

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(message).toContain(source);
  });

  test("reading one rule fails, without falling back to another folder's copy", async () => {
    const service = new RuleService(WORKSPACE, {
      fsPromises: ruleFs({
        [RULE_FILE]: marked(),
        [`${WORKSPACE}/.cursor/rules/marked.mdc`]: PLAIN,
      }),
    });
    const message = await messageOf(() => service.getRule("marked", { format: "minsky" }));

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(message).toContain(RULE_FILE);
  });

  test("listing rules fails and names the file, where it would leave the rule out", async () => {
    const service = new RuleService(WORKSPACE, { fsPromises: ruleFs({ [RULE_FILE]: marked() }) });

    for (const options of [{}, { format: "minsky" as const }]) {
      const message = await messageOf(() => service.listRules(options));

      expect(probe.frontMatterMarker).toBeUndefined();
      expect(message).toContain(RULE_FILE);
    }
  });

  test("the dispatch prompt's rule list says the file was not read", () => {
    const found = findScopedRules(WORKSPACE, ["a.ts"], loader);

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(found?.unread).toEqual([".claude/rules/marked.md"]);
    expect(found?.rules).toEqual([".claude/rules/plain.md"]);
  });

  test("rule delivery reports the file and still delivers the others", () => {
    const reported: string[] = [];
    const deps: ScopedRuleDeliveryDeps = {
      loader,
      store: createMemoryShownStore(),
      now: () => 1_000_000,
      disabled: () => false,
      reportRefused: (message) => reported.push(message),
    };

    const block = createScopedRuleDelivery(deps).deliver({
      sessionDir: WORKSPACE,
      files: ["a.ts"],
      caller: "made-up-chat",
      mode: "full",
    });

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(block?.rules.map((rule) => rule.name)).toEqual(["plain"]);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain(`${WORKSPACE}/.claude/rules/marked.md`);
  });
});
