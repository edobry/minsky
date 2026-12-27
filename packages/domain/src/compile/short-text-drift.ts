/**
 * The drift check of the short always-loaded text. The text is written by hand from the rules, so
 * a change to a rule does not reach it. A file beside the source holds, per always-loaded rule, a
 * hash of the body the text was last compared with. No compile reads it; a test does.
 */

import { createHash } from "crypto";
import { SHORT_TEXT_SOURCE } from "./short-text";

export const SHORT_TEXT_COMPARED = ".minsky/rules/always-loaded/compared.json";

const WHAT_THE_SHORT_TEXT_IS =
  `${SHORT_TEXT_SOURCE} is a short, hand-written version of the always-loaded rules, which ` +
  `replaces them in CLAUDE.md and AGENTS.md when compile.shortText is on. No compile copies a ` +
  `rule change into it.`;

/**
 * The hash of a rule body as the compile would emit it, with its algorithm named. The name also
 * keeps the secret scan from reading a hash stored under a rule such as `key-workflows` as an API
 * key.
 */
export function hashRuleBody(content: string): string {
  return `sha256:${createHash("sha256").update(content.trim()).digest("hex")}`;
}

/**
 * One sentence per always-loaded rule that changed since the comparison, is not listed, or is
 * listed but no longer always-loaded.
 *
 * @param rules The always-loaded rules as they are now.
 * @param compared Rule id to the hash stored at the last comparison.
 */
export function findShortTextDrift(
  rules: ReadonlyArray<{ id: string; content: string }>,
  compared: Readonly<Record<string, string>>
): string[] {
  const todo = (id: string, hash: string): string =>
    `${WHAT_THE_SHORT_TEXT_IS} Compare .minsky/rules/${id}.mdc with ${SHORT_TEXT_SOURCE} and ` +
    `change that text if it needs it (if it does not, say why in the pull request). Then store ` +
    `the new hash by hand: in ${SHORT_TEXT_COMPARED}, set the line "${id}": "${hash}".`;

  const problems = rules.flatMap((rule) => {
    const hash = hashRuleBody(rule.content);
    const stored = compared[rule.id];
    if (stored === hash) return [];
    const what = stored === undefined ? "is not listed" : "changed since it was compared";
    return [`Always-loaded rule "${rule.id}" ${what}. ${todo(rule.id, hash)}`];
  });

  const present = new Set(rules.map((rule) => rule.id));
  const gone = Object.keys(compared)
    .filter((id) => !present.has(id))
    .map(
      (id) =>
        `Rule "${id}" is listed in ${SHORT_TEXT_COMPARED} but is not an always-loaded rule. ` +
        `${WHAT_THE_SHORT_TEXT_IS} Check whether that text still states the rule, then remove ` +
        `the entry.`
    );

  return [...problems, ...gone];
}
