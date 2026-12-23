/**
 * A ceiling on the shipped rule text that loads at every start.
 *
 * A technical guard of the packs work, not a product limit. Codex reads
 * 32,768 bytes of `AGENTS.md` unless its limit is raised, and a project's own
 * text shares that space with Minsky's. A ceiling at 32,768 would pass with
 * nothing left for the project, so the ceiling sits near what ships today
 * (25,787 bytes, measured 2026-12-23).
 */

export const SHIPPED_ALWAYS_LOADED_CEILING_BYTES = 28_000;

/** The slice of a shipped rule this count reads. */
export interface AlwaysLoadedCandidate {
  readonly rule: { readonly alwaysApply?: boolean };
  /** The rule file as it ships, header included. */
  readonly raw: string;
}

/** The text of a rule file below its header block. */
export function ruleTextBelowHeader(raw: string): string {
  const lines = raw.split("\n");
  if (lines[0] !== "---") return raw;
  const close = lines.indexOf("---", 1);
  return close === -1 ? raw : lines.slice(close + 1).join("\n");
}

/** Bytes of text below the header, summed over the rules that load at every start. */
export function alwaysLoadedRuleBytes(rules: readonly AlwaysLoadedCandidate[]): number {
  return rules
    .filter((candidate) => candidate.rule.alwaysApply === true)
    .reduce((sum, candidate) => sum + Buffer.byteLength(ruleTextBelowHeader(candidate.raw)), 0);
}
