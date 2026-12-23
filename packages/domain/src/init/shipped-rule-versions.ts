/**
 * Which contents Minsky has shipped for each product corpus rule (mt#5874).
 *
 * `init --overwrite` replaces an installed rule only when its content is a
 * shipped version, and `config doctor` calls a rule outdated on the same test.
 * The list is `./rule-version-history.generated.ts`: generated, because an
 * installed Minsky has no git history to ask.
 *
 * The current content of a rule is shipped by being current and is compared
 * directly; the list holds the versions before it. Requiring the current one to
 * be listed made two branches that changed the same rule conflict, and left the
 * merged text unlisted on `main` (mt#6011).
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
