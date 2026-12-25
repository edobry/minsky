/**
 * Which shipped item points at which, and the one rule about it: an item of
 * the core pack points only at items of the core pack.
 *
 * Core is what every project has. A core rule that sends the agent to a skill
 * of a pack the project has not turned on sends it to a command that is not
 * there, and a core hook that backs a rule of such a pack enforces a text the
 * project never got.
 *
 * Three kinds of pointer are read:
 *
 *   - a rule names a skill;
 *   - a skill names a skill;
 *   - a hook backs a rule. The pointer runs from the hook to the rule, so a
 *     hook may sit in a narrower pack than its rule (the rule then stands as
 *     advice where the hook is absent), and never the other way round.
 *
 * A pointer at something that has no row in the table is not reported here: a
 * rule that names a skill Minsky does not ship is the finding of
 * `findUnshippedSkillReferences` in `../skills/shipped-skills.ts`.
 */

import type { EnforcementMapping } from "../rules/enforcement-types";
import { findSkillReferences } from "../skills/skill-references";
import { PACK } from "./pack-names";
import type { ShippedItemKind } from "./shipped-items";

export interface ItemRef {
  readonly kind: ShippedItemKind;
  readonly name: string;
}

/** A row of the table as this check reads it. `pack` is any string, so a test can make one up. */
export interface PackedItem extends ItemRef {
  readonly pack: string;
}

export const POINTER_VIA = {
  ruleNamesSkill: "rule-names-skill",
  skillNamesSkill: "skill-names-skill",
  hookBacksRule: "hook-backs-rule",
} as const;

export type PointerVia = (typeof POINTER_VIA)[keyof typeof POINTER_VIA];

export interface ItemPointer {
  readonly from: ItemRef;
  readonly to: ItemRef;
  readonly via: PointerVia;
}

/** A mention that a core item may make of an item outside core, and why. */
export interface AllowedMention {
  readonly from: ItemRef;
  readonly to: ItemRef;
  readonly reason: string;
}

/**
 * Optional mentions that are allowed. Keep it short: an entry is a core text
 * that names something a project may not have, so the text must read sensibly
 * without it, and the reason says why it does.
 *
 * Empty today, because every shipped item is in the core pack.
 */
export const ALLOWED_OPTIONAL_MENTIONS: readonly AllowedMention[] = [];

const sameItem = (a: ItemRef, b: ItemRef) => a.kind === b.kind && a.name === b.name;

/** The skills each text names. `fromKind` says whether the texts are rules or skills. */
export function skillPointers(
  fromKind: "rule" | "skill",
  texts: ReadonlyArray<{ readonly name: string; readonly text: string }>
): ItemPointer[] {
  const via: PointerVia =
    fromKind === "rule" ? POINTER_VIA.ruleNamesSkill : POINTER_VIA.skillNamesSkill;
  return texts.flatMap(({ name, text }) => {
    const from: ItemRef = { kind: fromKind, name };
    return findSkillReferences(text)
      .map((skill): ItemRef => ({ kind: "skill", name: skill }))
      .filter((to) => !sameItem(from, to))
      .map((to) => ({ from, to, via }));
  });
}

const CLAUDE_HOOK_PATH = /^\.claude\/hooks\/([^/]+)\.ts$/;

/** The rules each Claude hook backs, from the rule-to-check list. */
export function hookPointers(mappings: readonly EnforcementMapping[]): ItemPointer[] {
  const pointers: ItemPointer[] = [];
  for (const mapping of mappings) {
    for (const mechanism of mapping.mechanisms) {
      if (mechanism.type !== "claude-code-hook") continue;
      const hookName = CLAUDE_HOOK_PATH.exec(mechanism.configPath ?? "")?.[1];
      if (!hookName) continue;
      for (const ruleName of mapping.backs.rules ?? []) {
        pointers.push({
          from: { kind: "hook", name: hookName },
          to: { kind: "rule", name: ruleName },
          via: POINTER_VIA.hookBacksRule,
        });
      }
    }
  }
  return pointers;
}

/**
 * The pointers that run from a core item to an item of another pack and are
 * not allowed by name. Empty when the rule holds.
 */
export function findCorePointersOutsideCore(
  items: readonly PackedItem[],
  pointers: readonly ItemPointer[],
  allowed: readonly AllowedMention[] = ALLOWED_OPTIONAL_MENTIONS
): ItemPointer[] {
  const packOfRef = (ref: ItemRef) => items.find((item) => sameItem(item, ref))?.pack;
  return pointers.filter((pointer) => {
    const target = packOfRef(pointer.to);
    if (packOfRef(pointer.from) !== PACK.core) return false;
    if (target === undefined || target === PACK.core) return false;
    return !allowed.some((m) => sameItem(m.from, pointer.from) && sameItem(m.to, pointer.to));
  });
}
