/**
 * RuleService
 *
 * Handles CRUD operations for rule files with frontmatter metadata.
 */
import { injectable } from "tsyringe";
import { promises as nodeFsPromises } from "fs";
import { join } from "path";
import { FrontMatterRefusedError, parseFrontMatter } from "../text/front-matter";
import { existsSync as nodeExistsSync } from "fs";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "../errors/index";
import { serializeYamlFrontmatter } from "./utils/yaml-frontmatter";
import { deriveRulePresets, resolveActiveRules, type RuleTierInfo } from "./rule-selection";
import { isSelectionConfigured, readRuleSelectionConfig } from "./selection-resolution";
import type {
  Rule,
  RuleMeta,
  RuleFormat,
  RuleOptions,
  CreateRuleOptions,
  UpdateRuleOptions,
  SearchRuleOptions,
} from "./types";

/** Parse one rule file. */
function parseRuleFile(content: string, filePath: string) {
  return parseFrontMatter(content, filePath);
}

/**
 * Carry `plane` / `tier` / `minimumRung` out of parsed frontmatter (mt#573 SC2).
 *
 * A helper rather than three inline spreads because `getRule` builds a `Rule`
 * at three separate return sites (requested-format hit, other-format hit with a
 * conversion note, other-format hit without one) and the previous five-key
 * mapping was duplicated across all three. Adding a sixth key three times is
 * how the next one gets added twice.
 *
 * Values are passed through UNVALIDATED, matching every sibling key here
 * (`globs`, `alwaysApply` and `tags` are all raw `data.*`). `RuleService` is the
 * legacy reader and does no schema validation at all; the compile pipeline's
 * reader validates against `ruleDefinitionSchema`. Validating only these three
 * would make one rule's frontmatter parse differently depending on which reader
 * opened it, which is the asymmetry this task is removing rather than widening.
 * An unrecognised `tier:` value therefore reaches the resolver, where it is
 * neither `base` nor `style` and so defaults ON — the same treatment as
 * untiered, which is the safe direction.
 */
function tierMetaFrom(data: Record<string, unknown>): Pick<Rule, "plane" | "tier" | "minimumRung"> {
  return {
    plane: data.plane as Rule["plane"],
    tier: data.tier as Rule["tier"],
    minimumRung: data.minimumRung as Rule["minimumRung"],
  };
}

/**
 * Structural subset of fs/promises used by RuleService.
 * Declared structurally (rather than Pick<typeof fsPromises, ...>) so that
 * in-memory test fakes like createMockFs() assign without casts.
 */
export interface RuleServiceFs {
  readdir(path: string): Promise<string[]>;
  access(path: string): Promise<void>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
  writeFile(path: string, data: string | Buffer, encoding?: BufferEncoding): Promise<void>;
}

@injectable()
export class RuleService {
  private workspacePath: string;
  private fs: RuleServiceFs;
  private existsSyncFn: (path: string) => boolean;

  constructor(
    workspacePath: string,
    deps?: {
      fsPromises?: RuleServiceFs;
      existsSyncFn?: (path: string) => boolean;
    }
  ) {
    this.workspacePath = workspacePath;
    this.fs = deps?.fsPromises || (nodeFsPromises as RuleServiceFs);
    this.existsSyncFn = deps?.existsSyncFn || nodeExistsSync;
    // Log workspace path on initialization for debugging
    log.debug("RuleService initialized", { workspacePath });
  }

  /**
   * Drop rules this project has deselected (mt#573 SC2).
   *
   * The second of the two readers of `.minsky/rules/`. The first is
   * `discoverRuleSources` (`compile/rule-sources.ts`), which every compile
   * target passes through; this one feeds the agent context assembler, the
   * rule search and `rules list`. Selection is corpus MEMBERSHIP, so
   * both have to honour it or a deselected rule stays out of `CLAUDE.md` and
   * goes on being searched and delivered as context.
   *
   * `getRule` is deliberately NOT filtered: an explicit `rules_get <name>` is a
   * request for one named rule, not a listing, and answering "no such rule"
   * because the project deselected it would be a lie about what is on disk.
   *
   * Skips the config read entirely when nothing is selected, which is every
   * project today — see `selection-resolution.ts`.
   */
  private async applySelection(rules: Rule[], options: RuleOptions): Promise<Rule[]> {
    if (options.includeDeselected) return rules;

    const config = await readRuleSelectionConfig(this.workspacePath, this.fs);
    if (!isSelectionConfigured(config)) return rules;

    const tiers: RuleTierInfo[] = rules.map((r) => ({
      id: r.id,
      tier: r.tier,
      minimumRung: r.minimumRung,
    }));
    const ids = rules.map((r) => r.id);
    const active = resolveActiveRules(ids, config, {
      tiers,
      presets: deriveRulePresets(tiers, ids, config.rung),
    });
    return rules.filter((r) => active.has(r.id));
  }

  private getRuleDirPath(format: RuleFormat): string {
    const formatDirMap: Record<RuleFormat, string> = {
      cursor: ".cursor/rules",
      generic: ".ai/rules",
      minsky: ".minsky/rules",
    };
    const dirPath = join(this.workspacePath, formatDirMap[format]);
    return dirPath;
  }

  /**
   * List all rules in the workspace
   *
   * When scanning multiple format directories (default: minsky, cursor, generic),
   * rules are deduplicated by ID. The format order defines priority:
   * `.minsky/rules/` wins over `.cursor/rules/` which wins over `.ai/rules/`.
   * This prevents compile-target artifacts (e.g. `.cursor/rules/`) from doubling
   * up alwaysApply rules that are already sourced from `.minsky/rules/`.
   *
   * Within each directory, rules are returned in alphabetical-by-filename
   * order (mt#3075) — a sorted `readdir()`, not filesystem-enumeration order.
   * This makes the returned list, and any compile target built directly from
   * it (e.g. legacy CLAUDE.md), deterministic across compiles regardless of
   * directory-entry churn (a file renamed away and back, a fresh checkout).
   * Matches the new pipeline's `discoverRuleSources().sort()` (mt#2992).
   */
  async listRules(options: RuleOptions = {}): Promise<Rule[]> {
    // When scanning a single specific format, return all rules for that format (no dedup needed).
    if (options.format) {
      const rules: Rule[] = [];
      const dirPath = this.getRuleDirPath(options.format);

      if (options.debug) {
        log.debug("Listing rules", { directory: dirPath, format: options.format });
      }

      try {
        // Sorted alphabetically-by-filename (mt#3075) for deterministic
        // output — a bare `readdir()` returns filesystem-enumeration order,
        // which is unstable across compiles and diverges from the new
        // pipeline's `discoverRuleSources().sort()`. Two consecutive
        // compiles on an unchanged rule set must be byte-identical.
        const files = (await this.fs.readdir(dirPath)).sort();

        for (const file of files) {
          if (!file.endsWith(".mdc")) continue;

          try {
            const rule = await this.getRule(file.replace(/\.mdc$/, ""), {
              format: options.format,
              debug: options.debug,
            });

            // Filter by tag if specified
            if (options.tag && (!rule.tags || !rule.tags.includes(options.tag))) {
              continue;
            }

            if (rule) rules.push(rule);
          } catch (error) {
            // A refused file fails the listing: left out, it would be left out unsaid.
            if (error instanceof FrontMatterRefusedError) throw error;
            log.error("Error processing rule file", {
              file,
              originalError: getLoggableErrorSummary(error),
              stack: error instanceof Error ? error.stack : undefined,
            });
            options.onUnreadable?.(join(dirPath, file), getErrorMessage(error));
          }
        }
      } catch (error) {
        if (error instanceof FrontMatterRefusedError) throw error;
        // Directory might not exist, which is fine
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log.error("Error reading rules directory", {
            format: options.format,
            originalError: getLoggableErrorSummary(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
          options.onUnreadable?.(dirPath, getErrorMessage(error));
        }
      }

      return this.applySelection(rules, options);
    }

    // Multi-format scan: collect rules in priority order (minsky > cursor > generic),
    // deduplicating by ID so compile-target artifacts don't produce duplicate emissions.
    const formats: RuleFormat[] = ["minsky", "cursor", "generic"];
    const seenIds = new Set<string>();
    const rules: Rule[] = [];

    for (const format of formats) {
      const dirPath = this.getRuleDirPath(format);

      if (options.debug) {
        log.debug("Listing rules", { directory: dirPath, format });
      }

      try {
        // Sorted alphabetically-by-filename (mt#3075) — see the single-format
        // branch above for the determinism rationale; applies per-directory
        // here too, ahead of the priority-ordered format loop.
        const files = (await this.fs.readdir(dirPath)).sort();

        for (const file of files) {
          if (!file.endsWith(".mdc")) continue;

          const ruleId = file.replace(/\.mdc$/, "");

          // Skip if a higher-priority format already provided this rule ID
          if (seenIds.has(ruleId)) {
            if (options.debug) {
              log.debug("Skipping duplicate rule ID (lower-priority format)", {
                ruleId,
                format,
              });
            }
            continue;
          }

          try {
            const rule = await this.getRule(ruleId, {
              format,
              debug: options.debug,
            });

            // The file is listed here but `getRule` answered from another folder, so
            // this one could not be read and an older copy stands in for it.
            if (rule.format !== format) {
              options.onUnreadable?.(join(dirPath, file), `read ${rule.path} instead`);
            }

            // Filter by tag if specified
            if (options.tag && (!rule.tags || !rule.tags.includes(options.tag))) {
              continue;
            }

            seenIds.add(ruleId);
            rules.push(rule);
          } catch (error) {
            // A refused file fails the listing: left out, it would be left out unsaid.
            if (error instanceof FrontMatterRefusedError) throw error;
            log.error("Error processing rule file", {
              file,
              originalError: getLoggableErrorSummary(error),
              stack: error instanceof Error ? error.stack : undefined,
            });
            options.onUnreadable?.(join(dirPath, file), getErrorMessage(error));
          }
        }
      } catch (error) {
        if (error instanceof FrontMatterRefusedError) throw error;
        // Directory might not exist, which is fine
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log.error("Error reading rules directory", {
            format,
            originalError: getLoggableErrorSummary(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
          options.onUnreadable?.(dirPath, getErrorMessage(error));
        }
      }
    }

    return this.applySelection(rules, options);
  }

  /**
   * Get a specific rule by id
   */
  async getRule(id: string, options: RuleOptions = {}): Promise<Rule> {
    // Remove extension if it was included
    const bareId = id.replace(/\.mdc$/, "");

    if (options.debug) {
      log.debug("Getting rule", { id: bareId, requestedFormat: options.format });
    }

    // If a specific format is requested, try that first
    if (options.format) {
      const requestedFormat = options.format;
      const dirPath = this.getRuleDirPath(requestedFormat);
      const filePath = join(dirPath, `${bareId}.mdc`);

      if (options.debug) {
        log.debug("Checking requested format", { format: requestedFormat, filePath });
      }

      try {
        // Check if file exists in the requested format
        await this.fs.access(filePath);

        if (options.debug) {
          log.debug("File exists in requested format", { filePath });
        }

        // File exists in requested format, read and parse it
        const content = String(await this.fs.readFile(filePath, "utf-8")) as string;

        try {
          const { data, content: ruleContent } = parseRuleFile(content, filePath);

          if (options.debug) {
            log.debug("Successfully parsed frontmatter", {
              filePath,
              dataKeys: Object.keys(data),
              contentLength: ruleContent.length,
            });
          }

          return {
            id: bareId,
            name: data.name,
            description: data.description,
            globs: data.globs,
            alwaysApply: data.alwaysApply,
            tags: data.tags,
            ...tierMetaFrom(data),
            content: ruleContent.trim(),
            format: requestedFormat,
            path: filePath,
          };
        } catch (parseError) {
          if (parseError instanceof FrontMatterRefusedError) throw parseError;
          // Re-throw with the file path included so callers can surface the problem.
          // Silently swallowing YAML errors produces rules with empty frontmatter,
          // which causes data loss during compile (e.g. globs/description wiped to {}).
          throw new Error(
            `Failed to parse YAML frontmatter in rule file "${filePath}": ${getErrorMessage(parseError)}`
          );
        }
      } catch (error) {
        if (error instanceof FrontMatterRefusedError) throw error;
        // If it's a frontmatter parse error we just threw, propagate it up.
        if (
          error instanceof Error &&
          error.message.startsWith("Failed to parse YAML frontmatter")
        ) {
          throw error;
        }
        // Rule not found in the requested format
        if (options.debug) {
          log.debug("File not found in requested format", {
            filePath,
            error: getLoggableErrorSummary(error),
          });
        }
        // Instead of failing immediately, try other formats below
      }
    }

    // Try to find in all formats if not found in the requested format or if no format was specified
    const formatsToSearch: RuleFormat[] = ["minsky", "cursor", "generic"];

    for (const format of formatsToSearch) {
      // Skip if we already checked this format above
      if (options.format === format) continue;

      const dirPath = this.getRuleDirPath(format);
      const filePath = join(dirPath, `${bareId}.mdc`);

      if (options.debug) {
        log.debug("Checking alternative format", { format, filePath });
      }

      try {
        // Check if file exists
        await this.fs.access(filePath);

        if (options.debug) {
          log.debug("File exists in alternative format", { filePath });
        }

        // File exists, read and parse it
        const content = String(await this.fs.readFile(filePath, "utf-8")) as string;

        try {
          const { data, content: ruleContent } = parseRuleFile(content, filePath);

          if (options.debug) {
            log.debug("Successfully parsed frontmatter in alternative format", {
              filePath,
              dataKeys: Object.keys(data),
              contentLength: ruleContent.length,
            });
          }

          // If we found the rule in a different format than requested, return with appropriate notice
          if (options.format && format !== options.format) {
            const originalFormat = format;
            const requestedFormat = options.format;

            // Return the rule in its original format, but with a notice that format conversion was requested
            // Future enhancement: We could implement actual format conversion here
            return {
              id: bareId,
              name: data.name,
              description: data.description,
              globs: data.globs,
              alwaysApply: data.alwaysApply,
              tags: data.tags,
              ...tierMetaFrom(data),
              content: ruleContent.trim(),
              format: originalFormat, // Return actual format, not requested format
              path: filePath,
              formatNote: `Rule found in '${originalFormat}' format but '${requestedFormat}' was requested. Format conversion is not supported yet.`,
            };
          }

          // Otherwise just return the rule as found
          return {
            id: bareId,
            name: data.name,
            description: data.description,
            globs: data.globs,
            alwaysApply: data.alwaysApply,
            tags: data.tags,
            ...tierMetaFrom(data),
            content: ruleContent.trim(),
            format,
            path: filePath,
          };
        } catch (parseError) {
          if (parseError instanceof FrontMatterRefusedError) throw parseError;
          // Re-throw with the file path so callers can surface the problem.
          // Silently swallowing YAML errors produces rules with empty frontmatter,
          // causing data loss during compile (e.g. globs/description wiped to {}).
          throw new Error(
            `Failed to parse YAML frontmatter in rule file "${filePath}": ${getErrorMessage(parseError)}`
          );
        }
      } catch (error) {
        if (error instanceof FrontMatterRefusedError) throw error;
        // If it's a frontmatter parse error we just threw, propagate it up.
        if (
          error instanceof Error &&
          error.message.startsWith("Failed to parse YAML frontmatter")
        ) {
          throw error;
        }
        // File doesn't exist in this format, try the next one
        if (options.debug) {
          log.debug("File not found in alternative format", {
            filePath,
            error: getLoggableErrorSummary(error),
          });
        }
        continue;
      }
    }

    // If we reach here, the rule was not found in any format
    if (options.debug) {
      log.error("Rule not found in any format", { id: bareId, requestedFormat: options.format });
    }

    if (options.format) {
      throw new Error(
        `Rule '${id}' not found in '${options.format}' format or any other available format`
      );
    } else {
      throw new Error(`Rule not found: ${id}`);
    }
  }

  /**
   * Find a rule by ID (alias for getRule with error handling)
   */
  async findRuleById(id: string, options: RuleOptions = {}): Promise<Rule | null> {
    try {
      return await this.getRule(id, options);
    } catch (error) {
      if (error instanceof FrontMatterRefusedError) throw error;
      // Return null if rule is not found, instead of throwing
      if (options.debug) {
        log.debug("Rule not found", { id, error: getLoggableErrorSummary(error) });
      }
      return null;
    }
  }

  /**
   * Create a new rule
   */
  async createRule(
    id: string,
    content: string,
    meta: RuleMeta,
    options: CreateRuleOptions = {}
  ): Promise<Rule> {
    const format = options.format || "minsky";
    const dirPath = this.getRuleDirPath(format);
    const filePath = join(dirPath, `${id}.mdc`);

    // Ensure directory exists
    await this.fs.mkdir(dirPath, { recursive: true });

    // Check if rule already exists
    if (this.existsSyncFn(filePath) && !options.overwrite) {
      throw new Error(`Rule already exists: ${id}. Use --overwrite to replace it.`);
    }

    // Clean up meta to remove undefined values that YAML can't handle
    const cleanMeta: RuleMeta = {};
    Object.entries(meta).forEach(([key, value]) => {
      if (value !== undefined) {
        cleanMeta[key] = value;
      }
    });

    // Use custom stringify function instead of matterStringify
    const fileContent = serializeYamlFrontmatter(content, cleanMeta);

    // Write the file
    await this.fs.writeFile(filePath, fileContent, "utf-8");

    log.debug("Rule created/updated", {
      _path: filePath,
      id,
      format,
      globs: cleanMeta.globs,
    });

    // Return the created rule
    return {
      id,
      ...cleanMeta,
      content,
      format,
      path: filePath,
    };
  }

  /**
   * Update an existing rule
   */
  async updateRule(
    id: string,
    options: UpdateRuleOptions,
    ruleOptions: RuleOptions = {}
  ): Promise<Rule> {
    const rule = await this.getRule(id, ruleOptions);

    // No changes needed
    if (!options.content && !options.meta) {
      return rule;
    }

    // Prepare updated meta
    const metaForFrontmatter: RuleMeta = {};
    const currentRuleMeta: Partial<RuleMeta> = {
      name: rule.name,
      description: rule.description,
      globs: rule.globs,
      alwaysApply: rule.alwaysApply,
      tags: rule.tags,
    };

    // Merge current rule meta with updates from options.meta
    const mergedMeta = { ...currentRuleMeta, ...options.meta };

    // Populate metaForFrontmatter with defined values from mergedMeta
    for (const key in mergedMeta) {
      if (
        Object.prototype.hasOwnProperty.call(mergedMeta, key) &&
        mergedMeta[key as keyof RuleMeta] !== undefined
      ) {
        metaForFrontmatter[key as keyof RuleMeta] = mergedMeta[key as keyof RuleMeta];
      }
    }

    // Content to use
    const updatedContent = options.content || rule.content;

    // Use custom stringify function instead of matterStringify
    const fileContent = serializeYamlFrontmatter(updatedContent, metaForFrontmatter);

    // Write the file
    await this.fs.writeFile(rule.path, fileContent, "utf-8");

    log.debug("Rule updated", {
      _path: rule.path,
      id,
      format: rule.format,
      contentChanged: !!options.content,
      metaChanged: !!options.meta,
    });

    return this.getRule(id, { format: rule.format, debug: ruleOptions.debug }); // Re-fetch to get updated rule
  }

  /**
   * Search for rules by content or metadata
   */
  async searchRules(options: SearchRuleOptions = {}): Promise<Rule[]> {
    // Get all rules first (with format filtering if specified)
    const rules = await this.listRules({
      format: options.format,
      tag: options.tag,
    });

    // No search query, just return the filtered rules
    if (!options.query) {
      return rules;
    }

    const searchTerm = options.query.toLowerCase();

    // Filter by search term
    return rules.filter((rule) => {
      // Search in content
      if (rule.content.toLowerCase().toString().includes(searchTerm)) {
        return true;
      }

      // Search in name
      if (rule.name && rule.name.toLowerCase().includes(searchTerm)) {
        return true;
      }

      // Search in description
      if (rule.description && rule.description.toLowerCase().includes(searchTerm)) {
        return true;
      }

      // Search in tags
      if (rule.tags && rule.tags.some((tag) => tag.toLowerCase().includes(searchTerm))) {
        return true;
      }

      return false;
    });
  }
}
