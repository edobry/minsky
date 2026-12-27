import { beforeAll, describe, expect, it } from "bun:test";
import { RuleSimilarityService } from "./rule-similarity-service";
import { searchRulesEnhanced } from "./operations/migration-operations";
import { RuleService, type RuleServiceFs } from "./rule-service";
import { suggestRules } from "./rule-suggestion-enhanced";
import type { Rule, RuleOptions } from "./types";

function rule(id: string, description: string, content: string, name?: string): Rule {
  return { id, name, description, content, format: "minsky", path: `/rules/${id}.mdc` };
}

const ASCII_RULE = "ensure-ascii-code-symbols";

const RULES: Rule[] = [
  rule(
    "git-safety",
    "Destructive operations require structured handling via the git-safety skill",
    "Destructive git operations require the skill."
  ),
  rule(
    ASCII_RULE,
    "Generated code symbols MUST use standard ASCII characters only",
    "Never use non-ASCII identifiers.",
    "Ensure ASCII Code Symbols"
  ),
  rule(
    "terminal-command-best-practices",
    "Shell commands",
    "Use ASCII quotes only. A git command must be safe."
  ),
  rule("aaa-safety-notes", "Notes on git safety", "git safety git safety"),
];

const listRules = async () => RULES;

async function search(query: string, rules: (o: RuleOptions) => Promise<Rule[]> = listRules) {
  return searchRulesEnhanced({ workspacePath: "/mock/workspace", query, listRules: rules });
}

describe("rule search over the rule files (mt#6031)", () => {
  beforeAll(async () => {
    const { initializeConfiguration, CustomConfigFactory } = await import("../configuration/index");
    await initializeConfiguration(new CustomConfigFactory(), {
      enableCache: true,
      skipValidation: true,
    });
  });

  // Nothing is indexed and no embeddings service is configured in any of these.
  it("puts the rule whose own name was asked for first", async () => {
    const { results } = await search("git safety");
    expect(results[0]?.id).toBe("git-safety");
    expect(results[0]?.score).toBe(1);
  });

  it("finds a rule by a word of its name", async () => {
    const { results } = await search("ASCII");
    expect(results.map((r) => r.id)).toEqual([ASCII_RULE, "terminal-command-best-practices"]);
  });

  it("finds a rule by a word that is only in its text, singular or plural", async () => {
    const { results } = await search("identifier");
    expect(results.map((r) => r.id)).toEqual([ASCII_RULE]);
  });

  it("says how it searched when nothing matches", async () => {
    const answer = await search("zzqxvbnm");
    expect(answer).toEqual({
      results: [],
      searchedBy: "rule-files-text",
      rulesSearched: RULES.length,
      degraded: false,
    });
  });

  it("reports a degraded search, not a plain empty one, when no rule could be read", async () => {
    const answer = await search("git safety", async () => []);
    expect(answer.degraded).toBe(true);
    expect(answer.degradedReason).toContain("/mock/workspace");
  });

  it("gives the other callers of searchByText the same matches, above their threshold", async () => {
    const service = RuleSimilarityService.createWithWorkspacePath("/mock/workspace", { listRules });
    const results = await service.searchByText("ASCII", 10, 0.5);
    expect(results.map((r) => r.id)).toEqual([ASCII_RULE]);
  });

  it("names the files it could not read, on every search, not only the first", async () => {
    const list = ruleFiles({
      "git-safety.mdc": "---\ndescription: [unclosed\n---\ngit safety",
      "other.mdc": "---\ndescription: Other\n---\ngit",
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await search("git safety", list);
      expect(answer.rulesSearched).toBe(1);
      expect(answer.degraded).toBe(true);
      expect(answer.degradedReason).toContain("git-safety.mdc");
    }
  });

  describe.each([
    ["a rules folder", "readdir"],
    ["a rule file that has another copy", "readFile"],
  ])("when %s cannot be read", (_label, failing) => {
    it("says so through the search itself", async () => {
      const fs = twoFolderFiles(failing as "readdir" | "readFile");
      const service = RuleSimilarityService.createWithWorkspacePath("/mock/workspace", {
        listRules: (options) =>
          new RuleService("/mock/workspace", { fsPromises: fs }).listRules(options),
      });

      const answer = await service.search("git safety");

      expect(answer.degraded).toBe(true);
      expect(answer.degradedReason).toContain("/mock/workspace/.minsky/rules");
    });
  });

  it("still searches rules whose frontmatter has the wrong types, and names them", async () => {
    const list = ruleFiles({
      "git-safety.mdc": "---\ndescription: Destructive operations\n---\nbody",
      "odd-tags.mdc": "---\ntags: workflow\n---\nbody",
      "odd-name.mdc": "---\nname: 2024\ndescription: true\n---\nbody",
    });
    const answer = await search("git safety", list);
    expect(answer.results[0]?.id).toBe("git-safety");
    expect((await search("workflow", list)).results.map((r) => r.id)).toEqual(["odd-tags"]);
    expect((await search("2024", list)).results[0]?.name).toBe("2024");
    expect(answer.degraded).toBe(true);
    expect(answer.degradedReason).toContain("odd-tags (tags)");
    expect(answer.degradedReason).toContain("odd-name (name, description)");
  });

  it("suggests the matching rule for a long prompt at the threshold of its callers", async () => {
    const filler =
      "please check the file before you change it because the session needs tests and we " +
      "should also run them again after every change to make sure nothing else breaks";
    const corpus = [
      rule("migration-authoring", "How to write a database migration", "Database migrations."),
      ...Array.from({ length: 12 }, (_, i) => rule(`filler-${i}`, `Topic ${i}`, filler)),
    ];
    const prompt =
      "Yesterday our deployment fell over halfway. I think somebody hand-edited a database " +
      "migration afterwards. Could you please check the file before you change it, run the " +
      "tests again in the session, and make sure nothing else breaks? Frankly bewildering.";

    const suggested = await suggestRules(
      { query: prompt, threshold: 0.1 },
      corpus,
      RuleSimilarityService.createWithWorkspacePath("/mock/workspace", {
        listRules: async () => corpus,
      })
    );

    expect(suggested.map((r) => r.id)).toContain("migration-authoring");
  });
});

/** The real reader over rule files held in memory. */
function ruleFiles(files: Record<string, string>) {
  const dir = "/mock/workspace/.minsky/rules";
  const missing = () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
  const read = (path: string) =>
    path.startsWith(`${dir}/`) ? files[path.slice(dir.length + 1)] : undefined;
  const fs: RuleServiceFs = {
    readdir: async (path) => (path === dir ? Object.keys(files) : missing()),
    access: async (path) => (read(path) === undefined ? missing() : undefined),
    readFile: async (path) => read(path) ?? missing(),
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  };
  return (options: RuleOptions) =>
    new RuleService("/mock/workspace", { fsPromises: fs }).listRules(options);
}

/** A compiled copy that reads fine beside a source folder that does not. */
function twoFolderFiles(failing: "readdir" | "readFile"): RuleServiceFs {
  const source = "/mock/workspace/.minsky/rules";
  const copy = "/mock/workspace/.cursor/rules";
  const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
  return {
    readdir: async (path) => {
      if (path === source) return failing === "readdir" ? fail("EACCES") : ["a.mdc"];
      return path === copy ? ["a.mdc"] : fail("ENOENT");
    },
    access: async (path) => (path.endsWith("/a.mdc") ? undefined : fail("ENOENT")),
    readFile: async (path) => {
      if (path === `${source}/a.mdc`) return fail("EACCES");
      return path === `${copy}/a.mdc` ? "---\ndescription: Copy\n---\nbody" : fail("ENOENT");
    },
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  };
}
