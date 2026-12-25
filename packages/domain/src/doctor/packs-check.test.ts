/**
 * `config doctor` shows the `packs` setting and says that it is not applied.
 */

import { describe, expect, test } from "bun:test";

import { PACK, PACK_NAMES } from "../packs/pack-names";
import { SHIPPED_ITEMS } from "../packs/shipped-items";
import {
  PACKS_NOT_APPLIED_NOTE,
  PACKS_SOURCE_NOTE,
  describePacksSetting,
  packsCheck,
} from "./packs-check";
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

  test("a key that is written and left empty is a wrong value, not an absent key", () => {
    const report = describePacksSetting(null);

    expect(report.malformed).toBe(true);
    expect(report.listed).toEqual([]);
    expect(describePacksSetting(undefined).malformed).toBe(false);
  });
});

describe("packsCheck — what plain `config doctor` shows", () => {
  // Plain `config doctor` prints every row that is not a pass, and exits with
  // a failure only when a row is an error.
  test("a project without the key gets a pass, which the plain output leaves out", () => {
    expect(check().status).toBe("pass");
  });

  test("a key that is set is never a pass, so its row is printed", () => {
    for (const value of [[PACK.core, PACK.data], [], [MADE_UP_PACK], PACK.core, null]) {
      expect([value, check(value).status]).toEqual([value, "warning"]);
    }
  });

  test("no value makes the row an error, so the row cannot fail the command", () => {
    for (const value of [undefined, [PACK.core], [MADE_UP_PACK], PACK.core, null, 7, {}]) {
      expect([value, check(value).status === "error"]).toEqual([value, false]);
    }
  });

  test("a wrong value says where the list is read from", () => {
    expect(check(null).suggestion).toContain(PACKS_SOURCE_NOTE);
    expect(check([MADE_UP_PACK]).suggestion).toContain(PACKS_SOURCE_NOTE);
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

    // Updating test expectation: a set list is now a warning, was a pass.
    // Plain `config doctor` leaves out passing rows, so as a pass the list
    // and the sentence below were never printed.
    expect(diagnostic.status).toBe("warning");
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
