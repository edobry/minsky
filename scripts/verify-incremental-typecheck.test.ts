import { describe, expect, test } from "bun:test";
import {
  assessPhase,
  probeScenario,
  type Compilation,
  type Phase,
} from "./verify-incremental-typecheck";

const consumer = "src/cart.ts";
const clean: Compilation = { code: 0, stdout: "", stderr: "" };
const error = `${consumer}(1,22): error TS2322: Type 'number' is not assignable to type 'string'.\n`;
const broken: Compilation = { ...clean, code: 2, stdout: error };
const correct = (phase: Phase) => (phase === "broken" ? broken : clean);

describe("incremental diagnostic comparison", () => {
  test("accepts a real failing control when both cached checks agree", () => {
    expect(assessPhase("broken", broken, broken, broken, consumer)).toBe("match");
  });

  test("rejects a missed diagnostic on a previously clean project", () => {
    expect(assessPhase("broken", broken, broken, clean, consumer)).toBe("unsafe");
  });

  test("rejects a stale error after repair even when a new cache passes", () => {
    expect(assessPhase("repaired", clean, clean, broken, consumer)).toBe("unsafe");
  });

  test("checks the empty cache independently of the warm one", () => {
    expect(assessPhase("broken", broken, clean, broken, consumer)).toBe("unsafe");
  });

  test("detects a lost duplicate despite identical exit codes", () => {
    const repeated = { ...broken, stdout: error.repeat(2) };
    expect(assessPhase("broken", repeated, repeated, broken, consumer)).toBe("unsafe");
  });

  test("treats changed locations and stderr as differences", () => {
    const moved = { ...broken, stdout: error.replace("cart", "product") };
    expect(assessPhase("broken", broken, broken, moved, consumer)).toBe("unsafe");
    expect(assessPhase("clean", clean, { ...clean, stderr: "warning" }, clean, consumer)).toBe(
      "unsafe"
    );
  });

  test("rejects a real assignment error that came from the wrong file", () => {
    const misplaced = { ...broken, stdout: error.replace(consumer, "src/catalog.ts") };
    expect(assessPhase("broken", misplaced, misplaced, misplaced, consumer)).toBe("invalid");
  });

  test("requires matching status even when output matches", () => {
    expect(assessPhase("broken", broken, broken, { ...broken, code: 0 }, consumer)).toBe("unsafe");
  });

  test("does not certify identical results on an ineffective or broken control", () => {
    expect(assessPhase("broken", clean, clean, clean, consumer)).toBe("invalid");
    const unrelated = { ...broken, stdout: "error TS2307: module not found" };
    expect(assessPhase("broken", unrelated, unrelated, unrelated, consumer)).toBe("invalid");
    const extra = { ...broken, stdout: error + unrelated.stdout };
    expect(assessPhase("broken", extra, extra, extra, consumer)).toBe("invalid");
    expect(assessPhase("clean", broken, broken, broken, consumer)).toBe("invalid");
    expect(assessPhase("repaired", broken, broken, broken, consumer)).toBe("invalid");
  });

  test("keeps one warm cache through edits and a separate empty one at each step", () => {
    const calls: Array<[Phase, string | undefined]> = [];
    const rows = probeScenario(consumer, (phase, cache) => {
      calls.push([phase, cache]);
      return correct(phase);
    });
    expect(rows.map(({ outcome }) => outcome)).toEqual(["match", "match", "match"]);
    const saved = calls.flatMap(([phase, path]) => (path ? [{ phase, path }] : []));
    expect(saved).toHaveLength(6);
    const byPath = new Map<string, Phase[]>();
    for (const { phase, path } of saved) {
      byPath.set(path, [...(byPath.get(path) ?? []), phase]);
    }
    expect([...byPath.values()].sort((a, b) => b.length - a.length)).toEqual([
      ["clean", "broken", "repaired"],
      ["clean"],
      ["broken"],
      ["repaired"],
    ]);
    expect(calls.filter(([, cache]) => !cache).map(([phase]) => phase)).toEqual([
      "clean",
      "broken",
      "repaired",
    ]);
  });

  test("propagates compiler failures instead of returning partial agreement", () => {
    expect(() =>
      probeScenario(consumer, (phase) => {
        if (phase === "broken") throw new Error("compiler timed out");
        return clean;
      })
    ).toThrow("compiler timed out");
  });
});
