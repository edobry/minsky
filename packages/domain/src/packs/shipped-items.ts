/**
 * The table of what Minsky ships into a project, with the pack of each item.
 *
 * This is the one place that says which pack an item belongs to. It is kept by
 * hand. What ships is decided elsewhere: the rules folder
 * (`../rules/corpus/`), `SHIPPED_SKILLS` (`../skills/shipped-skills.ts`) and
 * `OBSERVABILITY_BASELINE_HOOKS` (`../setup/hook-provisioning.ts`).
 * `./shipped-items.test.ts` reads those three and fails when the table and
 * they differ in either direction, so an item cannot start to ship without a
 * pack.
 *
 * Nothing filters by this table yet. The pack names are provisional and live
 * in `./pack-names.ts`.
 *
 * Not in the table: what Minsky does not ship into projects, such as the agent
 * definitions and the git hooks of the Minsky repository.
 */

import { PACK, PACK_NAMES, type PackName } from "./pack-names";

export type ShippedItemKind = "rule" | "skill" | "hook";

/**
 * What a hook can do to an action of the agent.
 *
 *   - `observes`: it records or reports; the action runs as it would without it.
 *   - `may-refuse`: it can stop the action.
 *   - `can-approve`: it can let the action run without the client's own
 *     permission prompt. Kept apart from `may-refuse` because the risk is the
 *     opposite one: a missing refusal leaves the client's prompt in place, a
 *     wrong approval removes it.
 */
export const HOOK_ABILITIES = ["observes", "may-refuse", "can-approve"] as const;
export type HookAbility = (typeof HOOK_ABILITIES)[number];

interface ItemBase {
  /** A rule id, a skill folder name, or a hook file name without `.ts`. */
  readonly name: string;
  readonly pack: PackName;
}

export type ShippedItem =
  | (ItemBase & { readonly kind: "rule" })
  | (ItemBase & { readonly kind: "skill" })
  | (ItemBase & { readonly kind: "hook"; readonly ability: HookAbility });

const rule = (name: string, pack: PackName): ShippedItem => ({ kind: "rule", name, pack });
const skill = (name: string, pack: PackName): ShippedItem => ({ kind: "skill", name, pack });
const hook = (name: string, pack: PackName, ability: HookAbility): ShippedItem => ({
  kind: "hook",
  name,
  pack,
  ability,
});

export const SHIPPED_ITEMS: readonly ShippedItem[] = [
  rule("ai-linter-autofix-guideline", PACK.core),
  rule("architectural-bypass-prevention", PACK.core),
  rule("cockpit-deeplinks", PACK.core),
  rule("constants-management", PACK.core),
  rule("dont-ignore-errors", PACK.core),
  rule("ensure-ascii-code-symbols", PACK.core),
  rule("git-safety", PACK.core),
  rule("json-parsing", PACK.core),
  rule("key-workflows", PACK.core),
  rule("meta-cognitive-boundary-protocol", PACK.core),
  rule("minsky-rule-selection", PACK.core),
  rule("minsky-session-workflow", PACK.core),
  rule("operational-safety-dry-run-first", PACK.core),
  rule("subagent-dispatch-cadence", PACK.core),
  rule("task-lifecycle-external-deliverable", PACK.core),
  rule("task-status-workflow-protocol", PACK.core),
  rule("test-expectations", PACK.core),
  rule("verification-checklist", PACK.core),

  skill("classify-before-deferring", PACK.core),
  skill("create-task", PACK.core),
  skill("error-handling", PACK.core),
  skill("git-safety", PACK.core),
  skill("implement-task", PACK.core),
  skill("merge-coordination", PACK.core),
  skill("orchestrate", PACK.core),
  skill("plan-task", PACK.core),
  skill("prepare-pr", PACK.core),
  skill("verify-task", PACK.core),

  hook("record-conversation-run-state", PACK.core, "observes"),
  hook("transcript-ingest-on-session-end", PACK.core, "observes"),
];

/** The table name of a hook, from its file name in the list of shipped hooks. */
export function hookItemName(fileName: string): string {
  return fileName.replace(/\.ts$/, "");
}

/** The pack of one shipped item, or `undefined` when it has no row. */
export function packOf(
  kind: ShippedItemKind,
  name: string,
  items: readonly ShippedItem[] = SHIPPED_ITEMS
): PackName | undefined {
  return items.find((item) => item.kind === kind && item.name === name)?.pack;
}

/** What ships, by name, as the three real sources say it. */
export interface ShippedSet {
  readonly rules: readonly string[];
  readonly skills: readonly string[];
  readonly hooks: readonly string[];
}

export interface ShippedSetDifference {
  readonly kind: ShippedItemKind;
  readonly name: string;
  readonly problem: "ships-without-a-row" | "row-without-a-shipped-item" | "row-written-twice";
}

type ItemRow = Pick<ShippedItem, "kind" | "name">;

/** Where the table and the shipped set differ. Empty when they agree. */
export function diffShippedSet(
  items: readonly ItemRow[],
  shipped: ShippedSet
): ShippedSetDifference[] {
  const shippedByKind: Record<ShippedItemKind, readonly string[]> = {
    rule: shipped.rules,
    skill: shipped.skills,
    hook: shipped.hooks,
  };
  const differences: ShippedSetDifference[] = [];

  for (const kind of ["rule", "skill", "hook"] as const) {
    const rows = items.filter((item) => item.kind === kind).map((item) => item.name);
    const rowSet = new Set(rows);
    const shippedSet = new Set(shippedByKind[kind]);

    for (const name of shippedByKind[kind]) {
      if (!rowSet.has(name)) differences.push({ kind, name, problem: "ships-without-a-row" });
    }
    for (const name of rowSet) {
      if (!shippedSet.has(name)) {
        differences.push({ kind, name, problem: "row-without-a-shipped-item" });
      }
      if (rows.filter((row) => row === name).length > 1) {
        differences.push({ kind, name, problem: "row-written-twice" });
      }
    }
  }
  return differences;
}

/** Rows whose pack is not a name the names file has. */
export function findUnknownPackNames<T extends { readonly pack: string }>(
  items: readonly T[],
  known: readonly string[] = PACK_NAMES
): T[] {
  return items.filter((item) => !known.includes(item.pack));
}

export interface PackItemCount {
  readonly pack: PackName;
  readonly rules: number;
  readonly skills: number;
  readonly hooks: number;
}

/** How many shipped items each pack holds, for every pack, in the order of the names file. */
export function countItemsByPack(
  items: readonly ShippedItem[] = SHIPPED_ITEMS,
  packs: readonly PackName[] = PACK_NAMES
): PackItemCount[] {
  const count = (pack: PackName, kind: ShippedItemKind) =>
    items.filter((item) => item.pack === pack && item.kind === kind).length;
  return packs.map((pack) => ({
    pack,
    rules: count(pack, "rule"),
    skills: count(pack, "skill"),
    hooks: count(pack, "hook"),
  }));
}
