/**
 * Which plans get a second reading by another model before READY (/plan-task Step 4, the second reading).
 *
 * A reading costs a model run, so it is spent where a plan is most likely to hide a gap its own
 * author cannot see. The signs below are read off the spec TEXT with patterns, so that two planners
 * and a script reach the same answer and nobody has to judge whether work "feels hard". They are
 * deliberately rough: a sign says "this plan commits to something expensive to undo", never "this
 * plan is wrong".
 *
 * Pure: no I/O. `scripts/plan-reading-signs.ts` is the command around it.
 */

export const PLAN_READING_SIGNS = ["several-prs", "all-agents-rule", "live-data"] as const;
export type PlanReadingSign = (typeof PLAN_READING_SIGNS)[number];

export interface PlanReadingVerdict {
  /** Signs that hold, in the order of `PLAN_READING_SIGNS`. */
  signs: PlanReadingSign[];
  /** True when at least one sign holds: the plan gets a second reading. */
  read: boolean;
}

/** A `## ` section: its heading line and everything up to the next `## ` heading or the end. */
function sectionPattern(names: string): RegExp {
  return new RegExp(`^##[ \\t]+(?:${names})\\b[^\\n]*(?:\\n(?!##[ \\t])[^\\n]*)*\\n?`, "gim");
}

/** Sections a planning pass appends. They are the plan's OUTPUT, so no sign is read from them. */
const PLANNING_OUTPUT_SECTIONS = "Planning Audit|Gap Report|Second reading|Required actions";

/**
 * The spec without what a planning pass appended to it. Each such section is removed up to
 * the next `## ` heading and no further: a plan is often amended BELOW an earlier gap report,
 * and that amendment is the plan.
 */
export function specWithoutPlanningOutput(spec: string): string {
  return spec.replace(sectionPattern(PLANNING_OUTPUT_SECTIONS), "");
}

const SCOPE_HEADING = /^##\s+Scope\s*$/im;
const OUT_OF_SCOPE = /out[- ]of[- ]scope/i;

/** The `## Scope` section: where it starts, where its body starts, and where it ends. */
function scopeSection(spec: string): { start: number; body: number; end: number } | null {
  const heading = SCOPE_HEADING.exec(spec);
  if (!heading) return null;
  const body = heading.index + heading[0].length;
  const next = /^##\s/m.exec(spec.slice(body));
  return { start: heading.index, body, end: next ? body + next.index : spec.length };
}

/** The `In scope` half of `## Scope`: from the heading to "Out of scope" or the next `## `. */
export function inScopeText(spec: string): string {
  const scope = scopeSection(spec);
  if (!scope) return "";
  const text = spec.slice(scope.body, scope.end);
  const out = OUT_OF_SCOPE.exec(text);
  // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at the ASCII word "out"
  return out ? text.slice(0, out.index) : text;
}

/**
 * What the plan itself says: the spec without planning output, without its `## Context` or
 * `## Background`, without the out-of-scope half of `## Scope`, and without quoted lines.
 * Those parts talk about other work, about what is NOT done, or in someone else's words.
 */
export function planText(spec: string): string {
  let text = specWithoutPlanningOutput(spec).replace(sectionPattern("Context|Background"), "");
  const scope = scopeSection(text);
  if (scope) {
    const out = OUT_OF_SCOPE.exec(text.slice(scope.body, scope.end));
    // eslint-disable-next-line custom/no-unsafe-string-truncation -- both cuts are at ASCII text
    if (out) text = text.slice(0, scope.body + out.index) + text.slice(scope.end);
  }
  return text.replace(/^[ \t]*>.*$/gm, "");
}

const NUMBER_WORD = "(?:two|three|four|five|six|several|multiple|[2-9])";

const SEVERAL_PRS: readonly RegExp[] = [
  new RegExp(`\\b${NUMBER_WORD}\\s+(?:separate\\s+|sequential\\s+)?(?:pull requests|PRs)\\b`, "i"),
  /^#{2,4}\s*(?:phase|wave|stage|PR)\s*[2-9]\b/im,
  /\bone (?:pull request|PR) (?:per|each)\b/i,
];

const ALL_AGENTS_RULE: readonly RegExp[] = [
  /\.minsky\/rules\//,
  /\balways-?loaded\b/i,
  /\balwaysApply\b/,
  /\b(?:CLAUDE|AGENTS)\.md\b/,
];

const LIVE_DATA: readonly RegExp[] = [
  /\bbackfill/i,
  /--execute\b/,
  /\bdata migration\b/i,
  /\bmigrations?\/\d|\bdrizzle\/|\bnew migration\b|\bschema migration\b/i,
  /\bproduction (?:data|database|rows|records|table)\b/i,
];

function any(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Read the signs off a spec.
 *
 * - `several-prs`: the plan itself (`planText`) says the work lands as more than one pull
 *   request or phase.
 * - `all-agents-rule`: the in-scope work changes a rule every agent loads.
 * - `live-data`: the in-scope work changes stored data: a migration, a backfill, an `--execute` run.
 *
 * The last two look at the `In scope` text only, so naming a rule or a migration as context, or
 * ruling it out of scope, does not trip them. The first cannot be tied to one section, because a
 * plan says how it lands in its summary, its criteria or a phase heading; it reads everything
 * except background, the out-of-scope half and quotations. A sentence in the plan that merely
 * mentions several pull requests, such as an example in a criterion, still sets it.
 */
export function planReadingSigns(spec: string): PlanReadingVerdict {
  const scope = inScopeText(specWithoutPlanningOutput(spec));
  const signs: PlanReadingSign[] = [];
  if (any(SEVERAL_PRS, planText(spec))) signs.push("several-prs");
  if (any(ALL_AGENTS_RULE, scope)) signs.push("all-agents-rule");
  if (any(LIVE_DATA, scope)) signs.push("live-data");
  return { signs, read: signs.length > 0 };
}
