// mt#7008: the behaviour benchmark (evals/agent/comparison/) reads its behaviours from
// behaviours.json, and each one rests on a sentence of a rule file. A reworded rule would
// leave the benchmark measuring something the guide no longer says, so this fails when a
// quoted sentence is no longer in its file, and when a name is used twice.

import { describe, expect, test } from "bun:test";
import { read } from "./always-loaded-text";

const TABLE = "evals/agent/comparison/behaviours.json";

interface Behaviour {
  name: string;
  quotes: { file: string; quote: string }[];
}

// A rule wraps its lines and marks words in bold; neither changes the sentence.
function sentence(text: string): string {
  return text.replaceAll("**", "").replace(/\s+/g, " ");
}

const behaviours = JSON.parse(read(TABLE)) as Behaviour[];

describe("the behaviour table of the guide benchmark", () => {
  test("uses each name once", () => {
    const names = behaviours.map((b) => b.name);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const behaviour of behaviours) {
    test(`${behaviour.name}: every quoted sentence is in its rule file`, () => {
      expect(behaviour.quotes.length).toBeGreaterThan(0);
      for (const { file, quote } of behaviour.quotes) {
        expect(file.startsWith(".minsky/rules/")).toBe(true);
        expect(sentence(read(file))).toContain(sentence(quote));
      }
    });
  }
});
