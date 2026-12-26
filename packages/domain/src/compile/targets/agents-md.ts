/**
 * AGENTS.md Compile Target (new pipeline — mt#2992, Phase 1 of ADR-016
 * convergence)
 *
 * Ports the legacy `agents.md` target's content-assembly logic
 * (`packages/domain/src/rules/compile/targets/agents-md.ts`) onto the new
 * `compile` pipeline's rule source — see `claude-md.ts`'s module doc for the
 * shared rationale (dormancy, ordering, banner-unchanged) that applies here
 * identically.
 */

import { join } from "path";
import realFs from "fs/promises";
import { classifyRuleType, RuleType } from "../../rules/rule-classifier";
import type { Rule } from "../../rules/types";
import type { MinskyCompileTarget, MinskyTargetOptions, MinskyCompileFsDeps } from "../types";
import { evaluateSizeBudget } from "../size-budget";
import { loadShortText, readShortTextMode, SHORT_TEXT_MAX_BYTES } from "../short-text";
import { DEFAULT_AGENTS_MD_SIZE_BUDGET } from "../agents-md-size-budget";
import type { MinskyMonolithicCompileResult } from "../size-budget-report";
import {
  keepsRuleOutputs,
  loadAdaptedRules,
  ruleOutputsKeptMessage,
  type SkipLogFn,
  type DynamicImportFn,
} from "./rule-loader";
import { createSkipRecorder } from "./skip-recorder";
import {
  FILE_SPECIFIC_RULES_END,
  FILE_SPECIFIC_RULES_HEADING,
  MONOLITHIC_GENERATED_BANNER,
} from "../../rules/compile/banner-constants";
import { indexEntry } from "../scoped-rule-index";
import { parseGlobsField } from "../../rules/glob-matcher";
import { readDeclaredCompileTargets } from "../declared-targets";
import { isForeignMonolith, monolithicSkipIfNotOurs } from "../monolithic-ownership";

/**
 * Matches the legacy `rules/compile/targets/agents-md.ts` banner exactly (see claude-md.ts module doc).
 *
 * Imported rather than re-declared as of mt#4986 — see the sibling constant in
 * `claude-md.ts` for why.
 */
const AGENTS_MD_BANNER = MONOLITHIC_GENERATED_BANNER;

// `DEFAULT_AGENTS_MD_SIZE_BUDGET` is imported (not declared here) so both
// this new-pipeline target and the legacy `agents-md.ts` share one threshold
// and cannot silently re-diverge (mt#3076 — see `agents-md-size-budget.ts`
// for the full rationale, including why the thresholds were raised well
// above the mt#2802 originals).
export { DEFAULT_AGENTS_MD_SIZE_BUDGET };

/**
 * Default section mapping for AGENTS.md, ported unchanged from the legacy
 * target (mt#2868 removed the two orphan "Minsky Workflow" entries there;
 * carried forward here as-is).
 */
export const DEFAULT_AGENTS_MD_SECTIONS: Record<string, string[]> = {
  "Build & Test": ["bun_over_node", "tests"],
  "Code Style": ["comments", "constants-management"],
  Architecture: ["domain-oriented-modules", "architecture"],
  Testing: ["testing-standards", "test-infrastructure", "testing-boundaries"],
  "Git & PR Workflow": ["pr-description-guidelines"],
  Boundaries: ["operational-safety-dry-run-first", "terminal-command-best-practices"],
};

function agentsMdOutputPath(workspacePath: string): string {
  return join(workspacePath, "AGENTS.md");
}

/**
 * Build compiled content from rules and section mapping. Ports `buildContent`
 * from the legacy target 1:1 in behavior, operating on the legacy-shaped
 * `Rule[]` `loadAdaptedRules` produces.
 */
export function buildContent(
  allRules: Rule[],
  sectionMapping: Record<string, string[]>
): { content: string; rulesIncluded: string[]; rulesSkipped: string[] } {
  const ruleMap = new Map<string, Rule>();
  for (const rule of allRules) {
    ruleMap.set(rule.id, rule);
  }

  const mappedRuleIds = new Set<string>();
  for (const ruleIds of Object.values(sectionMapping)) {
    for (const id of ruleIds) {
      mappedRuleIds.add(id);
    }
  }

  const rulesIncluded: string[] = [];
  const sectionContents: Array<{ sectionName: string; rules: Rule[] }> = [];

  for (const [sectionName, ruleIds] of Object.entries(sectionMapping)) {
    const sectionRules: Rule[] = [];
    for (const ruleId of ruleIds) {
      const rule = ruleMap.get(ruleId);
      if (rule) {
        sectionRules.push(rule);
        rulesIncluded.push(ruleId);
      }
      // If rule not found, silently skip
    }
    if (sectionRules.length > 0) {
      sectionContents.push({ sectionName, rules: sectionRules });
    }
  }

  const generalRules: Rule[] = [];
  for (const rule of allRules) {
    if (!mappedRuleIds.has(rule.id)) {
      const ruleType = classifyRuleType(rule);
      if (ruleType === RuleType.ALWAYS_APPLY) {
        generalRules.push(rule);
        rulesIncluded.push(rule.id);
      }
    }
  }

  const rulesSkipped: string[] = [];
  for (const rule of allRules) {
    if (!rulesIncluded.includes(rule.id)) {
      rulesSkipped.push(rule.id);
    }
  }

  const lines: string[] = [];
  lines.push(AGENTS_MD_BANNER);
  lines.push("");
  lines.push("# Project Instructions");
  lines.push("");

  for (const { sectionName, rules } of sectionContents) {
    lines.push(`## ${sectionName}`);
    lines.push("");
    for (const rule of rules) {
      const content = rule.content.trim();
      if (content) {
        lines.push(content);
        lines.push("");
      }
    }
  }

  if (generalRules.length > 0) {
    lines.push("## General");
    lines.push("");
    for (const rule of generalRules) {
      const content = rule.content.trim();
      if (content) {
        lines.push(content);
        lines.push("");
      }
    }
  }

  return { content: lines.join("\n"), rulesIncluded, rulesSkipped };
}

/** A project using the Codex target without Claude rules gets pointers for on-demand file use.
 * Keep the repository's existing multi-client output and its separate short text unchanged.
 */
function buildProjectInstructions(
  rules: Rule[],
  targets: string[] | undefined,
  shortGuide?: { text: string; codexOnly: boolean }
) {
  const ownIndex = targets?.includes("agents.md") && !targets.includes("claude-rules");
  const remaining = rules.filter((rule) => rule.alwaysApply !== true);
  const hasModule = remaining.some(
    (rule) => rule.path.endsWith("/rule.ts") && parseGlobsField(rule.globs).length
  );
  // Markdown carries its own globs. Only the compiler can safely recover the
  // patterns of a TypeScript rule, so keep the index when a project needs one.
  if (shortGuide) {
    const { text: shortText, codexOnly } = shortGuide;
    const content =
      codexOnly && ownIndex && hasModule ? withIndex(shortText, remaining, true) : shortText;
    if (content !== shortText && Buffer.byteLength(content) > SHORT_TEXT_MAX_BYTES) {
      throw new Error(
        "The short Codex guide and file-specific rule index exceed 32,768 bytes. " +
          "Shorten the guide or reduce the selected rules before compiling."
      );
    }
    return { content, rulesIncluded: [], rulesSkipped: rules.map((rule) => rule.id) };
  }
  if (!ownIndex) return buildContent(rules, DEFAULT_AGENTS_MD_SECTIONS);
  const always = rules.filter((rule) => rule.alwaysApply === true);
  const result = buildContent(always, DEFAULT_AGENTS_MD_SECTIONS);
  result.rulesSkipped = remaining.map((rule) => rule.id);
  result.content = withIndex(result.content, remaining, hasModule);
  return result;
}

function withIndex(content: string, remaining: Rule[], hasModule: boolean): string {
  const entries = remaining
    .flatMap((rule) => {
      const globs = parseGlobsField(rule.globs);
      return globs.length ? [indexEntry(rule.id, rule.path, globs)] : [];
    })
    .sort();
  if (entries.length > 0) {
    content += [
      "",
      FILE_SPECIFIC_RULES_HEADING,
      "",
      "Before editing a file, read the rules whose globs match its path.",
      "",
      ...(hasModule ? ["Read matching TypeScript modules as text. Do not run them.", ""] : []),
      ...entries,
      FILE_SPECIFIC_RULES_END,
      "",
    ].join("\n");
  }
  return content;
}

/** Build the agents.md target, injecting fs/dynamicImport/skip-log/setting for tests. */
function makeAgentsMdTarget(
  dynamicImport?: DynamicImportFn,
  onSkip?: SkipLogFn,
  readMode: typeof readShortTextMode = readShortTextMode
): MinskyCompileTarget {
  return {
    id: "agents.md",
    displayName: "AGENTS.md",

    defaultOutputPath(workspacePath: string): string {
      return agentsMdOutputPath(workspacePath);
    },

    async listOutputFiles(
      options: MinskyTargetOptions,
      workspacePath: string,
      fsDeps?: MinskyCompileFsDeps
    ): Promise<string[]> {
      // mt#4986 SC4 — see `claude-md.ts`'s `listOutputFiles` for the rationale.
      const outputPath = options.outputPath || agentsMdOutputPath(workspacePath);
      return (await isForeignMonolith(outputPath, fsDeps)) ? [] : [outputPath];
    },

    async compile(
      options: MinskyTargetOptions,
      workspacePath: string,
      fsDeps?: MinskyCompileFsDeps
    ): Promise<MinskyMonolithicCompileResult> {
      const fs = fsDeps ?? (realFs as MinskyCompileFsDeps);
      // mt#3119: capture the loader's FAILURE skips so they reach the result.
      const recorder = createSkipRecorder(onSkip, "rule");
      const { record: recordSkip, reasons: skipReasons, sources: skippedSources } = recorder;
      const rules = await loadAdaptedRules(workspacePath, fs, recordSkip, dynamicImport);

      // With the short text on, no rule body is in the output.
      const mode = await readMode(workspacePath, fs);
      const shortText = mode
        ? { text: await loadShortText(workspacePath, "codex", fs), codexOnly: mode === "codex" }
        : undefined;
      const { content, rulesIncluded, rulesSkipped } = buildProjectInstructions(
        rules,
        await readDeclaredCompileTargets(workspacePath, fs),
        shortText
      );

      const sizeEvaluation = evaluateSizeBudget({
        sizeChars: content.length,
        rules,
        includedIds: rulesIncluded,
        defaultBudget: DEFAULT_AGENTS_MD_SIZE_BUDGET,
        override: options.sizeBudget,
      });

      const outputPath = options.outputPath || agentsMdOutputPath(workspacePath);
      const contentsByPath = new Map<string, string>([[outputPath, content]]);

      // mt#4986 SC1 — see `claude-md.ts`'s sibling guard for why this is the
      // floor rather than target selection alone.
      const foreignSkip = await monolithicSkipIfNotOurs(outputPath, fs);
      if (foreignSkip !== undefined) {
        return {
          target: "agents.md",
          filesWritten: [],
          // Nothing was included — see the sibling guard in `claude-md.ts`.
          definitionsIncluded: [],
          definitionsSkipped: [...rulesSkipped, ...rulesIncluded],
          skipReasons,
          skippedSources,
          skippedForeignOutputs: [foreignSkip],
          content: options.dryRun ? content : undefined,
          contentsByPath: options.dryRun ? new Map<string, string>() : undefined,
          sizeChars: sizeEvaluation.sizeChars,
          sizeBudget: sizeEvaluation.budget,
          sizeBudgetStatus: sizeEvaluation.status,
          topContributors: sizeEvaluation.topContributors,
          ruleContentChars: sizeEvaluation.ruleContentChars,
          perRuleViolations: sizeEvaluation.perRuleViolations,
        };
      }

      // mt#6318 — see `claude-md.ts`'s sibling guard: AGENTS.md is left as it is while a rule
      // source cannot be read.
      if (keepsRuleOutputs(options, skippedSources)) {
        recordSkip(ruleOutputsKeptMessage("agents.md", "AGENTS.md", skippedSources));
        return {
          target: "agents.md",
          filesWritten: [],
          definitionsIncluded: [],
          definitionsSkipped: [...rulesSkipped, ...rulesIncluded],
          skipReasons,
          skippedSources,
          sizeChars: sizeEvaluation.sizeChars,
          sizeBudget: sizeEvaluation.budget,
          sizeBudgetStatus: sizeEvaluation.status,
          topContributors: sizeEvaluation.topContributors,
          ruleContentChars: sizeEvaluation.ruleContentChars,
          perRuleViolations: sizeEvaluation.perRuleViolations,
        };
      }

      if (!options.dryRun) {
        await fs.writeFile(outputPath, content, "utf-8");
      }

      return {
        target: "agents.md",
        filesWritten: [outputPath],
        definitionsIncluded: rulesIncluded,
        definitionsSkipped: rulesSkipped,
        skipReasons,
        skippedSources,
        content: options.dryRun ? content : undefined,
        contentsByPath: options.dryRun ? contentsByPath : undefined,
        sizeChars: sizeEvaluation.sizeChars,
        sizeBudget: sizeEvaluation.budget,
        sizeBudgetStatus: sizeEvaluation.status,
        topContributors: sizeEvaluation.topContributors,
        ruleContentChars: sizeEvaluation.ruleContentChars,
        perRuleViolations: sizeEvaluation.perRuleViolations,
      };
    },
  };
}

export const agentsMdTarget = makeAgentsMdTarget();

/** Export factory for test injection */
export { makeAgentsMdTarget };
