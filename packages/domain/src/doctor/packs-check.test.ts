/**
 * `config doctor` shows the `packs` setting and says that it is not applied.
 */

import { describe, expect, test } from "bun:test";

import { PACK, PACK_NAMES } from "../packs/pack-names";
import { SHIPPED_ITEMS } from "../packs/shipped-items";
import { PACKS_NOT_APPLIED_NOTE, describePacksSetting, packsCheck } from "./packs-check";
import { PROJECT_CHECKS } from "./types";

const MADE_UP_PACK = "made-up-pack";
const WORKSPACE = "/made-up/project";

const check = (packs?: unknown) =>
  packsCheck({ workspacePath: WORKSPACE, config: packs === undefined ? {} : { packs } });

describe("describePacksSetting", () => {
  test("a project without the key lists nothing and counts every pack", () => {
    const report = describePacksSetting(undefined);

    expect(report.listed).toBeUndefined();
    expect(report.unknown).toEqual([]);
    expect(report.applied).toBe(false);
    expect(report.counts.map((c) => c.pack)).toEqual([...PACK_NAMES]);
  });

  test("the listed packs are counted from the table of shipped items", () => {
    const report = describePacksSetting([PACK.core, PACK.data]);

    expect(report.listed).toEqual([PACK.core, PACK.data]);
    expect(report.unknown).toEqual([]);
    expect(report.applied).toBe(false);
    const inCore = SHIPPED_ITEMS.filter((item) => item.pack === PACK.core);
    expect(report.counts).toEqual([
      {
        pack: PACK.core,
        rules: inCore.filter((item) => item.kind === "rule").length,
        skills: inCore.filter((item) => item.kind === "skill").length,
        hooks: inCore.filter((item) => item.kind === "hook").length,
      },
      { pack: PACK.data, rules: 0, skills: 0, hooks: 0 },
    ]);
  });

  test("a name that is not a pack is reported, and the packs beside it still count", () => {
    const report = describePacksSetting([PACK.core, MADE_UP_PACK]);

    expect(report.unknown).toEqual([MADE_UP_PACK]);
    expect(report.counts.map((c) => c.pack)).toEqual([PACK.core]);
  });

  test("a value that is not a list of names is reported as such", () => {
    expect(describePacksSetting(PACK.core).malformed).toBe(true);
    expect(describePacksSetting([PACK.core, 7]).malformed).toBe(true);
    expect(describePacksSetting([PACK.core]).malformed).toBe(false);
  });
});

describe("packsCheck", () => {
  test("passes without the key and says that the setting is not applied", () => {
    const diagnostic = check();

    expect(diagnostic).toMatchObject({
      check: PROJECT_CHECKS.packs,
      status: "pass",
      scope: "project",
    });
    expect(diagnostic.message).toContain(PACKS_NOT_APPLIED_NOTE);
  });

  test("lists the packs of the project and says that the setting is not applied", () => {
    const diagnostic = check([PACK.core, PACK.data]);

    expect(diagnostic.status).toBe("pass");
    expect(diagnostic.message).toContain(PACK.core);
    expect(diagnostic.message).toContain(PACK.data);
    expect(diagnostic.message).toContain(PACKS_NOT_APPLIED_NOTE);
  });

  test("warns about a name that is not a pack, and names it", () => {
    const diagnostic = check([PACK.core, MADE_UP_PACK]);

    expect(diagnostic.status).toBe("warning");
    expect(diagnostic.message).toContain(MADE_UP_PACK);
    expect(diagnostic.message).toContain(PACKS_NOT_APPLIED_NOTE);
    expect(diagnostic.suggestion).toContain(MADE_UP_PACK);
  });

  test("warns about a value that is not a list", () => {
    expect(check(PACK.core).status).toBe("warning");
  });
});
