import { describe, expect, test } from "bun:test";
import { buildCriticConstitution } from "./prompt";

describe("database cost (mt#5943)", () => {
  test.each([
    ["with file tools, first round", true, false],
    ["without file tools", false, false],
    ["with file tools, later round", true, true],
  ])("is a failure mode %s, with its limits", (_name, tools, laterRound) => {
    const prompt = buildCriticConstitution(tools, "normal", false, laterRound);
    expect(prompt).toContain("Right rows, needless database work");
    expect(prompt).toContain("not that it is cheap");
    // What keeps it from firing on every upsert.
    expect(prompt).toContain("It is not a finding for a single row");
  });
});
