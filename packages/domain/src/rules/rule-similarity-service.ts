import { injectable } from "tsyringe";
import type { SearchResult } from "../storage/vector/types";
import { resolve } from "path";
import { RuleService } from "./rule-service";
import {
  normalizeRuleText,
  RULE_SEARCH_METHOD,
  searchRuleTexts,
  type RuleTextMatch,
} from "./rule-text-search";
import type { Rule, RuleOptions } from "./types";

export interface RuleSimilarityServiceConfig {
  /** Where the search reads rules from. Defaults to the workspace's rule files. */
  listRules?: (options: RuleOptions) => Promise<Rule[]>;
}

export interface RuleSearchOutcome {
  matches: RuleTextMatch[];
  searchedBy: typeof RULE_SEARCH_METHOD;
  rulesSearched: number;
  /** True when some of the corpus was not searched as written. */
  degraded: boolean;
  degradedReason?: string;
}

/**
 * RuleSimilarityService: rule retrieval by text search over the rule files
 */
@injectable()
export class RuleSimilarityService {
  constructor(
    private readonly workspacePath: string,
    private readonly config: RuleSimilarityServiceConfig = {}
  ) {}

  static createWithWorkspacePath(
    workspacePath: string,
    config: RuleSimilarityServiceConfig = {}
  ): RuleSimilarityService {
    return new RuleSimilarityService(workspacePath, config);
  }

  /**
   * Search the rule files by name, description, tags and text (mt#6031).
   *
   * There is deliberately no index: the one there was answered "no match" for
   * every query, and nothing filled it automatically.
   *
   * `threshold` is a minimum score, higher is closer (mt#4805).
   */
  async search(query: string, limit = 10, threshold?: number): Promise<RuleSearchOutcome> {
    const listRules =
      this.config.listRules ??
      ((options: RuleOptions) => new RuleService(this.workspacePath).listRules(options));

    const unreadable: string[] = [];
    const listed = await listRules({
      onUnreadable: (path) => unreadable.push(resolve(path)),
    });

    const odd: string[] = [];
    const rules = listed.map((raw) => {
      const normalized = normalizeRuleText(raw);
      if (normalized.odd.length > 0) odd.push(`${raw.id} (${normalized.odd.join(", ")})`);
      return normalized.rule;
    });

    const problems = [
      ...(rules.length === 0 ? [`no rules to search in ${this.workspacePath}`] : []),
      ...(unreadable.length > 0 ? [`could not read: ${unreadable.join(", ")}`] : []),
      ...(odd.length > 0 ? [`frontmatter of the wrong type, read as text: ${odd.join(", ")}`] : []),
    ];

    const found = searchRuleTexts(rules, query);
    const kept = threshold === undefined ? found : found.filter((m) => m.score >= threshold);

    return {
      matches: kept.slice(0, limit),
      searchedBy: RULE_SEARCH_METHOD,
      rulesSearched: rules.length,
      degraded: problems.length > 0,
      ...(problems.length > 0 && { degradedReason: problems.join("; ") }),
    };
  }

  async searchByText(query: string, limit = 10, threshold?: number): Promise<SearchResult[]> {
    const { matches } = await this.search(query, limit, threshold);
    return matches.map((m) => ({ id: m.rule.id, score: m.score }));
  }
}
