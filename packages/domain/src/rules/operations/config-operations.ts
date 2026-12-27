/**
 * Rules Configuration Operations
 *
 * Functions for reading/writing rules selection config (presets/enabled/disabled)
 * and enabling/disabling individual rules.
 */

import fs from "fs/promises";
import { join } from "path";
import { stringify as stringifyYaml } from "yaml";
import { log } from "@minsky/shared/logger";
import { parseYamlText } from "../../configuration/parse-config-text";
import { RuleService } from "../../rules";
import { deriveRulePresets, resolveActiveRules, type RuleTierInfo } from "../rule-selection";
import { readRuleSelectionConfig, type SelectionConfigFsDeps } from "../selection-resolution";
import { loadRuleCorpus } from "../corpus";
import { ValidationError, getLoggableErrorSummary } from "../../errors/index";
import type { RulesSelectionConfig, RulesConfigResult, RulesPresetsResult } from "./types";

// ─── Rules Selection Config ──────────────────────────────────────────────────

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An absent or empty (`null`) entry holds nothing that a write could lose. */
function isListOfTexts(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

function notChanged(problem: string): ValidationError {
  return new ValidationError(
    `The rules selection was not changed: ${problem}. Fix the file and try again.`
  );
}

/**
 * The read that a change starts from. A file that exists and cannot be read or
 * parsed stops the change: its empty selection would replace the stored lists
 * if the writer's own read then worked (mt#6005).
 */
async function readSelectionToChange(
  workspacePath: string,
  fsDeps: SelectionConfigFsDeps
): Promise<RulesSelectionConfig> {
  const config = await readRuleSelectionConfig(workspacePath, fsDeps);
  if (config.parseError !== undefined) throw notChanged(config.parseError);
  return config;
}

/**
 * Read the rules selection config (presets/enabled/disabled) from the project
 * config file (.minsky/config.yaml). Returns defaults if file doesn't exist.
 */
export async function readRulesSelectionConfig(
  workspacePath: string
): Promise<RulesSelectionConfig> {
  // Delegates to the shared reader (mt#573 SC2) rather than parsing the file a
  // second way. The compile seam and `RuleService` both read this config now,
  // and three hand-rolled YAML readers of one block is how they drift.
  return readRuleSelectionConfig(workspacePath, fs);
}

/**
 * Write the rules selection config back to the project config file.
 */
export async function writeRulesSelectionConfig(
  workspacePath: string,
  config: RulesSelectionConfig
): Promise<void> {
  const minskyDir = join(workspacePath, ".minsky");
  const configPath = join(minskyDir, "config.yaml");

  // Only a missing file is created fresh. Writing over one that cannot be read
  // or parsed would drop every other setting in it (mt#6055).
  let content = "";
  try {
    content = String(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw notChanged(`could not read ${configPath}: ${getLoggableErrorSummary(error)}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = parseYamlText(content) ?? {};
  } catch (error) {
    // `parseYamlText` errors carry a code and a position, never the file's text.
    throw notChanged(`could not parse ${configPath}: ${getLoggableErrorSummary(error)}`);
  }
  // Settings put on a list are lost in writing, and a plain value takes none. A
  // selection entry that is no list of texts reads as empty, so writing drops it.
  if (!isMapping(parsed)) {
    throw notChanged(`${configPath} does not hold a mapping of settings`);
  }
  const raw = parsed;
  const rules = raw.rules ?? {};
  if (!isMapping(rules)) {
    throw notChanged(`\`rules\` in ${configPath} does not hold a mapping of settings`);
  }
  const malformed = ["presets", "enabled", "disabled"].find((key) => !isListOfTexts(rules[key]));
  if (malformed) {
    throw notChanged(`\`rules.${malformed}\` in ${configPath} is not a list of texts`);
  }

  raw.rules = rules;
  rules.presets = config.presets;
  rules.enabled = config.enabled;
  rules.disabled = config.disabled;
  // `rung` is written back only when set, so a project that never declared one
  // does not acquire a `rung: null` line from an unrelated `rules disable`.
  if (config.rung !== undefined) rules.rung = config.rung;

  // Ensure directory exists
  try {
    await fs.mkdir(minskyDir, { recursive: true });
  } catch {
    // Already exists
  }

  await fs.writeFile(configPath, stringifyYaml(raw, { indent: 2 }), "utf8");
}

// ─── Enable / Disable ────────────────────────────────────────────────────────

/**
 * Every rule id this project could legitimately select: the `.minsky/rules/`
 * sources present on disk, plus the ids `init` can scaffold.
 *
 * The template ids are included deliberately (mt#4866 SC1). A user may reasonably
 * decline a rule `init` is about to write, or one they deleted by hand, and neither
 * appears in `listRules`. Validating against on-disk sources alone would reject
 * those as typos.
 *
 * Read from the shipped CORPUS rather than from the narrower list `init` writes,
 * so a declinable rule that ships but is not scaffolded is still a selectable id.
 *
 * mt#4974 SC6 re-pointed this from `DEFAULT_TEMPLATES` — the retired template
 * registry — to `loadRuleCorpus`. It is the same question asked of a different
 * source of truth: "which ids could this project legitimately name?" The move was
 * forced rather than optional, since deleting the template system removes the
 * only registry this had. Note the set got LARGER and more honest: the templates
 * offered 7 ids, of which 6 were ever written; the corpus offers 17, of which 4
 * are written today and 13 become selectable when Phase 2 (mt#573) lands.
 */
async function knownRuleIds(workspacePath: string): Promise<Set<string>> {
  const ruleService = new RuleService(workspacePath);
  const ids = new Set<string>();

  try {
    // `includeDeselected: true` (mt#573 SC2). This set is what `rules
    // enable|disable` validates an id against, so it must contain the rules the
    // project has ALREADY deselected — otherwise `rules disable X` succeeds and
    // the matching `rules enable X` is rejected as an unknown id, and the only
    // way back is hand-editing the config the command exists to manage.
    for (const rule of await ruleService.listRules({ includeDeselected: true })) ids.add(rule.id);
  } catch (error) {
    // A workspace with no `.minsky/rules/` yet is the fresh-init case, not a
    // failure: the corpus ids below still make validation meaningful. Surfaced
    // rather than swallowed, so a genuinely broken rules directory is visible.
    log.debug("rules selection: could not list on-disk rules while validating an id", {
      workspacePath,
      error: getLoggableErrorSummary(error),
    });
  }

  try {
    for (const rule of await loadRuleCorpus()) ids.add(rule.id);
  } catch (error) {
    // Same posture as above, and for the same reason: a missing corpus must not
    // turn a valid `rules disable` into a spurious "unknown rule id". The
    // on-disk ids collected above still make validation meaningful, and
    // `resolveRuleCorpusDir` has already failed loudly by the time we get here.
    log.debug("rules selection: could not load the shipped corpus while validating an id", {
      error: getLoggableErrorSummary(error),
    });
  }

  return ids;
}

/**
 * Throw unless `ruleId` names a rule this project could select.
 *
 * MUST run before any config read/write (mt#4866 SC1): the pre-fix behaviour was
 * `rules disable --id no-such-rule` returning success and persisting the unknown
 * id into the committed `.minsky/config.yaml`. Combined with the resolver defect
 * fixed in the same task, that config then resolved to zero rules.
 */
async function assertKnownRuleId(workspacePath: string, ruleId: string): Promise<void> {
  const known = await knownRuleIds(workspacePath);
  if (known.has(ruleId)) return;

  const suggestions = [...known].sort().slice(0, 8);
  throw new ValidationError(
    `Unknown rule id "${ruleId}" — it is neither a rule in .minsky/rules nor a rule ` +
      `minsky init can scaffold, so nothing would be selected. The project config was ` +
      `not written.\n\nKnown ids include: ${suggestions.join(", ")}${
        known.size > suggestions.length ? `, … (${known.size} total)` : ""
      }\n\nRun \`minsky rules list\` for the full set.`
  );
}

/**
 * Enable a rule by adding it to the enabled list and removing from disabled.
 */
export async function enableRule(
  workspacePath: string,
  ruleId: string,
  fsDeps: SelectionConfigFsDeps = fs
): Promise<{ enabled: string[]; disabled: string[] }> {
  await assertKnownRuleId(workspacePath, ruleId);

  const config = await readSelectionToChange(workspacePath, fsDeps);

  if (!config.enabled.includes(ruleId)) {
    config.enabled.push(ruleId);
  }
  // Remove from disabled if present
  config.disabled = config.disabled.filter((id) => id !== ruleId);

  await writeRulesSelectionConfig(workspacePath, config);
  return { enabled: config.enabled, disabled: config.disabled };
}

/**
 * Disable a rule by adding it to the disabled list and removing from enabled.
 */
export async function disableRule(
  workspacePath: string,
  ruleId: string,
  fsDeps: SelectionConfigFsDeps = fs
): Promise<{ enabled: string[]; disabled: string[] }> {
  await assertKnownRuleId(workspacePath, ruleId);

  const config = await readSelectionToChange(workspacePath, fsDeps);

  if (!config.disabled.includes(ruleId)) {
    config.disabled.push(ruleId);
  }
  // Remove from enabled if present
  config.enabled = config.enabled.filter((id) => id !== ruleId);

  await writeRulesSelectionConfig(workspacePath, config);
  return { enabled: config.enabled, disabled: config.disabled };
}

// ─── Config / Presets ────────────────────────────────────────────────────────

/**
 * Get the current rules configuration state including active rule count.
 */
export async function getRulesConfig(workspacePath: string): Promise<RulesConfigResult> {
  const config = await readRulesSelectionConfig(workspacePath);
  const { rules, tiers, ids } = await projectRuleTiers(workspacePath);

  const activeIds = resolveActiveRules(ids, config, {
    tiers,
    presets: deriveRulePresets(tiers, ids, config.rung),
  });

  return {
    success: true,
    presets: config.presets,
    enabled: config.enabled,
    disabled: config.disabled,
    activeRuleCount: activeIds.size,
    totalRuleCount: rules.length,
  };
}

/**
 * Every rule in the project, with the tier metadata selection resolves against.
 *
 * `includeDeselected: true` is REQUIRED here and is not a performance choice.
 * `listRules` honours selection by default (mt#573 SC2), so without it this
 * function would resolve a selection over a list that had already had that same
 * selection applied — `totalRuleCount` would equal `activeRuleCount`, and
 * `rules config` would report that nothing is deselected no matter what the
 * config says. The one command whose whole job is to show the selection would
 * be the one command unable to see it.
 */
async function projectRuleTiers(workspacePath: string): Promise<{
  rules: Awaited<ReturnType<RuleService["listRules"]>>;
  tiers: RuleTierInfo[];
  ids: string[];
}> {
  const ruleService = new RuleService(workspacePath);
  const rules = await ruleService.listRules({ includeDeselected: true });
  return {
    rules,
    tiers: rules.map((r) => ({ id: r.id, tier: r.tier, minimumRung: r.minimumRung })),
    ids: rules.map((r) => r.id),
  };
}

/**
 * List the preset bundles this project can offer, with their members (SC1).
 *
 * Derived from the tier metadata on the project's own rules, not from a
 * hand-typed table. Two consequences worth stating, because both look like bugs
 * and are not:
 *
 * - **A preset can be empty.** In a freshly initialized project `opinionated`
 *   resolves to nothing, because `init` scaffolds only the `base` tier until the
 *   selection surface (Phase 3, mt#4872) can ask the user about the rest. Empty
 *   is the honest answer; the pre-fix behaviour was six bundles naming 22 ids of
 *   which most were simply absent from the project.
 * - **In Minsky's own repository every preset is empty**, because this
 *   repository's 54 `.minsky/rules/*.mdc` predate the plane split and carry no
 *   `tier:`. Retiring those in favour of the shipped corpus is Phase 1c
 *   (mt#4871), not this task.
 *
 * Deriving from the PROJECT rather than from the shipped corpus is what makes
 * AT5 true by construction: a preset cannot name an id the project does not
 * have, because the ids come from the project. For a scaffolded project the two
 * derivations agree anyway — its rules ARE the corpus's copies, carrying the
 * corpus's tiers — and they diverge only where the user edited a tier locally,
 * in which case the local file is the truth about that project.
 *
 * Now takes `workspacePath`; it took no arguments and could not have answered
 * "which of these can this project receive?" at all.
 */
export async function getRulesPresets(workspacePath: string): Promise<RulesPresetsResult> {
  const config = await readRulesSelectionConfig(workspacePath);
  const { tiers, ids } = await projectRuleTiers(workspacePath);
  const derived = deriveRulePresets(tiers, ids, config.rung);

  const presets = Object.entries(derived)
    .map(([name, ruleIds]) => ({ name, ruleCount: ruleIds.length, rules: ruleIds }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { success: true, presets };
}
