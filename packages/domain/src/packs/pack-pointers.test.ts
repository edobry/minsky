/* eslint-disable custom/no-real-fs-in-tests -- these assertions are about the real texts: the shipped rules, the shipped skills, the rule-to-check list and the compiler's own source files. Fixtures in their place would say nothing about what ships. */
/**
 * A core item points only at core items, and the compiler does not read the
 * pack code.
 *
 * Every shipped item is in the core pack today, so the first statement cannot
 * fail on the real table. Each case below therefore moves one real item into a
 * pack made up for the test and expects the pointer to be reported.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { loadRuleCorpus } from "../rules/corpus";
import { ENFORCEMENT_MAPPINGS } from "../rules/enforcement-mapping";
import { loadSkillCorpus } from "../skills/corpus";
import { PACK } from "./pack-names";
import {
  ALLOWED_OPTIONAL_MENTIONS,
  POINTER_VIA,
  findCorePointersOutsideCore,
  hookPointers,
  skillPointers,
  type ItemPointer,
  type ItemRef,
  type PackedItem,
} from "./pack-pointers";
import { SHIPPED_ITEMS, packOf } from "./shipped-items";

const MADE_UP_PACK = "made-up-pack";

const sameItem = (a: ItemRef, b: ItemRef) => a.kind === b.kind && a.name === b.name;

/** The table with one item moved to another pack. */
function withItemIn(items: readonly PackedItem[], ref: ItemRef, pack: string): PackedItem[] {
  return items.map((item) => (sameItem(item, ref) ? { ...item, pack } : item));
}

async function realPointers(): Promise<ItemPointer[]> {
  const rules = (await loadRuleCorpus()).map((r) => ({ name: r.id, text: r.raw }));
  const skills = (await loadSkillCorpus()).map((s) => ({
    name: s.name,
    text: s.files.map((f) => f.content).join("\n"),
  }));
  return [
    ...skillPointers("rule", rules),
    ...skillPointers("skill", skills),
    ...hookPointers(ENFORCEMENT_MAPPINGS),
  ];
}

/** The first real pointer of one kind whose two ends both have a row in `items`. */
function firstPointer(
  pointers: readonly ItemPointer[],
  via: ItemPointer["via"],
  items: readonly PackedItem[] = SHIPPED_ITEMS
): ItemPointer {
  const has = (ref: ItemRef) => items.some((item) => sameItem(item, ref));
  const found = pointers.find((p) => p.via === via && has(p.from) && has(p.to));
  if (!found) throw new Error(`no real pointer of kind ${via} between two rows`);
  return found;
}

describe("a core item points only at core items", () => {
  test("holds for what ships today", async () => {
    expect(findCorePointersOutsideCore(SHIPPED_ITEMS, await realPointers())).toEqual([]);
  });

  test("a core rule that names a skill of another pack is reported", async () => {
    const pointers = await realPointers();
    const pointer = firstPointer(pointers, POINTER_VIA.ruleNamesSkill);
    const items = withItemIn(SHIPPED_ITEMS, pointer.to, MADE_UP_PACK);

    expect(findCorePointersOutsideCore(items, pointers)).toContainEqual(pointer);
  });

  test("a core skill that names a skill of another pack is reported", async () => {
    const pointers = await realPointers();
    const pointer = firstPointer(pointers, POINTER_VIA.skillNamesSkill);
    const items = withItemIn(SHIPPED_ITEMS, pointer.to, MADE_UP_PACK);

    expect(findCorePointersOutsideCore(items, pointers)).toContainEqual(pointer);
  });

  test("a core hook that backs a rule of another pack is reported", async () => {
    const pointers = await realPointers();
    // Neither hook that ships backs a rule, so the hook end is a real guard of
    // this repository given a row for the test.
    const tie = pointers.find(
      (p) => p.via === POINTER_VIA.hookBacksRule && packOf("rule", p.to.name) !== undefined
    );
    if (!tie) throw new Error("no real hook backs a shipped rule");
    const withHook: PackedItem[] = [...SHIPPED_ITEMS, { ...tie.from, pack: PACK.core }];
    const items = withItemIn(withHook, tie.to, MADE_UP_PACK);

    expect(findCorePointersOutsideCore(items, pointers)).toContainEqual(tie);
  });

  test("a hook may sit in a narrower pack than the core rule it backs", async () => {
    const pointers = await realPointers();
    const tie = pointers.find(
      (p) => p.via === POINTER_VIA.hookBacksRule && packOf("rule", p.to.name) !== undefined
    );
    if (!tie) throw new Error("no real hook backs a shipped rule");
    const items: PackedItem[] = [...SHIPPED_ITEMS, { ...tie.from, pack: MADE_UP_PACK }];

    expect(findCorePointersOutsideCore(items, pointers)).toEqual([]);
  });

  test("a pointer at something that has no row is not this check's finding", () => {
    const pointer: ItemPointer = {
      from: { kind: "rule", name: "key-workflows" },
      to: { kind: "skill", name: "made-up-skill" },
      via: POINTER_VIA.ruleNamesSkill,
    };

    expect(findCorePointersOutsideCore(SHIPPED_ITEMS, [pointer])).toEqual([]);
  });
});

describe("optional mentions that are allowed", () => {
  test("each says why", () => {
    expect(ALLOWED_OPTIONAL_MENTIONS.filter((m) => m.reason.trim() === "")).toEqual([]);
  });

  test("an allowed mention is not reported, and only that one is let through", async () => {
    const pointers = await realPointers();
    const pointer = firstPointer(pointers, POINTER_VIA.ruleNamesSkill);
    const items = withItemIn(SHIPPED_ITEMS, pointer.to, MADE_UP_PACK);
    const allowed = [{ from: pointer.from, to: pointer.to, reason: "made up for this test" }];

    const reported = findCorePointersOutsideCore(items, pointers, allowed);

    expect(reported).not.toContainEqual(pointer);
    const others = pointers.filter(
      (p) => sameItem(p.to, pointer.to) && !sameItem(p.from, pointer.from)
    );
    for (const other of others.filter((p) => packOf(p.from.kind, p.from.name) === PACK.core)) {
      expect(reported).toContainEqual(other);
    }
  });
});

describe("the pointers are read from the real texts", () => {
  test("rules name skills, skills name skills, and hooks back rules", async () => {
    const pointers = await realPointers();
    for (const via of Object.values(POINTER_VIA)) {
      expect([via, pointers.some((p) => p.via === via)]).toEqual([via, true]);
    }
  });

  test("a skill that names itself is not a pointer", () => {
    const texts = [{ name: "plan-task", text: "Run `/plan-task`, then `/implement-task`." }];

    expect(skillPointers("skill", texts)).toEqual([
      {
        from: { kind: "skill", name: "plan-task" },
        to: { kind: "skill", name: "implement-task" },
        via: POINTER_VIA.skillNamesSkill,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The compiler does not read the pack code
// ---------------------------------------------------------------------------

const COMPILE_DIR = fileURLToPath(new URL("../compile", import.meta.url));

/** Import specifiers in `source` that reach into a `packs` folder. */
function findPackImports(source: string): string[] {
  const specifiers = [
    ...source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g),
  ];
  return specifiers.map((m) => String(m[1])).filter((spec) => /(^|\/)packs(\/|$)/.test(spec));
}

describe("the compiler does not import the pack code", () => {
  test("no file under compile/ imports from packs/", () => {
    const files = readdirSync(COMPILE_DIR, { recursive: true })
      .map(String)
      .filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);

    const offending = files.flatMap((file) =>
      findPackImports(readFileSync(path.join(COMPILE_DIR, file), "utf-8")).map(
        (spec) => `${file} imports ${spec}`
      )
    );

    expect(offending).toEqual([]);
  });

  test("an import of the pack code is seen in each written form", () => {
    const source = [
      'import { PACK } from "../packs/pack-names";',
      'import type { ShippedItem } from "@minsky/domain/packs/shipped-items";',
      'const lazy = await import("../../packs/shipped-items");',
      'import { unrelated } from "../skills/shipped-skills";',
    ].join("\n");

    expect(findPackImports(source)).toEqual([
      "../packs/pack-names",
      "@minsky/domain/packs/shipped-items",
      "../../packs/shipped-items",
    ]);
  });
});
