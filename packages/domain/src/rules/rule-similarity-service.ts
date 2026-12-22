import { injectable } from "tsyringe";
import type { SearchResult } from "../storage/vector/types";
import { PersistenceProvider } from "../persistence/types";
import { createRuleSimilarityCore } from "../similarity/create-rule-similarity-core";
import { EmbeddingsSimilarityBackend } from "../similarity/backends/embeddings-backend";
import { LexicalSimilarityBackend } from "../similarity/backends/lexical-backend";
import { createHash } from "crypto";
import { log } from "@minsky/shared/logger";
import { resolveWorkspacePath } from "../workspace";
import { RuleService } from "./rule-service";
import { RULE_SEARCH_METHOD, searchRuleTexts, type RuleTextMatch } from "./rule-text-search";
import type { Rule } from "./types";

export interface RuleSimilarityServiceConfig {
  similarityThreshold?: number; // maximum distance for inclusion (backend-specific semantics)
  /** Where the search reads rules from. Defaults to the workspace's rule files. */
  listRules?: () => Promise<Rule[]>;
}

export interface RuleSearchOutcome {
  matches: RuleTextMatch[];
  searchedBy: typeof RULE_SEARCH_METHOD;
  rulesSearched: number;
  /** True when the search could not cover the corpus, so no match means nothing. */
  degraded: boolean;
  degradedReason?: string;
}

/**
 * RuleSimilarityService: rule retrieval (text search), and the embeddings index
 */
@injectable()
export class RuleSimilarityService {
  constructor(
    private readonly persistence: PersistenceProvider,
    private readonly workspacePath: string,
    private readonly config: RuleSimilarityServiceConfig = {}
  ) {}

  /**
   * @deprecated Use constructor with PersistenceProvider instead
   */
  static createWithWorkspacePath(
    workspacePath: string,
    config: RuleSimilarityServiceConfig = {}
  ): RuleSimilarityService {
    // Concrete no-op subclass used as a backward-compat stub — persistence is unused in this class.
    class StubPersistenceProvider extends PersistenceProvider {
      readonly capabilities = {
        vectorStorage: true as const,
        sql: true as const,
        transactions: true as const,
        jsonb: true as const,
        migrations: true as const,
      };
      getCapabilities() {
        return this.capabilities;
      }
      async initialize() {}
      async close() {}
      getConnectionInfo() {
        return "stub";
      }
    }

    return new RuleSimilarityService(new StubPersistenceProvider(), workspacePath, config);
  }

  /**
   * Search the rule files by name, description, tags and text (mt#6031).
   *
   * Deliberately does not read `rules_embeddings`: an empty or outdated index
   * answered "no match" for every query, and nothing fills it automatically.
   *
   * `threshold` is a minimum score, higher is closer (mt#4805).
   */
  async search(query: string, limit = 10, threshold?: number): Promise<RuleSearchOutcome> {
    const listRules =
      this.config.listRules ?? (() => new RuleService(this.workspacePath).listRules());
    const rules = await listRules();
    const found = searchRuleTexts(rules, query);
    const kept = threshold === undefined ? found : found.filter((m) => m.score >= threshold);

    return {
      matches: kept.slice(0, limit),
      searchedBy: RULE_SEARCH_METHOD,
      rulesSearched: rules.length,
      degraded: rules.length === 0,
      ...(rules.length === 0 && {
        degradedReason: `no rule files were read from ${this.workspacePath}`,
      }),
    };
  }

  async searchByText(query: string, limit = 10, threshold?: number): Promise<SearchResult[]> {
    const { matches } = await this.search(query, limit, threshold);
    return matches.map((m) => ({ id: m.rule.id, score: m.score }));
  }

  /**
   * Index a rule for embedding-based search
   * Returns true if the rule was indexed, false if skipped (up-to-date)
   */
  async indexRule(ruleId: string): Promise<boolean> {
    const core = await createRuleSimilarityCore(this.workspacePath, {
      persistenceProvider: this.persistence,
    });

    // Get the embeddings backend from the core using typed accessor
    const rawEmbeddingsBackend = core.getBackend("embeddings");
    if (!rawEmbeddingsBackend || !(rawEmbeddingsBackend instanceof EmbeddingsSimilarityBackend)) {
      throw new Error("Embeddings backend not available for indexing");
    }
    const embeddingsBackend = rawEmbeddingsBackend;

    // Get the embeddings storage and service via typed accessors
    const storage = embeddingsBackend.getVectorStorage();
    const embeddingService = embeddingsBackend.getEmbeddingService();

    if (!storage) {
      throw new Error("Vector storage not available from embeddings backend");
    }

    if (!embeddingService) {
      throw new Error("Embedding service not available from embeddings backend");
    }

    // Get rule content from the lexical backend resolvers using typed accessor
    const rawLexicalBackend = core.getBackend("lexical");
    if (!rawLexicalBackend || !(rawLexicalBackend instanceof LexicalSimilarityBackend)) {
      throw new Error("Lexical backend not available");
    }
    const resolvers = rawLexicalBackend.getResolvers();

    const content = await resolvers.getContent(ruleId);
    if (!content) {
      throw new Error(`Rule not found: ${ruleId}`);
    }

    const contentHash = createHash("sha256").update(content).digest("hex");

    // Check if up-to-date using the embeddings backend storage
    try {
      if (typeof storage.getMetadata === "function") {
        const meta = await storage.getMetadata(ruleId);
        const storedHash = meta?.content_hash || meta?.contentHash;
        if (storedHash && storedHash === contentHash) {
          log.debug(`[index] skip up-to-date rule ${ruleId}`);
          return false;
        }
      }
    } catch {
      // ignore metadata read errors
    }

    // Generate and store embedding
    const vector = await embeddingService.generateEmbedding(content);
    await storage.store(ruleId, vector, { contentHash });

    log.debug(`[index] indexed rule ${ruleId}`);
    return true;
  }
}

/**
 * Create a configured RuleSimilarityService instance with PersistenceProvider
 */
export async function createRuleSimilarityService(
  persistenceProvider: PersistenceProvider
): Promise<RuleSimilarityService> {
  const workspacePath = await resolveWorkspacePath({});
  return new RuleSimilarityService(persistenceProvider, workspacePath);
}
