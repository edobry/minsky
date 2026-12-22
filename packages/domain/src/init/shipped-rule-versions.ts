/**
 * Which contents Minsky has shipped for each product corpus rule (mt#5874).
 *
 * `init --overwrite` replaces an installed rule only when its content is a
 * shipped version, and `config doctor` calls a rule outdated on the same test.
 * The list is `./rule-version-history.generated.ts`: generated, because an
 * installed Minsky has no git history to ask.
 *
 * ## Line endings and the final newline do not make a rule edited
 *
 * Git (`core.autocrlf`) and editors change both without anyone writing a word,
 * and replacing such a file loses nothing the user wrote. Every other
 * difference, a single space included, is treated as an edit.
 */

import { createHash } from "crypto";
import path from "path";

import type { FsLike } from "../interfaces/fs-like";

export type RuleVersionTable = Readonly<Record<string, readonly string[]>>;

export const GENERATE_VERSIONS_COMMAND = "bun scripts/generate-rule-version-history.ts";

/** CRLF as LF, and exactly one final newline. */
export function normalizeRuleContent(content: string): string {
  return `${content.replace(/\r\n/g, "\n").replace(/\n+$/, "")}\n`;
}

/** The hash the version list records for a rule content. */
export function hashRuleVersion(content: string): string {
  return createHash("sha256").update(normalizeRuleContent(content), "utf-8").digest("hex");
}

/** Did Minsky ship this content under this rule id? */
export function isShippedRuleVersion(
  id: string,
  content: string,
  versions: RuleVersionTable
): boolean {
  return versions[id]?.includes(hashRuleVersion(content)) ?? false;
}

/**
 * A failure message when a corpus rule's current content is not listed.
 *
 * Checking the current content is what keeps the previous one listed without
 * reading git history (CI clones are shallow): every version was current once,
 * and had to be recorded then.
 */
export function findUnrecordedRules(
  corpus: ReadonlyArray<{ id: string; raw: string }>,
  versions: RuleVersionTable
): string | undefined {
  const missing = corpus.filter((r) => !isShippedRuleVersion(r.id, r.raw, versions));
  if (missing.length === 0) return undefined;
  return (
    `Corpus rule(s) changed without being recorded: ${missing.map((r) => r.id).join(", ")}. ` +
    `Run \`${GENERATE_VERSIONS_COMMAND}\` and commit the result, or projects that have this ` +
    `version will later be told their copy was edited.`
  );
}

/**
 * Installed rules that are an older shipped version: the ones
 * `init --overwrite` would replace. Current and edited rules are left out.
 */
export async function findOutdatedRules(
  rulesDirPath: string,
  corpus: ReadonlyArray<{ id: string; raw: string }>,
  fs: Pick<FsLike, "exists" | "readFile">,
  versions: RuleVersionTable
): Promise<string[]> {
  const outdated: string[] = [];
  for (const rule of corpus) {
    const target = path.join(rulesDirPath, `${rule.id}.mdc`);
    if (!(await fs.exists(target))) continue;
    const installed = String(await fs.readFile(target, "utf-8"));
    if (hashRuleVersion(installed) === hashRuleVersion(rule.raw)) continue;
    if (isShippedRuleVersion(rule.id, installed, versions)) outdated.push(rule.id);
  }
  return outdated.sort();
}
