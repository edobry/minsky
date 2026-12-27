/**
 * Rule search over the rule files themselves (mt#6031).
 *
 * The corpus is a few dozen small files, so it is read and scored on every query.
 * There is no index to build, to go stale or to be empty.
 */
import type { Rule } from "./types";

/** What a search answer says about how it searched. */
export const RULE_SEARCH_METHOD = "rule-files-text";

export interface RuleTextMatch {
  rule: Rule;
  /** 0 to 1, higher is closer. 1 means the query is the rule's own name. */
  score: number;
}

const STOP_WORDS = new Set(
  (
    "a an and are as at be by do does for from how i if in is it its my of on or " +
    "should that the this to use what when which with write"
  ).split(" ")
);

const NAME_WEIGHT = 1;
const SUMMARY_WEIGHT = 0.7;
const BODY_WEIGHT = 0.3;

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Plural "s" only, so that "commits" and "commit" are the same word. */
function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** A space-delimited form of the text, for whole-phrase containment. */
function phrase(text: string): string {
  return ` ${words(text).map(stem).join(" ")} `;
}

/**
 * How many of the query's words count towards a score. A long prompt is then
 * measured by the words a rule does match, not by how long the prompt is.
 */
const SCORED_WORDS = 5;

/** The largest few, added up. */
function sumOfLargest(values: number[]): number {
  return [...values]
    .sort((a, b) => b - a)
    .slice(0, SCORED_WORDS)
    .reduce((sum, v) => sum + v, 0);
}

/**
 * Make a rule's matched fields the types the search expects. Frontmatter is not
 * validated on read, so `tags: git` or `name: 2024` reach here as they are.
 */
export function normalizeRuleText(rule: Rule): { rule: Rule; odd: string[] } {
  const raw: { name?: unknown; description?: unknown; tags?: unknown } = rule;
  const odd: string[] = [];
  const text = (field: "name" | "description"): string | undefined => {
    const value = raw[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") return value;
    odd.push(field);
    return String(value);
  };

  const name = text("name");
  const description = text("description");
  let tags: string[] | undefined;
  if (raw.tags !== undefined && raw.tags !== null) {
    if (Array.isArray(raw.tags) && raw.tags.every((t) => typeof t === "string")) {
      tags = raw.tags;
    } else {
      odd.push("tags");
      tags = [raw.tags].flat().map(String);
    }
  }

  return { rule: { ...rule, name, description, tags }, odd };
}

/**
 * Score every rule against the query and return the ones that share at least one
 * word with it, best first. A rule whose id or name IS the query comes first.
 */
export function searchRuleTexts(rules: Rule[], query: string): RuleTextMatch[] {
  const all = words(query);
  const meaningful = all.filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  const terms = [...new Set((meaningful.length > 0 ? meaningful : all).map(stem))];
  if (terms.length === 0) return [];

  const wanted = phrase(query);
  const docs = rules.map((rule) => {
    const name = `${rule.id} ${rule.name ?? ""}`;
    const summary = `${rule.description ?? ""} ${(rule.tags ?? []).join(" ")}`;
    return {
      rule,
      exact: [rule.id, rule.name ?? ""].some((n) => phrase(n) === wanted),
      name: new Set(words(name).map(stem)),
      summary: new Set(words(summary).map(stem)),
      body: new Set(words(rule.content).map(stem)),
      head: [rule.id, rule.name ?? "", rule.description ?? ""].map(phrase),
      text: phrase(rule.content),
    };
  });

  // A word that few rules contain says more about which rule is wanted. A word
  // that no rule contains says nothing about any of them, so it does not count.
  const weighted = terms.flatMap((term) => {
    const found = docs.filter(
      (d) => d.name.has(term) || d.summary.has(term) || d.body.has(term)
    ).length;
    return found === 0 ? [] : [{ term, weight: Math.log(1 + docs.length / (1 + found)) }];
  });
  const total = sumOfLargest(weighted.map((w) => w.weight));

  const matches: RuleTextMatch[] = [];
  for (const doc of docs) {
    const covered = sumOfLargest(
      weighted.map(({ term, weight }) => {
        const field = doc.name.has(term)
          ? NAME_WEIGHT
          : doc.summary.has(term)
            ? SUMMARY_WEIGHT
            : doc.body.has(term)
              ? BODY_WEIGHT
              : 0;
        return field * weight;
      })
    );
    if (doc.exact) {
      matches.push({ rule: doc.rule, score: 1 });
      continue;
    }
    if (covered === 0) continue;

    let score = (0.8 * covered) / total;
    if (doc.head.some((h) => h.includes(wanted))) score += 0.1;
    if (doc.text.includes(wanted)) score += 0.05;
    matches.push({ rule: doc.rule, score });
  }

  return matches.sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id));
}
