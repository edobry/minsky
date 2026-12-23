/**
 * Which plans get a second reading by another model before READY (/plan-task Step 3.5).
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

/** Sections a planning pass appends. They are the plan's OUTPUT, so no sign is read from them. */
const PLANNING_OUTPUT_HEADING =
  /^##\s+(Planning Audit|Gap Report|Second reading|Required actions)\b/im;

/** The spec without what a planning pass appended to it. */
export function specBeforePlanningOutput(spec: string): string {
  const match = PLANNING_OUTPUT_HEADING.exec(spec);
  // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at a `#` that starts a line
  return match ? spec.slice(0, match.index) : spec;
}

/** The `In scope` half of `## Scope`: from the heading to "Out of scope" or the next `## `. */
export function inScopeText(spec: string): string {
  const start = /^##\s+Scope\s*$/im.exec(spec);
  if (!start) return "";
  const rest = spec.slice(start.index + start[0].length);
  const end = /^##\s|out[- ]of[- ]scope/im.exec(rest);

  return end ? rest.slice(0, end.index) : rest;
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
 * - `several-prs`: the plan itself says the work lands as more than one pull request or phase.
 * - `all-agents-rule`: the in-scope work changes a rule every agent loads.
 * - `live-data`: the in-scope work changes stored data: a migration, a backfill, an `--execute` run.
 *
 * The last two look at the `In scope` text only, so naming a rule or a migration as context, or
 * ruling it out of scope, does not trip them.
 */
export function planReadingSigns(spec: string): PlanReadingVerdict {
  const body = specBeforePlanningOutput(spec);
  const scope = inScopeText(body);
  const signs: PlanReadingSign[] = [];
  if (any(SEVERAL_PRS, body)) signs.push("several-prs");
  if (any(ALL_AGENTS_RULE, scope)) signs.push("all-agents-rule");
  if (any(LIVE_DATA, scope)) signs.push("live-data");
  return { signs, read: signs.length > 0 };
}
