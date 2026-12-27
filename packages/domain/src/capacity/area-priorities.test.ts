import { describe, expect, test } from "bun:test";
import {
  areaOrderSchema,
  canSaveAreaOrder,
  countAreaTasks,
  registeredAreas,
} from "./area-priorities";

const CORE = "core";
const WEB = "web";
const TAG = "area:core";
const areas = [
  { key: CORE, phase: "active" },
  { key: WEB, phase: "preparing" },
] as const;

describe("standing area priorities", () => {
  test("only the area key and transfer phase leave the validated register", () => {
    const row = {
      holder: "private",
      app: "codex",
      since: "today",
      log: ["private"],
      phase: "active",
    };
    const roster = (holder: string) => JSON.stringify({ core: { ...row, holder } });
    const first = registeredAreas(roster("first"));
    expect(first).toEqual([areas[0]]);
    expect(registeredAreas(roster("second"))).toEqual(first);
    expect(() => registeredAreas(roster(""))).toThrow();
    expect(() => registeredAreas("not JSON")).toThrow();
  });

  test("preserves missing keys already ranked but never adds an unregistered key", () => {
    const prior = [CORE, "retired"];
    expect(canSaveAreaOrder(prior, [WEB, "retired", CORE], areas)).toBe(true);
    expect(canSaveAreaOrder(prior, ["another"], areas)).toBe(false);
    expect(canSaveAreaOrder(prior, [WEB], null)).toBe(false);
    expect(canSaveAreaOrder(prior, [], null)).toBe(true);
    expect(canSaveAreaOrder(prior, [CORE, CORE], areas)).toBe(false);
    expect(areaOrderSchema.safeParse([" core"]).success).toBe(false);
    expect(areaOrderSchema.safeParse([""]).success).toBe(false);
  });

  test("counts each open task once, with separate gaps for topic tags, conflicts and unknowns", () => {
    const ready = (tags?: string[]) => ({ status: "READY", tags });
    const result = countAreaTasks(areas, [
      ready(),
      ready(["core", "web"]),
      ready([TAG, TAG, "web"]),
      ready(["area:elsewhere"]),
      ready([TAG, "area:web"]),
      ready([TAG, "area:other"]),
      { status: "IN-PROGRESS", tags: [TAG] },
      { status: "BLOCKED", tags: ["area:web"] },
      { status: "DONE", tags: [TAG] },
      { status: "PLANNING" },
    ]);
    expect(result).toEqual({
      byArea: [
        { key: CORE, ready: 1, inProgress: 1, blocked: 0 },
        { key: WEB, ready: 0, inProgress: 0, blocked: 1 },
      ],
      missing: 2,
      unknown: 1,
      conflicting: 2,
    });
  });
});
