/**
 * The table of shipped items against what ships.
 *
 * The table is kept by hand, so the tests read the three real sources and
 * fail in both directions: an item that ships without a row, and a row for an
 * item that does not ship.
 */

import { describe, expect, test } from "bun:test";
import path from "path";

import { loadRuleCorpus, type CorpusFsDeps } from "../rules/corpus";
import { OBSERVABILITY_BASELINE_HOOKS } from "../setup/hook-provisioning";
import { SHIPPED_SKILLS, shippedSkillNames } from "../skills/shipped-skills";
import {
  SHIPPED_ALWAYS_LOADED_CEILING_BYTES,
  alwaysLoadedRuleBytes,
} from "./always-loaded-ceiling";
import { PACK, PACK_DEFINITIONS, PACK_NAMES } from "./pack-names";
import {
  HOOK_ABILITIES,
  SHIPPED_ITEMS,
  countItemsByPack,
  diffShippedSet,
  findUnknownPackNames,
  hookItemName,
  packOf,
  type ShippedSet,
} from "./shipped-items";

const MADE_UP_PACK = "made-up-pack";
const MADE_UP_RULE = "made-up-rule";

async function readShippedSet(corpusDir?: string, fs?: CorpusFsDeps): Promise<ShippedSet> {
  const corpus = await loadRuleCorpus(corpusDir, fs);
  return {
    rules: corpus.map((r) => r.id),
    skills: shippedSkillNames(),
    hooks: OBSERVABILITY_BASELINE_HOOKS.map(hookItemName),
  };
}

/** The shipped rules folder, copied into memory, with files added to it. */
async function corpusCopyWith(extra: Record<string, string>): Promise<CorpusFsDeps> {
  const files = new Map<string, string>();
  for (const rule of await loadRuleCorpus()) files.set(`${rule.id}.mdc`, rule.raw);
  for (const [name, raw] of Object.entries(extra)) files.set(name, raw);
  return {
    readdir: async () => [...files.keys()],
    readFile: async (file: string) => files.get(path.basename(file)) ?? "",
  };
}

describe("the table names exactly what ships", () => {
  test("no shipped item is without a row, and no row is without a shipped item", async () => {
    expect(diffShippedSet(SHIPPED_ITEMS, await readShippedSet())).toEqual([]);
  });

  test("the three sources are not empty, so the comparison compares something", async () => {
    const shipped = await readShippedSet();
    expect(shipped.rules.length).toBeGreaterThan(0);
    expect(shipped.skills.length).toBeGreaterThan(0);
    expect(shipped.hooks.length).toBeGreaterThan(0);
    expect(SHIPPED_ITEMS.length).toBe(
      shipped.rules.length + shipped.skills.length + shipped.hooks.length
    );
  });

  test("a rule file added to a copy of the shipped folder is reported", async () => {
    const madeUp = "---\ndescription: made up for this test\n---\n\n# Made up\n";
    const copy = await corpusCopyWith({ [`${MADE_UP_RULE}.mdc`]: madeUp });
    const shipped = await readShippedSet("/copy-of-shipped-rules", copy);

    expect(diffShippedSet(SHIPPED_ITEMS, shipped)).toEqual([
      { kind: "rule", name: MADE_UP_RULE, problem: "ships-without-a-row" },
    ]);
  });

  test("a removed row is reported, for each kind", async () => {
    const shipped = await readShippedSet();
    for (const kind of ["rule", "skill", "hook"] as const) {
      const removed = SHIPPED_ITEMS.find((item) => item.kind === kind);
      const without = SHIPPED_ITEMS.filter((item) => item !== removed);
      expect(diffShippedSet(without, shipped)).toEqual([
        { kind, name: String(removed?.name), problem: "ships-without-a-row" },
      ]);
    }
  });

  test("a row for an item that does not ship is reported", async () => {
    const extra = { kind: "skill", name: "made-up-skill", pack: PACK.core } as const;
    expect(diffShippedSet([...SHIPPED_ITEMS, extra], await readShippedSet())).toEqual([
      { kind: "skill", name: "made-up-skill", problem: "row-without-a-shipped-item" },
    ]);
  });

  test("a row written twice is reported", async () => {
    const first = SHIPPED_ITEMS[0];
    if (!first) throw new Error("the table is empty");
    expect(diffShippedSet([...SHIPPED_ITEMS, first], await readShippedSet())).toEqual([
      { kind: first.kind, name: first.name, problem: "row-written-twice" },
    ]);
  });
});

describe("the pack of an item", () => {
  test("every row uses a name from the names file", () => {
    expect(findUnknownPackNames(SHIPPED_ITEMS)).toEqual([]);
  });

  test("a row with a name the names file does not have is reported", () => {
    const stray = { kind: "rule", name: MADE_UP_RULE, pack: MADE_UP_PACK } as const;
    expect(findUnknownPackNames([...SHIPPED_ITEMS, stray])).toEqual([stray]);
  });

  test("is said in the table only: the list of shipped skills carries none", () => {
    expect(SHIPPED_SKILLS.filter((skill) => "pack" in skill)).toEqual([]);
    for (const skill of SHIPPED_SKILLS) {
      expect(PACK_NAMES).toContain(String(packOf("skill", skill.name)));
    }
  });

  test("the counts per pack add up to the table", () => {
    const counts = countItemsByPack(SHIPPED_ITEMS);
    expect(counts.map((c) => c.pack)).toEqual([...PACK_NAMES]);
    const total = counts.reduce((sum, c) => sum + c.rules + c.skills + c.hooks, 0);
    expect(total).toBe(SHIPPED_ITEMS.length);
  });
});

describe("what a hook can do", () => {
  test("has three values, and can-approve is apart from may-refuse", () => {
    expect([...HOOK_ABILITIES]).toEqual(["observes", "may-refuse", "can-approve"]);
  });

  test("every hook row says one of them", () => {
    const hooks = SHIPPED_ITEMS.filter((item) => item.kind === "hook");
    expect(hooks.length).toBe(OBSERVABILITY_BASELINE_HOOKS.length);
    for (const hook of hooks) {
      expect(HOOK_ABILITIES).toContain(hook.kind === "hook" ? hook.ability : "none");
    }
  });
});

describe("the pack names file", () => {
  test("names each pack once", () => {
    expect(new Set(PACK_NAMES).size).toBe(PACK_NAMES.length);
    expect(PACK_DEFINITIONS.map((p) => p.name)).toEqual([...PACK_NAMES]);
  });

  test("a pack that is always on looks at no files, and every other pack names some", () => {
    for (const pack of PACK_DEFINITIONS) {
      if (pack.activation === "always") expect([pack.name, pack.signals]).toEqual([pack.name, []]);
      else expect([pack.name, pack.signals.length > 0]).toEqual([pack.name, true]);
    }
  });
});

describe("the shipped rules that load at every start", () => {
  test("stay under the ceiling", async () => {
    const bytes = alwaysLoadedRuleBytes(await loadRuleCorpus());
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(SHIPPED_ALWAYS_LOADED_CEILING_BYTES);
  });

  test("count the text below the header of always-loaded rules only", () => {
    const header = "---\nalwaysApply: true\n---\n";
    const rules = [
      { rule: { alwaysApply: true }, raw: `${header}12345` },
      { rule: { alwaysApply: false }, raw: `${header}not counted` },
      { rule: {}, raw: "no header, not always loaded" },
    ];
    expect(alwaysLoadedRuleBytes(rules)).toBe(5);
  });

  test("a set above the ceiling is seen as above it", () => {
    const big = {
      rule: { alwaysApply: true },
      raw: "x".repeat(SHIPPED_ALWAYS_LOADED_CEILING_BYTES),
    };
    expect(alwaysLoadedRuleBytes([big])).toBeGreaterThanOrEqual(
      SHIPPED_ALWAYS_LOADED_CEILING_BYTES
    );
  });
});
