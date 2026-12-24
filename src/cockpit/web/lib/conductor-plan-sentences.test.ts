/**
 * Tests for the sentences the plan view gives the read's newer values and states (mt#6410), each
 * with its silent counterpart. Every number, name, time and address is made up.
 */
import { describe, expect, test } from "bun:test";
import type { PaceRead } from "./conductor-plan";
import { planView, type PlanView } from "./conductor-plan-words";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";

const UTC = "UTC";
const viewOf = (read: PaceRead, now: number): PlanView =>
  planView({ state: "read", read }, { now, timeZone: UTC });

describe("the plan's time inside the forecast range", () => {
  const PLANNED = "That is planned.";
  const INSIDE = "The plan sets that for 12:00 PM, inside these times.";
  const { now, read } = rangeFixtures["full-around-target"];

  test("says the time and that it lies inside", () => {
    expect(viewOf(read, now).sub).toStartWith(INSIDE);
  });

  test("an open range, a second full target and a level at its end stay planned", () => {
    const open = rangeFixtures["full-open-range"];
    expect(viewOf(open.read, open.now).sub).toStartWith(PLANNED);
    const { plan } = read;
    if (!("targets" in plan)) throw new Error("fixture");
    const two = { ...plan, targets: [...plan.targets, ...plan.targets] };
    expect(viewOf({ ...read, plan: two }, now).sub).toStartWith(PLANNED);
    const levels = read.levels.map((level) =>
      level.level === "shared-week" && level.state === "read"
        ? { ...level, emptyAt: { state: "reached" as const } }
        : level
    );
    expect(viewOf({ ...read, levels }, now).sub).toStartWith(PLANNED);
  });
});
