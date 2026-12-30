import { describe, expect, test } from "bun:test";
import { legacyAreaGroups, previewAreaGroups, splitAreaShare } from "./area-priority-policy";

const roster = ["core", "web", "tools", "other", "blocked"];

describe("project priority groups", () => {
  test("retains unresolved peers, equal remaining areas and explicit exclusions", () => {
    const groups = [{ areas: ["web", "core"], unresolved: ["advisory"] }];
    const preview = previewAreaGroups({ groups, excluded: ["blocked"] }, roster);
    expect(preview).toEqual({
      groups,
      ranked: [
        ["core", "web"],
        ["other", "tools"],
      ],
      unresolved: ["advisory"],
      excluded: ["blocked"],
    });
    const reordered = [{ areas: ["core", "web"], unresolved: ["advisory"] }];
    expect(previewAreaGroups({ groups: reordered, excluded: ["blocked"] }, roster).ranked).toEqual(
      preview.ranked
    );
  });
});

test("a legacy preference is strict, including an existing area no longer registered", () => {
  const groups = legacyAreaGroups(["web", "retired", "core"]);
  const { ranked, unresolved } = previewAreaGroups(groups, ["core", "web", "other"]);
  expect(ranked).toEqual([["web"], [], ["core"], ["other"]]);
  expect(unresolved).toEqual(["retired"]);
  expect(() => legacyAreaGroups(["core", "core"])).toThrow();
});

test("splits a single area allocation without exempting a maximum weight", () => {
  expect(splitAreaShare([100, 100])).toEqual([0.5, 0.5]);
  expect(splitAreaShare([100, 50])).toEqual([2 / 3, 1 / 3]);
  expect(splitAreaShare([undefined, undefined])).toEqual([0.5, 0.5]);
  expect(splitAreaShare([])).toEqual([]);
  expect(() => splitAreaShare([0, 1])).toThrow();
  expect(() => splitAreaShare([Infinity])).toThrow();
});

test("rejects a positive weight that would disappear while computing shares", () => {
  // Scaling by the largest weight and dividing by total demand can each round to zero.
  expect(() => splitAreaShare([Number.MIN_VALUE, 100])).toThrow("represent");
});

test("rejects underflow in the final division and accepts representable extremes", () => {
  expect(() => splitAreaShare([Number.MIN_VALUE, 1, 1])).toThrow("represent");
  expect(splitAreaShare([Number.MAX_VALUE, Number.MAX_VALUE])).toEqual([0.5, 0.5]);
  expect(splitAreaShare([Number.MIN_VALUE, Number.MIN_VALUE])).toEqual([0.5, 0.5]);
});

test("a matching label cannot silently turn unresolved evidence into an area", () => {
  const groups = [{ areas: ["web"], unresolved: ["core"] }];
  expect(previewAreaGroups({ groups, excluded: ["blocked"] }, roster)).toEqual({
    groups,
    // An unresolved label neither promotes nor excludes the independent registered key.
    ranked: [["web"], ["core", "other", "tools"]],
    unresolved: ["core"],
    excluded: ["blocked"],
  });
  for (const bad of [
    { groups: [{ areas: [], unresolved: [] }], excluded: [] },
    { groups, excluded: ["web"] },
    { groups, excluded: ["core"] },
    { groups: [...groups, ...groups], excluded: [] },
  ])
    expect(() => previewAreaGroups(bad, roster)).toThrow();
});

test("an unsaved six-peer preview leaves an unregistered name and every other peer visible", () => {
  const areas = ["conductor", "benchmarks", "remote", "local-production", "handover"];
  const unresolved = ["Supervisor Operations"];
  const groups = [{ areas, unresolved }];
  const registered = [...areas, "other", "another"];
  expect(previewAreaGroups({ groups, excluded: [] }, registered)).toEqual({
    groups,
    ranked: [[...areas].sort(), ["another", "other"]],
    unresolved,
    excluded: [],
  });
});
