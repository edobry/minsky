import { beforeAll, describe, expect, it } from "bun:test";
import { RuleSimilarityService } from "./rule-similarity-service";
import { searchRulesEnhanced } from "./operations/migration-operations";
import type { Rule } from "./types";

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

async function search(query: string, rules = listRules) {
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
});
